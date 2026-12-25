import type { SheetTarget, SheetUpdate, SheetUpdateResult, AppendedDocument, CreatedDocument, DocsLarkClient, DocumentBlocks, DocumentResult, LarkIdentity, LarkTokens, UpdatedDocumentBlock } from './types.ts';

export const DEFAULT_DOCS_SCOPES = [
  'docx:document:readonly', 'sheets:spreadsheet:readonly', 'wiki:wiki:readonly', 'contact:user.base:readonly', 'offline_access',
] as const;
export const WRITE_DOCS_SCOPES = ['docx:document:write_only', 'docx:document:create', 'sheets:spreadsheet:write_only'] as const;

export type DocsUpstreamErrorKind = 'invalid_request' | 'unsupported_document' | 'unauthorized'
  | 'read_limit' | 'forbidden' | 'not_found' | 'revision_conflict' | 'unsupported_block' | 'timeout' | 'response_too_large' | 'upstream';
const messages: Record<DocsUpstreamErrorKind, string> = {
  invalid_request: '请提供有效的所属平台文档链接、文档 ID 和操作参数。',
  read_limit: '已达到单次读取请求上限。',
  unsupported_document: '支持读取新版文档、电子表格和指向它们的 Wiki，写入仅支持新版文档。',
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

class ReadBuffer {
  readonly sheets: SheetTarget[] = [];
  private parts: string[] = [];
  private remaining: number;
  truncated = false;
  constructor(limit: number) { this.remaining = limit; }
  append(text: string) {
    let end = 0;
    for (const char of text) {
      if (!this.remaining) { this.truncated = true; break; }
      this.remaining--;
      end += char.length;
    }
    this.parts.push(text.slice(0, end));
  }
  content() { return this.parts.join('') + (this.truncated ? '\n\n[内容已截断]' : ''); }
}

type ReadData = (path: string) => Promise<Json>;

function columnName(index: number) {
  let name = '';
  for (; index > 0; index = Math.floor((index - 1) / 26)) name = String.fromCharCode(65 + (index - 1) % 26) + name;
  return name;
}

function cellText(value: unknown): string {
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(cellText).join('');
  if (object(value)) {
    if (typeof value.text === 'string') return value.text + (typeof value.link === 'string' ? ` (${value.link})` : '');
    return JSON.stringify(value);
  }
  return String(value);
}

async function readSheets(get: ReadData, output: ReadBuffer, token: string, selected?: string, blockId?: string) {
  const { sheets } = await get(`/open-apis/sheets/v3/spreadsheets/${token}/sheets/query`);
  if (!Array.isArray(sheets)) throw new DocsUpstreamError('upstream');
  let found = false;
  for (const sheet of sheets) {
    if (!object(sheet) || typeof sheet.sheet_id !== 'string' || !tokenPattern.test(sheet.sheet_id)) throw new DocsUpstreamError('upstream');
    if (selected && selected !== sheet.sheet_id) continue;
    const grid = sheet.grid_properties;
    if (typeof sheet.title !== 'string' || !object(grid) || !revision(grid.row_count) || !revision(grid.column_count)) throw new DocsUpstreamError('upstream');
    output.append(`${found ? '\n\n' : ''}【${sheet.title}】(sheet=${sheet.sheet_id})`);
    found = true;
    if (output.truncated) return;
    if (!grid.column_count) continue;
    // Bound each range, including large, mostly empty grids. Preserve actual row numbers.
    let target: SheetTarget | undefined;
    const step = Math.max(1, Math.min(500, Math.floor(10000 / grid.column_count)));
    for (let start = 1; start <= grid.row_count; start += step) {
      const end = Math.min(start + step - 1, grid.row_count);
      const range = `${sheet.sheet_id}!A${start}:${columnName(grid.column_count)}${end}`;
      const response = await get(`/open-apis/sheets/v2/spreadsheets/${token}/values/${range}?valueRenderOption=FormattedValue&dateTimeRenderOption=FormattedString`);
      const { valueRange } = response;
      if (!object(valueRange) || !Array.isArray(valueRange.values) || valueRange.values.length > end - start + 1) throw new DocsUpstreamError('upstream');
      const version = response.revision ?? valueRange.revision;
      if (response.spreadsheetToken !== undefined && response.spreadsheetToken !== token) throw new DocsUpstreamError('upstream');
      if (target && version !== target.revisionId) throw new DocsUpstreamError('revision_conflict');
      if (start === 1 && revision(version)) {
        target = { spreadsheetToken: token, sheetId: sheet.sheet_id, revisionId: version, ...(blockId ? { blockId } : {}) };
        output.sheets.push(target);
      }
      for (const [i, row] of valueRange.values.entries()) {
        if (row === null) continue;
        if (!Array.isArray(row) || row.length > grid.column_count) throw new DocsUpstreamError('upstream');
        const line = row.map(cell => cellText(cell).replaceAll('\t', '\\t').replace(/\r\n?|\n/g, '\\n')).join('\t').replace(/\t+$/, '');
        if (line) output.append(`\n${start + i}\t${line}`);
        if (output.truncated) return;
      }
    }
  }
  if (!found) throw new DocsUpstreamError('not_found');
}

function embeddedTarget(block: Json) {
  if (block.block_type !== 30 || typeof block.block_id !== 'string' || !tokenPattern.test(block.block_id)
    || !object(block.sheet) || typeof block.sheet.token !== 'string') return;
  const match = /^([A-Za-z0-9_-]{1,256})_([A-Za-z0-9-]{1,256})$/.exec(block.sheet.token);
  if (match) return { spreadsheetToken: match[1]!, sheetId: match[2]!, blockId: block.block_id };
}

async function readEmbeddedSheets(get: ReadData, output: ReadBuffer, prefix: string, revisionId: unknown) {
  const query = new URLSearchParams({ page_size: '100' });
  if (revision(revisionId)) query.set('document_revision_id', String(revisionId));
  let count = 0;
  let incomplete = false;
  do {
    const page = await get(`${prefix}/blocks?${query}`);
    if (!Array.isArray(page.items) || page.items.length > 100 || typeof page.has_more !== 'boolean') throw new DocsUpstreamError('upstream');
    for (const block of page.items) {
      if (!object(block)) throw new DocsUpstreamError('upstream');
      if (block.block_type !== 30) continue;
      output.append(`\n\n[内嵌表格 ${++count}]\n`);
      if (output.truncated) return;
      try {
        const ref = embeddedTarget(block);
        if (!ref) throw new DocsUpstreamError('upstream');
        await readSheets(get, output, ref.spreadsheetToken, ref.sheetId, ref.blockId);
      } catch (error) {
        if (!(error instanceof DocsUpstreamError) || ['unauthorized', 'read_limit'].includes(error.kind)) throw error;
        output.append(`[表格读取失败，${error.kind}]`);
        incomplete = true;
      }
      if (output.truncated) return;
    }
    if (!page.has_more) break;
    if (typeof page.page_token !== 'string' || !page.page_token || page.page_token.length > 2048 || page.page_token === query.get('page_token')) throw new DocsUpstreamError('upstream');
    query.set('page_token', page.page_token);
  } while (true);
  output.truncated = incomplete;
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
    const { type, token: documentId } = await this.resolveUrl(tokens, input.url);
    const output = new ReadBuffer(maxChars);
    let requests = 0;
    const get = async (path: string) => {
      if (++requests > 40) throw new DocsUpstreamError('read_limit');
      return data(await this.userGet(path, tokens));
    };
    let title: string;
    if (type === 'sheet') {
      const ids = new URL(input.url).searchParams.getAll('sheet');
      if (ids.length > 1 || (ids[0] !== undefined && !tokenPattern.test(ids[0]))) throw new DocsUpstreamError('invalid_request');
      const { spreadsheet } = await get(`/open-apis/sheets/v3/spreadsheets/${documentId}`);
      if (!object(spreadsheet) || typeof spreadsheet.title !== 'string'
        || (spreadsheet.token !== undefined && spreadsheet.token !== documentId)) throw new DocsUpstreamError('upstream');
      title = spreadsheet.title;
      try {
        await readSheets(get, output, documentId, ids[0]);
      } catch (error) {
        if (!(error instanceof DocsUpstreamError && error.kind === 'read_limit')) throw error;
        output.truncated = true;
      }
    } else {
      const prefix = `/open-apis/docx/v1/documents/${documentId}`;
      const { document } = await get(prefix);
      if (!object(document) || typeof document.title !== 'string'
        || (document.document_id !== undefined && document.document_id !== documentId)) throw new DocsUpstreamError('upstream');
      title = document.title;
      const raw = await get(`${prefix}/raw_content`);
      if (typeof raw.content !== 'string') throw new DocsUpstreamError('upstream');
      output.append(raw.content);
      if (!output.truncated) {
        try {
          await readEmbeddedSheets(get, output, prefix, document.revision_id);
        } catch (error) {
          if (!(error instanceof DocsUpstreamError) || error.kind === 'unauthorized') throw error;
          output.append(`\n\n[未能完整检查内嵌表格，${error.kind}]`);
          output.truncated = true;
        }
      }
    }
    return { documentId, type, title, content: output.content(), truncated: output.truncated, ...(output.sheets.length ? { sheets: output.sheets } : {}) };
  }

  async updateSheetRange(tokens: LarkTokens, input: SheetUpdate): Promise<SheetUpdateResult> {
    const { spreadsheetToken, sheetId, blockId, expectedRevision, values } = input;
    if (![spreadsheetToken, sheetId, ...(blockId === undefined ? [] : [blockId])].every(v => typeof v === 'string' && tokenPattern.test(v))
      || !revision(expectedRevision) || typeof input.range !== 'string') throw new DocsUpstreamError('invalid_request');
    const match = /^([A-Za-z]{1,3})([1-9][0-9]{0,6})(?::([A-Za-z]{1,3})([1-9][0-9]{0,6}))?$/.exec(input.range);
    if (!match) throw new DocsUpstreamError('invalid_request');
    const column = (name: string) => [...name.toUpperCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
    const width = column(match[3] ?? match[1]!) - column(match[1]!) + 1;
    const height = Number(match[4] ?? match[2]) - Number(match[2]) + 1;
    if (width < 1 || width > 100 || height < 1 || width * height > 1000 || !Array.isArray(values) || values.length !== height) throw new DocsUpstreamError('invalid_request');
    for (const row of values) {
      if (!Array.isArray(row) || row.length !== width) throw new DocsUpstreamError('invalid_request');
      for (const cell of row) {
        if (typeof cell === 'string') this.plainText(cell, 2000);
        else if (typeof cell !== 'boolean' && !Number.isFinite(cell)) throw new DocsUpstreamError('invalid_request');
      }
    }
    const target = await this.resolveUrl(tokens, input.url);
    const ids = new URL(input.url).searchParams.getAll('sheet');
    if (ids.length > 1 || (ids.length && ids[0] !== sheetId)) throw new DocsUpstreamError('invalid_request');
    const a1 = input.range.toUpperCase();
    const range = sheetId + '!' + (match[3] ? a1 : a1 + ':' + a1);
    return this.mutate('sheet:' + spreadsheetToken, async () => {
      if (target.type === 'docx') {
        if (!blockId) throw new DocsUpstreamError('invalid_request');
        const { block } = data(await this.userGet(`/open-apis/docx/v1/documents/${target.token}/blocks/${blockId}`, tokens));
        const ref = object(block) && embeddedTarget(block);
        if (!ref || ref.blockId !== blockId || ref.spreadsheetToken !== spreadsheetToken || ref.sheetId !== sheetId) throw new DocsUpstreamError('revision_conflict');
      } else if (blockId !== undefined || target.token !== spreadsheetToken) throw new DocsUpstreamError('invalid_request');
      const path = `/open-apis/sheets/v2/spreadsheets/${spreadsheetToken}/values`;
      const current = data(await this.userGet(`${path}/${range}`, tokens));
      if (!object(current.valueRange) || (current.spreadsheetToken !== undefined && current.spreadsheetToken !== spreadsheetToken)
        || !revision(current.revision ?? current.valueRange.revision)) throw new DocsUpstreamError('upstream');
      if ((current.revision ?? current.valueRange.revision) !== expectedRevision) throw new DocsUpstreamError('revision_conflict');
      const result = data(await this.userWrite(path, tokens, 'PUT', { valueRange: { range, values } }));
      if (result.updatedCells !== width * height || (result.updatedRange !== range && !(width * height === 1 && result.updatedRange === range.split(':')[0]))
        || (result.spreadsheetToken !== undefined && result.spreadsheetToken !== spreadsheetToken)) throw new DocsUpstreamError('upstream', undefined, true);
      return { sheetId, range: a1, updatedCells: result.updatedCells, ...(revision(result.revision) ? { revisionId: result.revision } : {}) };
    });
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
    const document = await this.resolveUrl(tokens, input);
    if (document.type !== 'docx') throw new DocsUpstreamError('unsupported_document');
    return document.token;
  }

  private async resolveUrl(tokens: LarkTokens, input: string): Promise<{ type: 'docx' | 'sheet'; token: string }> {
    const document = this.documentUrl(input);
    if (document.type !== 'wiki') return { type: document.type, token: document.token };
    const payload = data(await this.userGet(`/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(document.token)}`, tokens));
    if (!object(payload.node)) throw new DocsUpstreamError('upstream');
    if (payload.node.obj_type !== 'docx' && payload.node.obj_type !== 'sheet') throw new DocsUpstreamError('unsupported_document');
    if (typeof payload.node.obj_token !== 'string' || !tokenPattern.test(payload.node.obj_token)) throw new DocsUpstreamError('upstream');
    return { type: payload.node.obj_type, token: payload.node.obj_token };
  }

  private documentUrl(input: string): { type: 'docx' | 'wiki' | 'sheet'; token: string } {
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
    const path = authority[2]!.match(/^\/(docx|wiki|sheets?)\/([A-Za-z0-9_-]{1,256})\/?$/);
    if (!path) {
      if (/^\/(?:doc|docs|sheet|sheets|base|bitable|file|slides|mindnote)\//.test(authority[2]!)) throw new DocsUpstreamError('unsupported_document');
      throw new DocsUpstreamError('invalid_request');
    }
    return { type: path[1] === 'wiki' || path[1] === 'docx' ? path[1] : 'sheet', token: path[2]! };
  }

  private userGet(path: string, tokens: LarkTokens): Promise<Json> {
    if (!credential(tokens.accessToken)) return Promise.reject(new DocsUpstreamError('unauthorized'));
    return this.request(path, { method: 'GET', headers: { authorization: `Bearer ${tokens.accessToken}` } });
  }

  private userWrite(path: string, tokens: LarkTokens, method: 'POST' | 'PATCH' | 'PUT', body: Json): Promise<Json> {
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
