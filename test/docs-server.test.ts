import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { request as httpRequest } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { createDocsApp } from '../src/docs-mcp/server.ts';
import { DocsStore } from '../src/docs-mcp/store.ts';
import { DocsUpstreamError } from '../src/docs-mcp/lark.ts';
import type { DocsLarkClient, DocsServiceConfig, LarkTokens } from '../src/docs-mcp/types.ts';

const PUBLIC_ORIGIN = 'https://mcp.yoroll.io';
const RESOURCE = `${PUBLIC_ORIGIN}/lark/mcp`;
const verifier = 'v'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');

class StubLark implements DocsLarkClient {
  readonly reads: { token: string; url: string }[] = [];
  readonly operations: { token: string; operation: string; input: unknown }[] = [];
  refreshCalls = 0;
  writeError: 'unauthorized' | 'timeout' | undefined;
  readonly forbidden = new Set<string>();
  readGate: (() => Promise<void>) | undefined;
  authorizationUrl(state: string, codeChallenge: string) {
    const url = new URL('https://accounts.larksuite.com/open-apis/authen/v1/authorize');
    url.search = new URLSearchParams({ state, code_challenge: codeChallenge }).toString();
    return url.href;
  }
  async exchangeCode(code: string, codeVerifier: string): Promise<LarkTokens> {
    assert.match(codeVerifier, /^[A-Za-z0-9_-]{43}$/);
    return { accessToken: `lark-access:${code}`, refreshToken: `lark-refresh:${code}`, expiresAt: Date.now() + 3_600_000, refreshExpiresAt: Date.now() + 86_400_000 };
  }
  async refreshTokens(tokens: LarkTokens): Promise<LarkTokens> {
    this.refreshCalls++;
    return { ...tokens, accessToken: `${tokens.accessToken}:new`, expiresAt: Date.now() + 3_600_000 };
  }
  async identity(tokens: LarkTokens) { return { openId: tokens.accessToken.split(':')[1]!, tenantKey: 'team' }; }
  async readDocument(tokens: LarkTokens, input: { url: string; maxChars?: number }) {
    this.reads.push({ token: tokens.accessToken, url: input.url });
    const user = tokens.accessToken.split(':')[1]!;
    if (this.forbidden.has(user)) throw new DocsUpstreamError('forbidden', 1770032);
    await this.readGate?.();
    return { documentId: 'Document123', type: 'docx' as const, title: `title:${user}`, content: `document:${user}`, truncated: false };
  }
  private operation(tokens: LarkTokens, operation: string, input: unknown) {
    this.operations.push({ token: tokens.accessToken, operation, input });
    if (this.forbidden.has(tokens.accessToken.split(':')[1]!)) throw new DocsUpstreamError('forbidden');
    if (this.writeError && operation !== 'blocks') throw new DocsUpstreamError(this.writeError, undefined, this.writeError === 'timeout');
  }
  async createDocument(tokens: LarkTokens, input: { title: string; folderToken?: string }) {
    this.operation(tokens, 'create', input);
    return { documentId: 'NewDocument123', title: input.title, revisionId: 1 };
  }
  async getDocumentBlocks(tokens: LarkTokens, input: { document: string; pageToken?: string; revisionId?: number }) {
    this.operation(tokens, 'blocks', input);
    return { documentId: 'Document123', revisionId: 2, items: [{ blockId: 'Block123', blockType: 2, text: 'existing' }], hasMore: false };
  }
  async appendDocument(tokens: LarkTokens, input: { document: string; text: string; expectedRevision?: number }) {
    this.operation(tokens, 'append', input);
    return { documentId: 'Document123', revisionId: 3, blockIds: ['Block456'] };
  }
  async updateSheetRange(tokens: LarkTokens, input: { sheetId: string; range: string }) {
    this.operation(tokens, 'sheet', input);
    return { sheetId: input.sheetId, range: input.range, updatedCells: 1 };
  }
  async updateDocumentBlock(tokens: LarkTokens, input: { document: string; blockId: string; text: string; expectedRevision: number }) {
    this.operation(tokens, 'update', input);
    return { documentId: 'Document123', revisionId: 3, blockId: input.blockId };
  }
}

async function fixture(t: TestContext) {
  const temporary = await mkdtemp(join(tmpdir(), 'docs-server-'));
  const directory = await realpath(temporary);
  const config: DocsServiceConfig = {
    publicUrl: new URL(`${PUBLIC_ORIGIN}/`), resourceUrl: new URL(RESOURCE), host: '127.0.0.1', port: 0,
    statePath: join(directory, 'private', 'auth.sqlite'), encryptionKey: randomBytes(32), domain: 'lark',
    allowedTenantKeys: new Set(['team']), bootstrapOpenIds: new Set(),
    allowedRedirectOrigins: new Set(['https://client.example']), allowedMetadataOrigins: new Set(['https://metadata.example']),
  };
  const store = new DocsStore(config.statePath, config.encryptionKey);
  const lark = new StubLark();
  const { app } = createDocsApp(config, store, lark);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Node's built-in fetch does not preserve a custom Host on all versions. Use a
  // real loopback HTTP adapter so production Host/Origin checks stay enabled.
  const httpFetch: typeof fetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.origin, base, '集成测试不得访问外部网络');
    return new Promise<Response>((resolve, reject) => {
      const requestHeaders = new Headers(init.headers);
      const outgoing = httpRequest(url, { method: init.method ?? 'GET', headers: Object.fromEntries(requestHeaders) }, incoming => {
        const chunks: Buffer[] = [];
        incoming.on('data', chunk => { chunks.push(Buffer.from(chunk)); });
        incoming.on('error', reject);
        incoming.on('end', () => {
          const headers = new Headers();
          for (const [name, value] of Object.entries(incoming.headers)) {
            if (Array.isArray(value)) for (const item of value) headers.append(name, item);
            else if (value !== undefined) headers.set(name, value);
          }
          const status = incoming.statusCode!;
          resolve(new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status, headers }));
        });
      });
      outgoing.on('error', reject);
      const abort = () => { outgoing.destroy(new DOMException('Aborted', 'AbortError')); };
      if (init.signal?.aborted) abort();
      else init.signal?.addEventListener('abort', abort, { once: true });
      outgoing.once('close', () => { init.signal?.removeEventListener('abort', abort); });
      if (init.body !== undefined && init.body !== null) {
        assert.ok(typeof init.body === 'string' || init.body instanceof URLSearchParams);
        outgoing.end(String(init.body));
      } else outgoing.end();
    });
  };
  const sdkClients: Client[] = [];
  t.after(async () => {
    await Promise.allSettled(sdkClients.map(client => client.close()));
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const request = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has('Host')) headers.set('Host', 'mcp.yoroll.io');
    return httpFetch(base + path, { ...init, headers, redirect: 'manual' });
  };
  async function authorize(user = 'alice', name = 'Integration client', callbackOrigin?: string, scope = 'docs:read') {
    const registered = await request('/register', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: name, redirect_uris: ['https://client.example/callback'], token_endpoint_auth_method: 'none' }) });
    assert.equal(registered.status, 201);
    const client = await registered.json() as OAuthClientInformationFull;
    const params = new URLSearchParams({ client_id: client.client_id, redirect_uri: client.redirect_uris[0]!, response_type: 'code',
      code_challenge_method: 'S256', code_challenge: challenge, scope, state: `client-state-${user}`, resource: RESOURCE });
    const consent = await request(`/authorize?${params}`);
    assert.equal(consent.status, 200);
    assert.equal(consent.headers.get('referrer-policy'), 'same-origin', '真实HTML表单必须保留同源Origin；no-referrer会产生Origin:null');
    const html = await consent.text();
    const cookie = consent.headers.get('set-cookie')!.split(';')[0]!;
    const id = html.match(/name="request_id" value="([^"]+)"/)![1]!;
    const csrf = html.match(/name="csrf_token" value="([^"]+)"/)![1]!;
    const approved = await request('/consent', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC_ORIGIN, cookie },
      body: new URLSearchParams({ request_id: id, csrf_token: csrf, decision: 'approve' }) });
    assert.equal(approved.status, 200);
    assert.equal(approved.headers.get('referrer-policy'), 'no-referrer', '外部Lark重定向仍不得泄露授权URL');
    const upstream = new URL(approved.headers.get('location')!);
    const callback = await request(`/lark/callback?${new URLSearchParams({ state: upstream.searchParams.get('state')!, code: user })}`, { headers: { cookie, ...(callbackOrigin ? { Origin: callbackOrigin } : {}) } });
    assert.equal(callback.status, 302);
    const redirect = new URL(callback.headers.get('location')!);
    assert.equal(redirect.origin, 'https://client.example');
    assert.equal(redirect.searchParams.get('state'), `client-state-${user}`);
    const exchanged = await request('/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', client_id: client.client_id, code: redirect.searchParams.get('code')!, code_verifier: verifier, redirect_uri: client.redirect_uris[0]!, resource: RESOURCE }) });
    assert.equal(exchanged.status, 200);
    const tokens = await exchanged.json() as OAuthTokens;
    assert.doesNotMatch(JSON.stringify(tokens), /lark-access|lark-refresh/);
    return { client, tokens };
  }
  async function connect(tokens: OAuthTokens) {
    const client = new Client({ name: 'docs-integration-test', version: '1.0.0' }, { capabilities: {} });
    sdkClients.push(client);
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/lark/mcp`), {
      requestInit: { headers: { Host: 'mcp.yoroll.io', Origin: 'https://client.example', Authorization: `Bearer ${tokens.access_token}` } },
      fetch: httpFetch,
    });
    await client.connect(transport);
    return client;
  }
  const rpc = (token?: string, path = '/lark/mcp', extra?: RequestInit) => request(path, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }), ...extra,
  });
  return { config, lark, request, authorize, connect, rpc };
}

test('未授权MCP返回401和资源路径发现挑战，公开元数据正确声明PKCE/CIMD', async t => {
  const f = await fixture(t);
  const response = await f.rpc();
  assert.equal(response.status, 401);
  const metadataUrl = response.headers.get('www-authenticate')?.match(/resource_metadata="([^"]+)"/)?.[1];
  assert.equal(metadataUrl, `${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource/lark/mcp`);
  const resource = await f.request(new URL(metadataUrl!).pathname);
  assert.equal(resource.status, 200);
  const body = await resource.json();
  assert.equal(body.resource, RESOURCE); assert.deepEqual(body.authorization_servers, [`${PUBLIC_ORIGIN}/`]);
  assert.deepEqual(body.scopes_supported, ['docs:read', 'docs:write']);
  const metadata = await (await f.request('/.well-known/oauth-authorization-server')).json();
  assert.equal(metadata.issuer, `${PUBLIC_ORIGIN}/`);
  assert.equal(metadata.authorization_endpoint, `${PUBLIC_ORIGIN}/authorize`);
  assert.equal(metadata.token_endpoint, `${PUBLIC_ORIGIN}/token`);
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  assert.equal(metadata.client_id_metadata_document_supported, true);
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none']);
  assert.deepEqual(metadata.revocation_endpoint_auth_methods_supported, ['none']);
  assert.deepEqual(metadata.response_types_supported, ['code']);
  assert.equal(f.lark.reads.length, 0);
});

test('真实SDK完成initialize/tools-list，唯一工具为带只读注解的read_document', async t => {
  const f = await fixture(t); const auth = await f.authorize(); const client = await f.connect(auth.tokens);
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map(tool => tool.name), ['read_document']);
  assert.deepEqual(listed.tools[0]!.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  assert.equal(listed.tools[0]!.inputSchema.type, 'object');
  assert.deepEqual(listed.tools[0]!.inputSchema.required, ['url']);
  const missing = await client.callTool({ name: 'http_request', arguments: { url: 'http://169.254.169.254/latest/meta-data/' } });
  assert.equal(missing.isError, true);
  assert.match(JSON.stringify(missing.content), /not found|unknown|not registered/i);
  assert.equal(f.lark.reads.length, 0);
});

test('旧只读授权不能列出或直接调用写工具，现有读取继续有效', async t => {
  const f = await fixture(t); const { tokens } = await f.authorize(); const client = await f.connect(tokens);
  for (const name of ['create_document', 'get_document_blocks', 'append_document', 'update_document_block', 'update_sheet_range']) {
    const result = await client.callTool({ name, arguments: {
      title: 'not allowed', document: 'Document123', blockId: 'Block123', text: 'not allowed', expectedRevision: 2,
    } });
    assert.equal(result.isError, true);
  }
  assert.equal(f.lark.operations.length, 0);
  assert.equal((await client.callTool({ name: 'read_document', arguments: { url: 'https://team.larksuite.com/docx/Document123' } })).isError, undefined);
});

test('显式写授权暴露有限写工具且SDK调用全部绑定各自用户', async t => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([
    f.authorize('alice', 'Writer A', undefined, 'docs:read docs:write'),
    f.authorize('bob', 'Writer B', undefined, 'docs:read docs:write'),
  ]);
  const [clientA, clientB] = await Promise.all([f.connect(a.tokens), f.connect(b.tokens)]);
  const listed = await clientA.listTools();
  assert.deepEqual(listed.tools.map(tool => tool.name), ['read_document', 'get_document_blocks', 'create_document', 'append_document', 'update_document_block', 'update_sheet_range']);
  for (const name of ['create_document', 'append_document', 'update_document_block', 'update_sheet_range']) {
    const tool = listed.tools.find(tool => tool.name === name)!;
    assert.equal(tool.annotations?.readOnlyHint, false);
    assert.equal(tool.annotations?.idempotentHint, false);
  }
  assert.equal(listed.tools.find(tool => tool.name === 'get_document_blocks')?.annotations?.readOnlyHint, true);
  assert.equal(listed.tools.find(tool => tool.name === 'update_document_block')?.annotations?.destructiveHint, true);
  const result = await clientA.callTool({ name: 'create_document', arguments: { title: 'new document' } });
  assert.equal((result.structuredContent as { documentId: string }).documentId, 'NewDocument123');
  await clientA.callTool({ name: 'get_document_blocks', arguments: { document: 'NewDocument123', pageToken: 'page-2', revisionId: 2 } });
  const [append, update] = await Promise.all([
    clientA.callTool({ name: 'append_document', arguments: { document: 'NewDocument123', text: 'new text', expectedRevision: 2 } }),
    clientB.callTool({ name: 'update_document_block', arguments: { document: 'https://team.larksuite.com/wiki/BobWiki', blockId: 'Block123', text: 'replacement', expectedRevision: 2 } }),
  ]);
  assert.equal(append.isError, undefined); assert.equal(update.isError, undefined);
  assert.deepEqual(f.lark.operations.map(op => [op.operation, op.token]), [
    ['create', 'lark-access:alice'], ['blocks', 'lark-access:alice'], ['append', 'lark-access:alice'], ['update', 'lark-access:bob'],
  ]);
  assert.deepEqual(f.lark.operations[1]!.input, { document: 'NewDocument123', pageToken: 'page-2', revisionId: 2 });
  const before = f.lark.operations.length;
  for (const expectedRevision of [undefined, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const denied = await clientA.callTool({ name: 'update_document_block', arguments: { document: 'Document123', blockId: 'Block123', text: 'replacement', expectedRevision } });
    assert.equal(denied.isError, true);
  }
  assert.equal(f.lark.operations.length, before, '缺少有效版本的修改不能进入上游');
});

test('写请求的403、过期和超时均安全返回，不刷新或自动重发写入', async t => {
  const f = await fixture(t); const { tokens } = await f.authorize('alice', 'Writer', undefined, 'docs:read docs:write');
  const client = await f.connect(tokens);
  for (const error of ['forbidden', 'unauthorized', 'timeout'] as const) {
    f.lark.forbidden.clear(); f.lark.writeError = undefined;
    if (error === 'forbidden') f.lark.forbidden.add('alice');
    else f.lark.writeError = error;
    const before = f.lark.operations.length;
    const result = await client.callTool({ name: 'append_document', arguments: { document: 'Document123', text: 'write once' } });
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify({ error, ...(error === 'timeout' ? { writeMayHaveApplied: true } : {}) }) }]);
    assert.equal(f.lark.operations.length, before + 1);
    assert.equal(f.lark.refreshCalls, 0);
  }
});

test('写grant换出的只读access token不能继承原grant写能力，撤销立即生效', async t => {
  const f = await fixture(t); const auth = await f.authorize('alice', 'Writer', undefined, 'docs:read docs:write');
  const narrowed = await f.request('/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: auth.client.client_id,
      refresh_token: auth.tokens.refresh_token!, scope: 'docs:read', resource: RESOURCE }) });
  assert.equal(narrowed.status, 200);
  const tokens = await narrowed.json() as OAuthTokens;
  assert.equal(tokens.scope, 'docs:read');
  const client = await f.connect(tokens);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['read_document']);
  assert.equal((await client.callTool({ name: 'create_document', arguments: { title: 'must not create' } })).isError, true);
  assert.equal(f.lark.operations.length, 0);
  const revoked = await f.request('/revoke', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: auth.client.client_id, token: auth.tokens.refresh_token! }) });
  // The consumed refresh token is intentionally not a revocation credential;
  // revoke the currently active refresh token for this grant instead.
  assert.equal(revoked.status, 200);
  await f.request('/revoke', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: auth.client.client_id, token: tokens.refresh_token! }) });
  assert.equal((await f.rpc(auth.tokens.access_token)).status, 401);
  assert.equal((await f.rpc(tokens.access_token)).status, 401);
});

test('两个客户端并发工具调用各用自身Lark授权，HTTP无共享session身份', async t => {
  const f = await fixture(t);
  const [authA, authB] = await Promise.all([f.authorize('alice', 'Client A'), f.authorize('bob', 'Client B')]);
  assert.notEqual(authA.client.client_id, authB.client.client_id);
  const [clientA, clientB] = await Promise.all([f.connect(authA.tokens), f.connect(authB.tokens)]);
  let release!: () => void; let bothEntered!: () => void;
  const entered = new Promise<void>(resolve => { bothEntered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.after(() => { release(); });
  f.lark.readGate = async () => { if (f.lark.reads.length === 2) bothEntered(); await gate; };
  const a = clientA.callTool({ name: 'read_document', arguments: { url: 'https://team.larksuite.com/docx/AliceDoc' } });
  const b = clientB.callTool({ name: 'read_document', arguments: { url: 'https://team.larksuite.com/wiki/BobWiki' } });
  try {
    await Promise.race([entered, new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error('Two clients did not enter document reads concurrently')), 3000); timer.unref(); })]);
    assert.deepEqual(f.lark.reads.map(read => read.token).sort(), ['lark-access:alice', 'lark-access:bob']);
  } finally { release(); }
  const [resultA, resultB] = await Promise.all([a, b]);
  assert.equal(resultA.isError, undefined); assert.equal(resultB.isError, undefined);
  assert.equal((resultA.structuredContent as { content: unknown }).content, 'document:alice');
  assert.equal((resultB.structuredContent as { content: unknown }).content, 'document:bob');
  const raw = await f.rpc(authA.tokens.access_token);
  assert.equal(raw.status, 200); assert.equal(raw.headers.get('mcp-session-id'), null);
});

test('Lark资源无权以isError返回，不刷新也不改用应用token', async t => {
  const f = await fixture(t); const auth = await f.authorize('alice'); const client = await f.connect(auth.tokens);
  f.lark.forbidden.add('alice');
  const result = await client.callTool({ name: 'read_document', arguments: { url: 'https://team.larksuite.com/docx/ForbiddenDoc' } });
  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify({ error: 'forbidden' }) }]);
  assert.equal(f.lark.reads.length, 1); assert.equal(f.lark.reads[0]!.token, 'lark-access:alice');
  assert.equal(f.lark.refreshCalls, 0);
});

test('Host/Origin欺骗不能进入MCP，GET/DELETE禁用，query bearer不能认证', async t => {
  const f = await fixture(t); const { tokens } = await f.authorize();
  for (const host of ['attacker.example', 'mcp.yoroll.io.attacker.example', 'mcp.yoroll.io:444']) {
    const response = await f.rpc(tokens.access_token, '/lark/mcp', { headers: { Host: host, authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' } });
    assert.equal(response.status, 421);
  }
  const spoofedOrigin = await f.rpc(tokens.access_token, '/lark/mcp', { headers: { Host: 'mcp.yoroll.io', Origin: 'https://attacker.example', authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json' } });
  assert.equal(spoofedOrigin.status, 403);
  for (const method of ['GET', 'DELETE']) {
    const response = await f.request('/lark/mcp', { method, headers: { authorization: `Bearer ${tokens.access_token}` } });
    assert.equal(response.status, 405); assert.equal(response.headers.get('allow'), 'POST');
  }
  const queryOnly = await f.rpc(undefined, `/lark/mcp?access_token=${encodeURIComponent(tokens.access_token)}`);
  assert.equal(queryOnly.status, 401);
  const queryAndHeader = await f.rpc(tokens.access_token, '/lark/mcp?access_token=ignored');
  assert.equal(queryAndHeader.status, 400);
  assert.equal(f.lark.reads.length, 0);
});

test('超大请求体返回413，令牌撤销后旧客户端再次访问立即401', async t => {
  const f = await fixture(t); const auth = await f.authorize(); const client = await f.connect(auth.tokens);
  const oversized = await f.rpc(auth.tokens.access_token, '/lark/mcp', { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_document', arguments: { url: 'x'.repeat(70_000) } } }) });
  assert.equal(oversized.status, 413); assert.deepEqual(await oversized.json(), { error: 'request_too_large' });
  const before = await client.listTools(); assert.equal(before.tools.length, 1);
  const revoked = await f.request('/revoke', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: auth.client.client_id, token: auth.tokens.access_token, token_type_hint: 'access_token' }) });
  assert.equal(revoked.status, 200);
  const denied = await f.rpc(auth.tokens.access_token);
  assert.equal(denied.status, 401);
  await assert.rejects(client.listTools(), error => error instanceof Error && 'code' in error && error.code === 401);
  assert.equal(f.lark.reads.length, 0);
});

test('受信浏览器Origin无Bearer可读取AS和资源元数据，CORS返回确切Origin并Vary', async t => {
  const f = await fixture(t);
  for (const origin of [PUBLIC_ORIGIN, 'https://client.example']) {
    for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource/lark/mcp']) {
      const response = await f.request(path, { headers: { Origin: origin } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('access-control-allow-origin'), origin);
      assert.match(response.headers.get('vary') ?? '', /(?:^|,\s*)Origin(?:,|$)/i);
      await response.json();
    }
  }
  const untrusted = await f.request('/.well-known/oauth-authorization-server', { headers: { Origin: 'https://attacker.example' } });
  assert.equal(untrusted.status, 403); assert.equal(untrusted.headers.get('access-control-allow-origin'), null);
});

test('受信浏览器MCP预检无需Bearer返回204并允许认证/MCP头，恶意Origin仍拒绝', async t => {
  const f = await fixture(t);
  const preflight = await f.request('/lark/mcp', { method: 'OPTIONS', headers: {
    Origin: 'https://client.example', 'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id',
  } });
  assert.equal(preflight.status, 204); assert.equal(preflight.headers.get('www-authenticate'), null);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://client.example');
  assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /POST/);
  const allowed = (preflight.headers.get('access-control-allow-headers') ?? '').toLowerCase().split(',').map(value => value.trim());
  for (const name of ['authorization', 'content-type', 'mcp-protocol-version', 'mcp-session-id']) assert.ok(allowed.includes(name));
  const malicious = await f.request('/lark/mcp', { method: 'OPTIONS', headers: { Origin: 'https://attacker.example', 'Access-Control-Request-Method': 'POST' } });
  assert.equal(malicious.status, 403); assert.equal(malicious.headers.get('access-control-allow-origin'), null);
  assert.equal(f.lark.reads.length, 0);
});

test('OAuth授权页允许跨站或opaque Origin导航，但不开放跨站读取或同意提交', async t => {
  const f = await fixture(t);
  const registered = await f.request('/register', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Navigation client', redirect_uris: ['https://client.example/callback'], token_endpoint_auth_method: 'none' }) });
  assert.equal(registered.status, 201);
  const client = await registered.json() as OAuthClientInformationFull;
  const query = new URLSearchParams({ client_id: client.client_id, redirect_uri: client.redirect_uris[0]!, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', scope: 'docs:read', resource: RESOURCE });
  for (const origin of ['null', 'https://unlisted-client.example']) {
    const page = await f.request(`/authorize?${query}`, { headers: { Origin: origin } });
    assert.equal(page.status, 200); assert.equal(page.headers.get('access-control-allow-origin'), null);
    const html = await page.text(); const cookie = page.headers.get('set-cookie')!.split(';')[0]!;
    const id = html.match(/name="request_id" value="([^"]+)"/)![1]!;
    const csrf = html.match(/name="csrf_token" value="([^"]+)"/)![1]!;
    const body = new URLSearchParams({ request_id: id, csrf_token: csrf, decision: 'approve' });
    const unsafe = await f.request('/consent', { method: 'POST', headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    assert.equal(unsafe.status, 403); assert.equal(unsafe.headers.get('location'), null);
    const safe = await f.request('/consent', { method: 'POST', headers: { Origin: PUBLIC_ORIGIN, Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    assert.equal(safe.status, 200);
  }
});

test('上游OAuth跨站GET回调允许opaque Origin，仍校验cookie/state且数据接口不放开', async t => {
  const f = await fixture(t);
  const { tokens } = await f.authorize('alice', 'Cross-site callback client', 'null');
  const client = await f.connect(tokens);
  assert.equal((await client.listTools()).tools.length, 1);
  const forged = await f.request('/lark/callback?state=wrong&code=wrong', { headers: { Origin: 'null' } });
  assert.equal(forged.status, 400); assert.equal(forged.headers.get('location'), null);
  const data = await f.rpc(tokens.access_token, '/lark/mcp', { headers: { Host: 'mcp.yoroll.io', Origin: 'null', Authorization: `Bearer ${tokens.access_token}`, 'Content-Type': 'application/json' } });
  assert.equal(data.status, 403);
});

test('Sheet 写工具只对新写授权开放，并绑定调用者，超时不会重发', async t => {
  const f = await fixture(t);
  const args = { url: 'https://team.larksuite.com/sheets/Book', spreadsheetToken: 'Book', sheetId: 'A', range: 'B2', values: [['完成']], expectedRevision: 7 };
  const request = { name: 'update_sheet_range', arguments: args };
  const reader = await f.connect((await f.authorize('bob', 'Reader')).tokens);
  assert.equal((await reader.callTool(request)).isError, true);
  assert.equal(f.lark.operations.length, 0);
  const writer = await f.connect((await f.authorize('alice', 'Writer', undefined, 'docs:read docs:write')).tokens);
  assert.equal((await writer.callTool(request)).isError, undefined);
  assert.deepEqual(f.lark.operations, [{ token: 'lark-access:alice', operation: 'sheet', input: args }]);
  f.lark.writeError = 'timeout';
  assert.deepEqual((await writer.callTool(request)).content, [{ type: 'text', text: JSON.stringify({ error: 'timeout', writeMayHaveApplied: true }) }]);
  assert.equal(f.lark.operations.length, 2);
  assert.equal(f.lark.refreshCalls, 0);
});
