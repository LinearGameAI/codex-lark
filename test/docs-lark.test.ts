import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_DOCS_SCOPES, DocsUpstreamError, LarkDocsClient } from '../src/docs-mcp/lark.ts';
import type { LarkTokens } from '../src/docs-mcp/types.ts';

const now = 1_800_000_000_000;
const token: LarkTokens = { accessToken: 'user-A-access', refreshToken: 'user-A-refresh', expiresAt: now + 60_000, refreshExpiresAt: now + 600_000 };
const verifier = 'v'.repeat(43); const challenge = 'c'.repeat(43);
type Call = { url: string; init: RequestInit };
function json(value: unknown, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } }); }
function fixture(responses: Response[], domain: 'lark' | 'feishu' = 'lark') {
  const calls: Call[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    const response = responses.shift();
    assert.ok(response, '出现未预期的额外请求');
    return response;
  };
  return { calls, client: new LarkDocsClient({ appId: 'cli_test', appSecret: 'app-secret-never-log', domain,
    redirectUri: 'https://mcp.yoroll.io/lark/callback', fetch: fetcher, now: () => now }) };
}
function kind(expected: string, code?: number) {
  return (error: unknown) => error instanceof DocsUpstreamError && error.kind === expected
    && (code === undefined || error.code === code) && !error.message.includes('upstream-secret');
}
function docResponses(documentId = 'Document123', content = '正文') {
  return [json({ code: 0, data: { document: { document_id: documentId, title: '标题' } } }), json({ code: 0, data: { content } })];
}

test('授权链接使用所属平台官方Accounts域名、PKCE S256和最小只读scope', () => {
  for (const domain of ['lark', 'feishu'] as const) {
    const { client } = fixture([], domain);
    const url = new URL(client.authorizationUrl('random-state', challenge));
    assert.equal(url.origin, domain === 'lark' ? 'https://accounts.larksuite.com' : 'https://accounts.feishu.cn');
    assert.equal(url.pathname, '/open-apis/authen/v1/authorize');
    assert.equal(url.searchParams.get('client_id'), 'cli_test');
    assert.equal(url.searchParams.get('redirect_uri'), 'https://mcp.yoroll.io/lark/callback');
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('scope'), DEFAULT_DOCS_SCOPES.join(' '));
    assert.equal(url.searchParams.get('state'), 'random-state');
    assert.equal(url.searchParams.get('code_challenge'), challenge);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.toString().includes('app-secret'), false);
  }
  assert.throws(() => new LarkDocsClient({ appId: 'app', appSecret: 'secret', domain: 'lark', redirectUri: 'https://mcp.yoroll.io/lark/callback', scopes: ['docx:document'] }), kind('invalid_request'));
});

test('OAuth v2交换准确提交client和PKCE信息，兼容顶层及data envelope token响应', async () => {
  for (const envelope of [false, true]) {
    const fields = { access_token: 'access-new', expires_in: 120, refresh_token: 'refresh-new', refresh_token_expires_in: 3600 };
    const { client, calls } = fixture([json(envelope ? { code: '0', data: fields } : { code: 0, ...fields })]);
    assert.deepEqual(await client.exchangeCode('authorization-code', verifier), {
      accessToken: 'access-new', expiresAt: now + 120_000, refreshToken: 'refresh-new', refreshExpiresAt: now + 3_600_000,
    });
    assert.equal(calls[0]!.url, 'https://open.larksuite.com/open-apis/authen/v2/oauth/token');
    assert.equal(calls[0]!.init.method, 'POST'); assert.equal(calls[0]!.init.redirect, 'error');
    assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { client_id: 'cli_test', client_secret: 'app-secret-never-log', grant_type: 'authorization_code', code: 'authorization-code', redirect_uri: 'https://mcp.yoroll.io/lark/callback', code_verifier: verifier });
    assert.equal(new Headers(calls[0]!.init.headers).has('authorization'), false);
  }
});

test('refresh单次消费并采用轮换后的refresh token，不复用缺失或已过期的旧token', async () => {
  const { client, calls } = fixture([
    json({ code: 0, access_token: 'A2', expires_in: 300, refresh_token: 'R2', refresh_token_expires_in: 600 }),
    json({ code: 0, data: { access_token: 'A3', expires_in: 300 } }),
  ]);
  const second = await client.refreshTokens(token);
  assert.equal(second.refreshToken, 'R2');
  const third = await client.refreshTokens(second);
  assert.equal(third.accessToken, 'A3'); assert.equal(third.refreshToken, undefined);
  assert.equal(JSON.parse(String(calls[0]!.init.body)).refresh_token, 'user-A-refresh');
  assert.equal(JSON.parse(String(calls[1]!.init.body)).refresh_token, 'R2');
  assert.equal(token.refreshToken, 'user-A-refresh');
  await assert.rejects(client.refreshTokens(third), kind('unauthorized'));
  await assert.rejects(client.refreshTokens({ ...token, refreshExpiresAt: now }), kind('unauthorized'));
  assert.equal(calls.length, 2);
});

test('userinfo每次使用调用者用户token，无租户或应用token回退', async () => {
  const { client, calls } = fixture([
    json({ code: 0, data: { open_id: 'ou_A', tenant_key: 'tenant_A', name: '用户A' } }),
    json({ code: 0, data: { open_id: 'ou_B', tenant_key: 'tenant_B' } }),
  ], 'feishu');
  assert.deepEqual(await client.identity(token), { openId: 'ou_A', tenantKey: 'tenant_A', name: '用户A' });
  assert.deepEqual(await client.identity({ ...token, accessToken: 'user-B-access' }), { openId: 'ou_B', tenantKey: 'tenant_B' });
  assert.ok(calls.every(call => call.url === 'https://open.feishu.cn/open-apis/authen/v1/user_info'));
  assert.deepEqual(calls.map(call => new Headers(call.init.headers).get('authorization')), ['Bearer user-A-access', 'Bearer user-B-access']);
  assert.ok(calls.every(call => call.init.redirect === 'error' && call.init.method === 'GET' && call.init.body === undefined));
});

test('docx只向固定OpenAPI源发送GET，忽略用户URL中的查询和fragment', async () => {
  const { client, calls } = fixture(docResponses());
  assert.deepEqual(await client.readDocument(token, { url: 'https://acme.larksuite.com/docx/Document123?from=share#secret' }), { documentId: 'Document123', type: 'docx', title: '标题', content: '正文', truncated: false });
  assert.deepEqual(calls.map(call => call.url), ['https://open.larksuite.com/open-apis/docx/v1/documents/Document123', 'https://open.larksuite.com/open-apis/docx/v1/documents/Document123/raw_content']);
  assert.ok(calls.every(call => new Headers(call.init.headers).get('authorization') === 'Bearer user-A-access'));
});

test('Wiki先按用户身份解析obj_token，仅docx可进入文档读取', async () => {
  const { client, calls } = fixture([json({ code: 0, data: { node: { obj_type: 'docx', obj_token: 'Document123' } } }), ...docResponses()], 'feishu');
  assert.equal((await client.readDocument(token, { url: 'https://acme.feishu.cn/wiki/WikiToken/' })).content, '正文');
  assert.equal(calls[0]!.url, 'https://open.feishu.cn/open-apis/wiki/v2/spaces/get_node?token=WikiToken');
  assert.ok(calls.every(call => call.url.startsWith('https://open.feishu.cn/open-apis/')));
  for (const type of ['sheet', 'bitable', 'file', 'doc']) {
    const nonDoc = fixture([json({ code: 0, data: { node: { obj_type: type, obj_token: 'Document123' } } })]);
    await assert.rejects(nonDoc.client.readDocument(token, { url: 'https://acme.larksuite.com/wiki/Wiki123' }), kind('unsupported_document'));
    assert.equal(nonDoc.calls.length, 1);
  }
  const invalidToken = fixture([json({ code: 0, data: { node: { obj_type: 'docx', obj_token: '../../auth' } } })]);
  await assert.rejects(invalidToken.client.readDocument(token, { url: 'https://acme.larksuite.com/wiki/Wiki123' }), kind('upstream'));
  assert.equal(invalidToken.calls.length, 1);
});

test('官方租户区域多label链接可读取，但仍仅请求固定global OpenAPI', async () => {
  const wiki = fixture([json({ code: 0, data: { node: { obj_type: 'docx', obj_token: 'Document123' } } }), ...docResponses()]);
  const result = await wiki.client.readDocument(token, { url: 'https://example.jp.larksuite.com/wiki/wiki-token' });
  assert.equal(result.documentId, 'Document123'); assert.equal(result.content, '正文');
  assert.equal(wiki.calls[0]!.url, 'https://open.larksuite.com/open-apis/wiki/v2/spaces/get_node?token=wiki-token');
  assert.ok(wiki.calls.every(call => new URL(call.url).origin === 'https://open.larksuite.com'));
  const docx = fixture(docResponses(), 'feishu');
  assert.equal((await docx.client.readDocument(token, { url: 'https://example.cn.feishu.cn/docx/Document123' })).content, '正文');
  assert.ok(docx.calls.every(call => new URL(call.url).origin === 'https://open.feishu.cn'));
});

test('拒绝伪域名、跨平台、credentials/ports、任意路径和编码穿越，不发出任何请求', async () => {
  const { client, calls } = fixture([]);
  for (const url of [
    'http://acme.larksuite.com/docx/Doc123', 'https://acme.feishu.cn/docx/Doc123',
    'https://larksuite.com/docx/Doc123', 'https://acme.larksuite.com.attacker.test/docx/Doc123',
    'https://evil-larksuite.com/docx/Doc123', 'https://open.larksuite.com/docx/Doc123',
    'https://user:password@acme.larksuite.com/docx/Doc123', 'https://acme.larksuite.com:443/docx/Doc123',
    'https://acme.larksuite.com/open-apis/docx/v1/documents/Doc123', 'https://acme.larksuite.com/docx/A/../Doc123',
    'https://acme.larksuite.com/docx/%2fDoc123', 'https://acme.larksuite.com/docx/Doc123/other',
    'https://acme.larksuite.com/docx\\Doc123', 'https://acme.larksuite.com./docx/Doc123',
    'https://example.jp.larksuite.com.attacker.test/wiki/wiki-token',
    'https://example.jp-larksuite.com/wiki/wiki-token', 'https://example..jp.larksuite.com/wiki/wiki-token',
    'https://-example.jp.larksuite.com/wiki/wiki-token', 'https://example.jp-.larksuite.com/wiki/wiki-token',
    'https://open.jp.larksuite.com/wiki/wiki-token', 'https://accounts.jp.larksuite.com/wiki/wiki-token',
    'https://www.jp.larksuite.com/wiki/wiki-token',
  ]) await assert.rejects(client.readDocument(token, { url }), kind('invalid_request'));
  for (const type of ['sheet', 'base', 'file', 'doc']) await assert.rejects(client.readDocument(token, { url: `https://acme.larksuite.com/${type}/Token123` }), kind('unsupported_document'));
  assert.equal(calls.length, 0);
});

test('403/404以及HTTP200业务拒绝给出安全明确错误，绝不回退到应用身份', async () => {
  for (const [status, body, expected, code] of [
    [403, { code: 1770032, msg: 'upstream-secret' }, 'forbidden', 1770032],
    [404, { code: 1770002 }, 'not_found', 1770002],
    [200, { code: 1770032 }, 'forbidden', 1770032],
    [200, { code: '131006' }, 'forbidden', 131006],
    [200, { code: 1770002 }, 'not_found', 1770002],
    [200, { code: 99991668 }, 'unauthorized', 99991668],
    [200, { code: 0, data: { code: 99991677 } }, 'unauthorized', 99991677],
  ] as const) {
    const { client, calls } = fixture([json(body, status)]);
    await assert.rejects(client.readDocument(token, { url: 'https://acme.larksuite.com/docx/Document123' }), kind(expected, code));
    assert.equal(calls.length, 1);
    assert.equal(new Headers(calls[0]!.init.headers).get('authorization'), 'Bearer user-A-access');
  }
  const html = fixture([new Response('upstream-secret', { status: 403 })]);
  await assert.rejects(html.client.identity(token), kind('forbidden', 403));
});

test('OAuth HTTP200错误不能误当成功；刷新拒绝只消费一次且不重试', async () => {
  for (const body of [{ code: 20037, msg: 'upstream-secret' }, { code: 0, data: { code: 20073 } }]) {
    const { client, calls } = fixture([json(body)]);
    await assert.rejects(client.refreshTokens(token), kind('unauthorized'));
    assert.equal(calls.length, 1);
  }
  const malformed = fixture([json({ code: 0, access_token: 'secret', expires_in: '7200' })]);
  await assert.rejects(malformed.client.exchangeCode('auth-code', verifier), kind('upstream'));
});

test('响应stream及Content-Length均限2MiB；超大体不会被完整读取', async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(2 * 1024 * 1024)); controller.enqueue(new Uint8Array(1)); },
    cancel() { cancelled = true; },
  });
  const streaming = fixture([new Response(body)]);
  await assert.rejects(streaming.client.identity(token), kind('response_too_large'));
  assert.equal(cancelled, true);
  const declared = fixture([new Response('{}', { headers: { 'content-length': String(2 * 1024 * 1024 + 1) } })]);
  await assert.rejects(declared.client.identity(token), kind('response_too_large'));
});

test('15秒整请求超时会中止fetch，原始错误及token不出现在安全异常中', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal: AbortSignal | undefined;
  const fetcher: typeof fetch = async (_url, init) => new Promise((_resolve, reject) => {
    signal = init!.signal!;
    signal.addEventListener('abort', () => reject(new Error('upstream-secret access-token')));
  });
  const client = new LarkDocsClient({ appId: 'app', appSecret: 'secret', domain: 'lark', redirectUri: 'https://mcp.yoroll.io/lark/callback', fetch: fetcher });
  const checked = assert.rejects(client.identity(token), kind('timeout'));
  t.mock.timers.tick(15_000);
  await checked; assert.equal(signal?.aborted, true);
});

test('收到响应头后正文流不结束也受15秒deadline约束并取消读取', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const { client } = fixture([new Response(body)]);
  const checked = assert.rejects(client.identity(token), kind('timeout'));
  await Promise.resolve();
  t.mock.timers.tick(15_000);
  await checked; assert.equal(cancelled, true);
});

test('正文默认60000、最多100000字符并保持Unicode安全，截断附固定标记', async () => {
  const small = fixture(docResponses('Document123', '甲😀乙😀丙'));
  const result = await small.client.readDocument(token, { url: 'https://acme.larksuite.com/docx/Document123', maxChars: 2 });
  assert.equal(result.content, '甲😀\n\n[内容已截断]'); assert.equal(result.truncated, true);
  const defaults = fixture(docResponses('Document123', '😀'.repeat(60_001)));
  const long = await defaults.client.readDocument(token, { url: 'https://acme.larksuite.com/docx/Document123' });
  assert.equal(long.content, '😀'.repeat(60_000) + '\n\n[内容已截断]');
  const boundary = fixture(docResponses('Document123', '文'.repeat(100_000)));
  const full = await boundary.client.readDocument(token, { url: 'https://acme.larksuite.com/docx/Document123', maxChars: 100_000 });
  assert.equal(full.truncated, false); assert.equal(full.content.length, 100_000);
  for (const maxChars of [0, -1, 0.5, 100_001, NaN]) {
    const invalid = fixture([]);
    await assert.rejects(invalid.client.readDocument(token, { url: 'https://acme.larksuite.com/docx/Document123', maxChars }), kind('invalid_request'));
    assert.equal(invalid.calls.length, 0);
  }
});
