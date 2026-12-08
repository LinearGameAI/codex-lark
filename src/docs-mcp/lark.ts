import type { AppendedDocument, CreatedDocument, DocsLarkClient, DocumentBlocks, DocumentResult, LarkIdentity, LarkTokens, UpdatedDocumentBlock } from './types.ts';

export const DEFAULT_DOCS_SCOPES = [
  'docx:document:readonly', 'wiki:wiki:readonly', 'contact:user.base:readonly', 'offline_access',
] as const;
export const WRITE_DOCS_SCOPES = ['docx:document:write_only', 'docx:document:create'] as const;

export type DocsUpstreamErrorKind = 'invalid_request' | 'unsupported_document' | 'unauthorized'
  | 'forbidden' | 'not_found' | 'revision_conflict' | 'unsupported_block' | 'timeout' | 'response_too_large' | 'upstream';
const messages: Record<DocsUpstreamErrorKind, string> = {
  invalid_request: '请提供有效的所属平台文档链接、文档 ID 和操作参数。',
  unsupported_document: '目前仅支持 docx 文档及指向 docx 的 Wiki；不支持旧版 doc、表格、多维表格或文件。',
  unauthorized: '用户授权已失效，请重新授权。',
  forbidden: '当前用户无权执行此文档操作，或未授予所需权限。',
  not_found: '文档或知识库节点不存在。',
  revision_conflict: '文档版本已变化，请重新读取后再确认修改。',
  unsupported_block: '仅支持更新纯文本段落、标题、列表、代码、引用和待办块；不支持页面或其他块。',
  timeout: 'Lark 请求超时；写入结果可能未知，请先检查文档，不要直接重复提交。',
  response_too_large: 'Lark 响应超过安全大小限制。',
  upstream: 'Lark 服务请求失败或响应格式无效。',
};

// Never attach upstream responses, URLs, tokens, request bodies, or error causes.
export class DocsUpstreamError extends Error {
  readonly kind: DocsUpstreamErrorKind;
  readonly code: number | undefined;
  readonly writeMayHaveApplied: boolean;
  constructor(kind: DocsUpstreamErrorKind, code?: number, writeMayHaveApplied = false) {
    super(messages[kind]);
    this.name = 'DocsUpstreamError'; this.kind = kind; this.code = code; this.writeMayHaveApplied = writeMayHaveApplied;
  }
}

type Options = {
  appId: string; appSecret: string; domain: 'lark' | 'feishu'; redirectUri: string;
  scopes?: string[]; fetch?: typeof fetch; now?: () => number;
};
type Json = Record<string, unknown>;
const RESPONSE_LIMIT = 2 * 1024 * 1024;
const REQUEST_TIMEOUT = 15_000;
const tokenPattern = /^[A-Za-z0-9_-]{1,256}$/;
const textKeys: Record<number, string> = { 2: 'text', 3: 'heading1', 4: 'heading2', 5: 'heading3', 6: 'heading4', 7: 'heading5',
  8: 'heading6', 9: 'heading7', 10: 'heading8', 11: 'heading9', 12: 'bullet', 13: 'ordered', 14: 'code', 15: 'quote', 17: 'todo' };
const revision = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const expiredCodes = new Set([20003, 20004, 20005, 20026, 20037, 20064, 20065, 20073,
  99991661, 99991663, 99991668, 99991669, 99991671, 99991677]);
const forbiddenCodes = new Set([20010, 131006, 1770032, 99991672, 99991676, 99991679, 230027]);
const missingCodes = new Set([131005, 1770002]);
const object = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);

function upstreamError(status: number, code?: number, oauthError?: unknown): DocsUpstreamError {
  const numeric = code ?? status;
  if (status === 401 || (code !== undefined && expiredCodes.has(code)) || oauthError === 'invalid_grant') return new DocsUpstreamError('unauthorized', numeric);
  if (status === 403 || (code !== undefined && forbiddenCodes.has(code))) return new DocsUpstreamError('forbidden', numeric);
  if (status === 404 || (code !== undefined && missingCodes.has(code))) return new DocsUpstreamError('not_found', numeric);
  if (status === 409) return new DocsUpstreamError('revision_conflict', numeric);
  return new DocsUpstreamError('upstream', numeric);
}

function businessCode(value: Json): number | undefined {
  if (value.code === undefined) return;
  const code = typeof value.code === 'string' && /^\d+$/.test(value.code) ? Number(value.code) : value.code;
  if (!Number.isSafeInteger(code)) throw new DocsUpstreamError('upstream');
  return code as number;
}

function data(value: Json): Json {
  if (value.data === undefined) return value;
  if (!object(value.data)) throw new DocsUpstreamError('upstream');
  const code = businessCode(value.data);
  if ((code !== undefined && code !== 0) || typeof value.data.error === 'string') throw upstreamError(200, code, value.data.error);
  return value.data;
}

function credential(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,16384}$/.test(value);
}

export class LarkDocsClient implements DocsLarkClient {
  private readonly options: Options;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly apiBase: string;
  private readonly accountBase: string;
  private readonly scopes: string[];
  private readonly mutations = new Map<string, Promise<unknown>>();

  constructor(options: Options) {
    if (!['lark', 'feishu'].includes(options.domain) || !options.appId || !options.appSecret) throw new DocsUpstreamError('invalid_request');
    let redirect: URL;
    try { redirect = new URL(options.redirectUri); } catch { throw new DocsUpstreamError('invalid_request'); }
    if (redirect.username || redirect.password || (redirect.protocol !== 'https:'
      && !(redirect.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname)))) throw new DocsUpstreamError('invalid_request');
    this.scopes = [...new Set(options.scopes ?? DEFAULT_DOCS_SCOPES)];
    // Default authorization remains read-only. Writes require an explicit MCP scope.
    if (this.scopes.some(scope => !(DEFAULT_DOCS_SCOPES as readonly string[]).includes(scope))) throw new DocsUpstreamError('invalid_request');
    this.options = { ...options }; this.fetcher = options.fetch ?? globalThis.fetch; this.now = options.now ?? Date.now;
    this.apiBase = options.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
    this.accountBase = options.domain === 'lark' ? 'https://accounts.larksuite.com' : 'https://accounts.feishu.cn';
  }

  authorizationUrl(state: string, codeChallenge: string, scopes: string[] = ['docs:read']): string {
    if (typeof state !== 'string' || !state || state.length > 1024 || /[\x00-\x20]/.test(state)
      || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) throw new DocsUpstreamError('invalid_request');
    if (!Array.isArray(scopes) || scopes.some(scope => !['docs:read', 'docs:write'].includes(scope))) throw new DocsUpstreamError('invalid_request');
    const upstreamScopes = [...this.scopes, ...(scopes.includes('docs:write') ? WRITE_DOCS_SCOPES : [])];
    const url = new URL('/open-apis/authen/v1/authorize', this.accountBase);
    url.search = new URLSearchParams({ client_id: this.options.appId, redirect_uri: this.options.redirectUri,
      response_type: 'code', scope: upstreamScopes.join(' '), state, code_challenge: codeChallenge, code_challenge_method: 'S256' }).toString();
    return url.toString();
  }

  async exchangeCode(code: string, codeVerifier: string): Promise<LarkTokens> {
    if (!credential(code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) throw new DocsUpstreamError('invalid_request');
    return this.tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: this.options.redirectUri, code_verifier: codeVerifier });
  }

  async refreshTokens(tokens: LarkTokens): Promise<LarkTokens> {
    if (!credential(tokens.refreshToken) || (tokens.refreshExpiresAt !== undefined && tokens.refreshExpiresAt <= this.now())) throw new DocsUpstreamError('unauthorized');
    // A refresh token is single-use: never retry here or retain the consumed token.
    return this.tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken });
  }

  private async tokenRequest(grant: Record<string, string>): Promise<LarkTokens> {
    const payload = data(await this.request('/open-apis/authen/v2/oauth/token', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: this.options.appId, client_secret: this.options.appSecret, ...grant }),
    }));
    const now = this.now();
    if (!credential(payload.access_token) || !Number.isSafeInteger(payload.expires_in) || Number(payload.expires_in) <= 0) throw new DocsUpstreamError('upstream');
    const result: LarkTokens = { accessToken: payload.access_token, expiresAt: now + Number(payload.expires_in) * 1000 };
    if (payload.scope !== undefined) {
      if (typeof payload.scope !== 'string' || payload.scope.length > 8192 || !/^[A-Za-z0-9_: .-]*$/.test(payload.scope)) throw new DocsUpstreamError('upstream');
      result.scopes = [...new Set(payload.scope.split(' ').filter(Boolean))];
    }
    if (payload.refresh_token !== undefined) {
      if (!credential(payload.refresh_token)) throw new DocsUpstreamError('upstream');
      result.refreshToken = payload.refresh_token;
      if (payload.refresh_token_expires_in !== undefined) {
        if (!Number.isSafeInteger(payload.refresh_token_expires_in) || Number(payload.refresh_token_expires_in) <= 0) throw new DocsUpstreamError('upstream');
        result.refreshExpiresAt = now + Number(payload.refresh_token_expires_in) * 1000;
      }
    }
    if (!Number.isSafeInteger(result.expiresAt) || (result.refreshExpiresAt !== undefined && !Number.isSafeInteger(result.refreshExpiresAt))) throw new DocsUpstreamError('upstream');
    return result;
  }

  async identity(tokens: LarkTokens): Promise<LarkIdentity> {
    const payload = data(await this.userGet('/open-apis/authen/v1/user_info', tokens));
    if (typeof payload.open_id !== 'string' || !tokenPattern.test(payload.open_id)
      || typeof payload.tenant_key !== 'string' || !tokenPattern.test(payload.tenant_key)
      || (payload.name !== undefined && (typeof payload.name !== 'string' || payload.name.length > 1000))) throw new DocsUpstreamError('upstream');
    return { openId: payload.open_id, tenantKey: payload.tenant_key, ...(typeof payload.name === 'string' ? { name: payload.name } : {}) };
  }

  async readDocument(tokens: LarkTokens, input: { url: string; maxChars?: number }): Promise<DocumentResult> {
    const maxChars = input.maxChars ?? 60_000;
    if (!Number.isInteger(maxChars) || maxChars < 1 || maxChars > 100_000) throw new DocsUpstreamError('invalid_request');
    this.documentUrl(input.url); // Preserve the existing read surface: URLs only, never bare IDs.
    const documentId = await this.resolveDocument(tokens, input.url);
    const prefix = `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}`;
    const metadata = data(await this.userGet(prefix, tokens));
    if (!object(metadata.document) || typeof metadata.document.title !== 'string'
      || (metadata.document.document_id !== undefined && metadata.document.document_id !== documentId)) throw new DocsUpstreamError('upstream');
    const raw = data(await this.userGet(`${prefix}/raw_content`, tokens));
    if (typeof raw.content !== 'string') throw new DocsUpstreamError('upstream');
    const characters: string[] = [];
    let truncated = false;
    for (const character of raw.content) {
      if (characters.length === maxChars) { truncated = true; break; }
      characters.push(character);
    }
    const content = truncated ? characters.join('') + '\n\n[内容已截断]' : raw.content;
    return { documentId, type: 'docx', title: metadata.document.title, content, truncated };
  }

  async createDocument(tokens: LarkTokens, input: { title: string; folderToken?: string }): Promise<CreatedDocument> {
    if (typeof input.title !== 'string' || !input.title.trim() || [...input.title].length > 800
      || /[\x00-\x1f\x7f]/.test(input.title) || (input.folderToken !== undefined && (typeof input.folderToken !== 'string' || !tokenPattern.test(input.folderToken)))) throw new DocsUpstreamError('invalid_request');
    const payload = data(await this.userWrite('/open-apis/docx/v1/documents', tokens, 'POST', {
      title: input.title, ...(input.folderToken !== undefined ? { folder_token: input.folderToken } : {}),
    }));
    const document = payload.document;
    if (!object(document) || typeof document.document_id !== 'string' || !tokenPattern.test(document.document_id)
      || typeof document.title !== 'string' || !revision(document.revision_id)) throw new DocsUpstreamError('upstream', undefined, true);
    return { documentId: document.document_id, title: document.title, revisionId: document.revision_id };
  }

  async getDocumentBlocks(tokens: LarkTokens, input: { document: string; pageToken?: string; revisionId?: number }): Promise<DocumentBlocks> {
    if ((input.revisionId !== undefined && !revision(input.revisionId))
      || (input.pageToken !== undefined && (typeof input.pageToken !== 'string' || !input.pageToken || input.pageToken.length > 2048 || /[\x00-\x20\x7f]/.test(input.pageToken)))) throw new DocsUpstreamError('invalid_request');
    const documentId = await this.resolveDocument(tokens, input.document);
    const revisionId = input.revisionId ?? await this.documentRevision(tokens, documentId);
    const query = new URLSearchParams({ page_size: '100', document_revision_id: String(revisionId),
      ...(input.pageToken !== undefined ? { page_token: input.pageToken } : {}) });
    const payload = data(await this.userGet(`/open-apis/docx/v1/documents/${documentId}/blocks?${query}`, tokens));
    if (!Array.isArray(payload.items) || payload.items.length > 100 || typeof payload.has_more !== 'boolean'
      || (payload.has_more && (typeof payload.page_token !== 'string' || !payload.page_token || payload.page_token.length > 2048 || /[\x00-\x20\x7f]/.test(payload.page_token)))) throw new DocsUpstreamError('upstream');
    return { documentId, revisionId, items: payload.items.map(block => this.blockSummary(block)), hasMore: payload.has_more,
      ...(payload.has_more ? { pageToken: payload.page_token as string } : {}) };
  }

  async appendDocument(tokens: LarkTokens, input: { document: string; text: string; expectedRevision?: number }): Promise<AppendedDocument> {
    this.plainText(input.text, 20000);
    if (!input.text || (input.expectedRevision !== undefined && !revision(input.expectedRevision))) throw new DocsUpstreamError('invalid_request');
    const lines = input.text.replace(/\r\n?/g, '\n').split('\n');
    if (lines.length > 50 || lines.some(line => [...line].length > 2000)) throw new DocsUpstreamError('invalid_request');
    const documentId = await this.resolveDocument(tokens, input.document);
    return this.mutate(documentId, async () => {
      if (input.expectedRevision !== undefined && await this.documentRevision(tokens, documentId) !== input.expectedRevision) throw new DocsUpstreamError('revision_conflict');
      const query = new URLSearchParams({ document_revision_id: String(input.expectedRevision ?? -1) });
      const payload = data(await this.userWrite(`/open-apis/docx/v1/documents/${documentId}/blocks/${documentId}/children?${query}`, tokens, 'POST', {
        children: lines.map(content => ({ block_type: 2, text: { elements: [{ text_run: { content } }] } })), index: -1,
      }));
      if (!revision(payload.document_revision_id) || !Array.isArray(payload.children) || payload.children.length !== lines.length) throw new DocsUpstreamError('upstream', undefined, true);
      const blockIds = payload.children.map(block => {
        if (!object(block) || typeof block.block_id !== 'string' || !tokenPattern.test(block.block_id)) throw new DocsUpstreamError('upstream', undefined, true);
        return block.block_id;
      });
      return { documentId, revisionId: payload.document_revision_id, blockIds };
    });
  }

  async updateDocumentBlock(tokens: LarkTokens, input: { document: string; blockId: string; text: string; expectedRevision: number }): Promise<UpdatedDocumentBlock> {
    this.plainText(input.text, 2000);
    if (typeof input.blockId !== 'string' || !tokenPattern.test(input.blockId) || !revision(input.expectedRevision)) throw new DocsUpstreamError('invalid_request');
    const documentId = await this.resolveDocument(tokens, input.document);
    if (input.blockId === documentId) throw new DocsUpstreamError('unsupported_block');
    return this.mutate(documentId, async () => {
      if (await this.documentRevision(tokens, documentId) !== input.expectedRevision) throw new DocsUpstreamError('revision_conflict');
      const path = `/open-apis/docx/v1/documents/${documentId}/blocks/${input.blockId}?document_revision_id=${input.expectedRevision}`;
      const current = data(await this.userGet(path, tokens));
      const block = this.blockSummary(current.block);
      if (block.blockId !== input.blockId || !textKeys[block.blockType] || !block.textComplete) throw new DocsUpstreamError('unsupported_block');
      const payload = data(await this.userWrite(path, tokens, 'PATCH', { update_text_elements: { elements: [{ text_run: { content: input.text } }] } }));
      if (!revision(payload.document_revision_id) || !object(payload.block) || payload.block.block_id !== input.blockId) throw new DocsUpstreamError('upstream', undefined, true);
      return { documentId, revisionId: payload.document_revision_id, blockId: input.blockId };
    });
  }

  private async mutate<T>(documentId: string, operation: () => Promise<T>): Promise<T> {
    // Serializes this process only; Lark's revision parameter is not an atomic lock
    // against edits from another process or the document's web editor.
    const previous = this.mutations.get(documentId) ?? Promise.resolve();
    const result = previous.catch(() => {}).then(operation);
    this.mutations.set(documentId, result);
    try { return await result; }
    finally { if (this.mutations.get(documentId) === result) this.mutations.delete(documentId); }
  }

  private plainText(value: string, limit: number) {
    if (typeof value !== 'string' || [...value].length > limit || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) throw new DocsUpstreamError('invalid_request');
  }

  private blockSummary(value: unknown): DocumentBlocks['items'][number] {
    if (!object(value) || typeof value.block_id !== 'string' || !tokenPattern.test(value.block_id)
      || !Number.isSafeInteger(value.block_type) || Number(value.block_type) < 1) throw new DocsUpstreamError('upstream');
    const result: DocumentBlocks['items'][number] = { blockId: value.block_id, blockType: Number(value.block_type) };
    const key = textKeys[result.blockType];
    if (key) {
      const text = value[key];
      if (!object(text) || !Array.isArray(text.elements)) throw new DocsUpstreamError('upstream');
      let content = ''; let complete = true;
      for (const element of text.elements) {
        if (!object(element)) throw new DocsUpstreamError('upstream');
        if (object(element.text_run) && typeof element.text_run.content === 'string') content += element.text_run.content;
        else { content += '[非纯文本元素]'; complete = false; }
      }
      result.text = content;
      result.textComplete = complete;
    }
    return result;
  }

  private async documentRevision(tokens: LarkTokens, documentId: string): Promise<number> {
    const payload = data(await this.userGet(`/open-apis/docx/v1/documents/${documentId}`, tokens));
    if (!object(payload.document) || payload.document.document_id !== documentId || !revision(payload.document.revision_id)) throw new DocsUpstreamError('upstream');
    return payload.document.revision_id;
  }

  private async resolveDocument(tokens: LarkTokens, input: string): Promise<string> {
    if (typeof input !== 'string') throw new DocsUpstreamError('invalid_request');
    if (tokenPattern.test(input)) return input;
    const document = this.documentUrl(input);
    if (document.type === 'docx') return document.token;
    const payload = data(await this.userGet(`/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(document.token)}`, tokens));
    if (!object(payload.node)) throw new DocsUpstreamError('upstream');
    if (payload.node.obj_type !== 'docx') throw new DocsUpstreamError('unsupported_document');
    if (typeof payload.node.obj_token !== 'string' || !tokenPattern.test(payload.node.obj_token)) throw new DocsUpstreamError('upstream');
    return payload.node.obj_token;
  }

  private documentUrl(input: string): { type: 'docx' | 'wiki'; token: string } {
    if (typeof input !== 'string' || input.length > 4096 || /[\x00-\x20\\]/.test(input)) throw new DocsUpstreamError('invalid_request');
    let url: URL;
    try { url = new URL(input); } catch { throw new DocsUpstreamError('invalid_request'); }
    const authority = input.match(/^https:\/\/([^/?#]+)([^?#]*)/i);
    const suffix = this.options.domain === 'lark' ? 'larksuite.com' : 'feishu.cn';
    const tenant = url.hostname.slice(0, -(suffix.length + 1));
    const labels = tenant.split('.');
    if (!authority || url.protocol !== 'https:' || url.username || url.password || url.port
      || !url.hostname.endsWith(`.${suffix}`) || url.hostname.length > 253
      || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
      || /[@:]/.test(authority[1]!) || ['open', 'accounts', 'www'].includes(labels[0]!)) throw new DocsUpstreamError('invalid_request');
    const path = authority[2]!.match(/^\/(docx|wiki)\/([A-Za-z0-9_-]{1,256})\/?$/);
    if (!path) {
      if (/^\/(?:doc|docs|sheet|sheets|base|bitable|file|slides|mindnote)\//.test(authority[2]!)) throw new DocsUpstreamError('unsupported_document');
      throw new DocsUpstreamError('invalid_request');
    }
    return { type: path[1] as 'docx' | 'wiki', token: path[2]! };
  }

  private userGet(path: string, tokens: LarkTokens): Promise<Json> {
    if (!credential(tokens.accessToken)) return Promise.reject(new DocsUpstreamError('unauthorized'));
    return this.request(path, { method: 'GET', headers: { authorization: `Bearer ${tokens.accessToken}` } });
  }

  private userWrite(path: string, tokens: LarkTokens, method: 'POST' | 'PATCH', body: Json): Promise<Json> {
    if (!credential(tokens.accessToken)) return Promise.reject(new DocsUpstreamError('unauthorized'));
    // A mutation is sent once only. A timeout/transport failure may have committed upstream.
    return this.request(path, { method, headers: { authorization: `Bearer ${tokens.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(response => {
      data(response); // Validate the envelope while uncertain mutation failures are still tagged below.
      return response;
    }).catch(error => {
      if (error instanceof DocsUpstreamError && !['unauthorized', 'forbidden', 'not_found', 'revision_conflict'].includes(error.kind)) {
        throw new DocsUpstreamError(error.kind, error.code, true);
      }
      throw error;
    });
  }

  private async request(path: string, init: RequestInit): Promise<Json> {
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancelReader = () => { void reader?.cancel().catch(() => {}); };
    controller.signal.addEventListener('abort', cancelReader, { once: true });
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new DocsUpstreamError('timeout')); }, REQUEST_TIMEOUT);
    });
    const execute = async (): Promise<Json> => {
      const response = await this.fetcher(this.apiBase + path, { ...init, redirect: 'error', signal: controller.signal });
      const size = response.headers.get('content-length');
      if (size !== null && Number(size) > RESPONSE_LIMIT) {
        void response.body?.cancel().catch(() => {});
        throw new DocsUpstreamError('response_too_large');
      }
      const chunks: Uint8Array[] = []; let length = 0;
      reader = response.body?.getReader();
      if (controller.signal.aborted) { cancelReader(); throw new DocsUpstreamError('timeout'); }
      if (reader) {
        for (;;) {
          const item = await reader.read();
          if (item.done) break;
          length += item.value.byteLength;
          if (length > RESPONSE_LIMIT) throw new DocsUpstreamError('response_too_large');
          chunks.push(item.value);
        }
      }
      let parsed: unknown;
      try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length))); }
      catch { throw response.ok ? new DocsUpstreamError('upstream') : upstreamError(response.status); }
      if (!object(parsed)) throw response.ok ? new DocsUpstreamError('upstream') : upstreamError(response.status);
      const code = businessCode(parsed);
      if (!response.ok || (code !== undefined && code !== 0) || typeof parsed.error === 'string') throw upstreamError(response.status, code, parsed.error);
      return parsed;
    };
    try { return await Promise.race([execute(), timeout]); }
    catch (error) {
      if (error instanceof DocsUpstreamError) throw error;
      throw new DocsUpstreamError(controller.signal.aborted ? 'timeout' : 'upstream');
    } finally {
      clearTimeout(timer); cancelReader();
      controller.signal.removeEventListener('abort', cancelReader);
    }
  }
}
