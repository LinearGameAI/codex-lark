import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_DOCS_SCOPES, WRITE_DOCS_SCOPES, DocsUpstreamError, LarkDocsClient } from '../src/docs-mcp/lark.ts';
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
  return [json({ code: 0, data: { document: { document_id: documentId, title: '标题' } } }), json({ code: 0, data: { content } }), json({ items: [], has_more: false })];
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

test('仅显式docs:write申请精确用户写scope，默认和只读授权永不扩大', () => {
  const { client } = fixture([]);
  assert.equal(new URL(client.authorizationUrl('state', challenge, ['docs:read'])).searchParams.get('scope'), DEFAULT_DOCS_SCOPES.join(' '));
  assert.equal(new URL(client.authorizationUrl('state', challenge, ['docs:read', 'docs:write'])).searchParams.get('scope'), [...DEFAULT_DOCS_SCOPES, ...WRITE_DOCS_SCOPES].join(' '));
  assert.throws(() => client.authorizationUrl('state', challenge, ['drive:drive']), kind('invalid_request'));
});

test('token响应scope记录用于授权校验；不擅自给未返回scope的token添加权限', async () => {
  const explicit = fixture([json({ code: 0, access_token: 'access', expires_in: 3600,
    scope: 'docx:document:readonly docx:document:write_only docx:document:create' })]);
  assert.deepEqual((await explicit.client.exchangeCode('code', verifier)).scopes, ['docx:document:readonly', 'docx:document:write_only', 'docx:document:create']);
  const missing = fixture([json({ code: 0, access_token: 'access', expires_in: 3600 })]);
  assert.equal((await missing.client.exchangeCode('code', verifier)).scopes, undefined);
  const invalid = fixture([json({ code: 0, access_token: 'access', expires_in: 3600, scope: ['docx:document:create'] })]);
  await assert.rejects(invalid.client.exchangeCode('code', verifier), kind('upstream'));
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
  assert.deepEqual(calls.map(call => call.url), ['https://open.larksuite.com/open-apis/docx/v1/documents/Document123', 'https://open.larksuite.com/open-apis/docx/v1/documents/Document123/raw_content', 'https://open.larksuite.com/open-apis/docx/v1/documents/Document123/blocks?page_size=100']);
  assert.ok(calls.every(call => new Headers(call.init.headers).get('authorization') === 'Bearer user-A-access'));
});

test('Wiki先按用户身份解析obj_token，拒绝不支持的对象类型', async () => {
  const { client, calls } = fixture([json({ code: 0, data: { node: { obj_type: 'docx', obj_token: 'Document123' } } }), ...docResponses()], 'feishu');
  assert.equal((await client.readDocument(token, { url: 'https://acme.feishu.cn/wiki/WikiToken/' })).content, '正文');
  assert.equal(calls[0]!.url, 'https://open.feishu.cn/open-apis/wiki/v2/spaces/get_node?token=WikiToken');
  assert.ok(calls.every(call => call.url.startsWith('https://open.feishu.cn/open-apis/')));
  for (const type of ['bitable', 'file', 'doc']) {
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
  for (const type of ['base', 'file', 'doc']) await assert.rejects(client.readDocument(token, { url: `https://acme.larksuite.com/${type}/Token123` }), kind('unsupported_document'));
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

const metadata = (revisionId = 5) => json({ code: 0, data: { document: { document_id: 'Document123', title: '测试文档', revision_id: revisionId } } });
const textBlock = (blockId = 'Block123', type = 2, key = 'text', content = '原文') => ({ block_id: blockId, block_type: type, [key]: { elements: [{ text_run: { content } }] } });

test('创建只建空文档，准确读取官方document/revision_id响应并只发送当前用户token', async () => {
  const { client, calls } = fixture([json({ code: 0, data: { document: { document_id: 'Created123', title: '新文档', revision_id: 1 } } })]);
  assert.deepEqual(await client.createDocument(token, { title: '新文档', folderToken: 'Folder123' }), { documentId: 'Created123', title: '新文档', revisionId: 1 });
  assert.equal(calls.length, 1); assert.equal(calls[0]!.url, 'https://open.larksuite.com/open-apis/docx/v1/documents');
  assert.equal(calls[0]!.init.method, 'POST'); assert.equal(calls[0]!.init.redirect, 'error');
  assert.equal(new Headers(calls[0]!.init.headers).get('authorization'), 'Bearer user-A-access');
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { title: '新文档', folder_token: 'Folder123' });
});

test('块读取固定revision分页，不泄露多余SDK字段，标记不完整纯文本', async () => {
  const rich = { block_id: 'RichBlock', block_type: 2, text: { elements: [
    { text_run: { content: '原文' } }, { mention_user: { user_id: 'sensitive-user' } },
  ] } };
  const { client, calls } = fixture([
    metadata(5), json({ code: 0, data: { items: [textBlock(), rich, { block_id: 'Image123', block_type: 27, image: { token: 'sensitive-media-token' } }], has_more: true, page_token: 'next/opaque+token=' } }),
    json({ code: 0, data: { items: [textBlock('Heading123', 3, 'heading1', '标题')], has_more: false } }),
  ]);
  const first = await client.getDocumentBlocks(token, { document: 'https://acme.larksuite.com/docx/Document123' });
  assert.deepEqual(first, { documentId: 'Document123', revisionId: 5, items: [
    { blockId: 'Block123', blockType: 2, text: '原文', textComplete: true },
    { blockId: 'RichBlock', blockType: 2, text: '原文[非纯文本元素]', textComplete: false },
    { blockId: 'Image123', blockType: 27 },
  ], hasMore: true, pageToken: 'next/opaque+token=' });
  const second = await client.getDocumentBlocks(token, { document: 'Document123', pageToken: first.pageToken, revisionId: first.revisionId });
  assert.equal(second.revisionId, 5); assert.equal(second.items[0]!.text, '标题'); assert.equal(second.hasMore, false);
  const secondUrl = new URL(calls[2]!.url);
  assert.equal(secondUrl.searchParams.get('document_revision_id'), '5'); assert.equal(secondUrl.searchParams.get('page_token'), 'next/opaque+token=');
  assert.doesNotMatch(JSON.stringify(first), /sensitive-user|sensitive-media-token/);
});

test('追加Wiki先解析docx，保留空行和Unicode，单POST追加所有paragraph且不重试', async () => {
  const { client, calls } = fixture([
    json({ code: 0, data: { node: { obj_type: 'docx', obj_token: 'Document123' } } }),
    metadata(8),
    json({ code: 0, data: { children: [textBlock('A'), textBlock('B'), textBlock('C')], document_revision_id: 9, client_token: 'opaque-operation' } }),
  ], 'feishu');
  assert.deepEqual(await client.appendDocument(token, { document: 'https://acme.feishu.cn/wiki/Wiki123', text: '第一行😀\r\n\r\n最后一行', expectedRevision: 8 }), { documentId: 'Document123', revisionId: 9, blockIds: ['A', 'B', 'C'] });
  assert.equal(calls.length, 3); assert.equal(calls[0]!.init.method, 'GET'); assert.equal(calls[2]!.init.method, 'POST');
  assert.equal(calls[2]!.url, 'https://open.feishu.cn/open-apis/docx/v1/documents/Document123/blocks/Document123/children?document_revision_id=8');
  assert.deepEqual(JSON.parse(String(calls[2]!.init.body)), { children: ['第一行😀', '', '最后一行'].map(content => ({ block_type: 2, text: { elements: [{ text_run: { content } }] } })), index: -1 });
  assert.ok(calls.every(call => new Headers(call.init.headers).get('authorization') === 'Bearer user-A-access'));
});

test('文本块更新使用明确版本和目标块，仅读取当前调用者的固定源资源后单次PATCH', async () => {
  const { client, calls } = fixture([
    metadata(5), json({ code: 0, data: { block: textBlock('Heading123', 3, 'heading1', '旧标题') } }),
    json({ code: 0, data: { block: textBlock('Heading123', 3, 'heading1', '新标题'), document_revision_id: 6 } }),
  ]);
  assert.deepEqual(await client.updateDocumentBlock({ ...token, accessToken: 'user-B-access' }, { document: 'Document123', blockId: 'Heading123', text: '新标题', expectedRevision: 5 }), { documentId: 'Document123', revisionId: 6, blockId: 'Heading123' });
  assert.deepEqual(calls.map(call => call.init.method), ['GET', 'GET', 'PATCH']);
  assert.ok(calls.every(call => new Headers(call.init.headers).get('authorization') === 'Bearer user-B-access'));
  assert.equal(calls[2]!.url, 'https://open.larksuite.com/open-apis/docx/v1/documents/Document123/blocks/Heading123?document_revision_id=5');
  assert.deepEqual(JSON.parse(String(calls[2]!.init.body)), { update_text_elements: { elements: [{ text_run: { content: '新标题' } }] } });
});

test('版本预检查不匹配、容器块及含mention的块不会触发PATCH', async () => {
  const conflict = fixture([metadata(6)]);
  await assert.rejects(conflict.client.updateDocumentBlock(token, { document: 'Document123', blockId: 'Block123', text: '替换', expectedRevision: 5 }), kind('revision_conflict'));
  assert.equal(conflict.calls.length, 1);
  const appendConflict = fixture([metadata(6)]);
  await assert.rejects(appendConflict.client.appendDocument(token, { document: 'Document123', text: '追加', expectedRevision: 5 }), kind('revision_conflict'));
  assert.equal(appendConflict.calls.length, 1); assert.equal(appendConflict.calls[0]!.init.method, 'GET');
  for (const block of [
    { block_id: 'Block123', block_type: 1, page: { elements: [] } },
    { block_id: 'Block123', block_type: 27, image: { token: 'media' } },
    { block_id: 'Block123', block_type: 31, table: {} },
    { block_id: 'Block123', block_type: 2, text: { elements: [{ mention_user: { user_id: 'ou_other' } }] } },
  ]) {
    const invalid = fixture([metadata(), json({ code: 0, data: { block } })]);
    await assert.rejects(invalid.client.updateDocumentBlock(token, { document: 'Document123', blockId: 'Block123', text: '替换', expectedRevision: 5 }), kind('unsupported_block'));
    assert.ok(invalid.calls.every(call => call.init.method === 'GET'));
  }
});

test('写入参数先整体校验，拒绝任意HTTP、越界文本、路径块ID和无版本编辑，零网络副作用', async () => {
  const { client, calls } = fixture([]);
  for (const text of ['', '😀'.repeat(2001), Array.from({ length: 51 }, () => 'x').join('\n'), Array.from({ length: 11 }, () => 'x'.repeat(2000)).join('\n'), '文\u0000本']) {
    await assert.rejects(client.appendDocument(token, { document: 'Document123', text }), kind('invalid_request'));
  }
  for (const document of ['../../auth', 'http://169.254.169.254/latest/meta-data/', 'https://evil.example/docx/Document123']) {
    await assert.rejects(client.appendDocument(token, { document, text: 'x' }), kind('invalid_request'));
    await assert.rejects(client.getDocumentBlocks(token, { document }), kind('invalid_request'));
  }
  for (const expectedRevision of [-1, NaN, 1.5, undefined]) {
    await assert.rejects(client.updateDocumentBlock(token, { document: 'Document123', blockId: 'Block123', text: 'x', expectedRevision: expectedRevision as number }), kind('invalid_request'));
  }
  await assert.rejects(client.updateDocumentBlock(token, { document: 'Document123', blockId: '../../auth', text: 'x', expectedRevision: 1 }), kind('invalid_request'));
  await assert.rejects(client.updateDocumentBlock(token, { document: 'Document123', blockId: 'Document123', text: 'x', expectedRevision: 1 }), kind('unsupported_block'));
  for (const input of [{ title: '' }, { title: 'x\nY' }, { title: '😀'.repeat(801) }, { title: 'X', folderToken: '../folder' }]) {
    await assert.rejects(client.createDocument(token, input), kind('invalid_request'));
  }
  assert.equal(calls.length, 0);
});

test('写入403/401、版本冲突及传输失败均只提交一次，不回退应用Token不重发正文', async () => {
  for (const [status, body, expected] of [[403, { code: 1770032, msg: 'upstream-secret' }, 'forbidden'], [401, { code: 99991668 }, 'unauthorized'], [409, { code: 1 }, 'revision_conflict'], [500, { code: 1771001 }, 'upstream']] as const) {
    const { client, calls } = fixture([json(body, status)]);
    await assert.rejects(client.appendDocument(token, { document: 'Document123', text: '不可重复发送的正文' }), kind(expected));
    assert.equal(calls.length, 1); assert.equal(calls[0]!.init.method, 'POST');
    assert.equal(new Headers(calls[0]!.init.headers).get('authorization'), 'Bearer user-A-access');
  }
  let count = 0;
  const client = new LarkDocsClient({ appId: 'app', appSecret: 'secret', domain: 'lark', redirectUri: 'https://docs.example/lark/callback', fetch: async () => { count++; throw new Error('upstream-secret user-A-access'); } });
  await assert.rejects(client.createDocument(token, { title: '不可重复创建' }), kind('upstream'));
  assert.equal(count, 1);
});

test('写入超时、响应异常与成功后畸形schema均标记结果可能已提交且不自动重试', async t => {
  for (const response of [
    json({ code: 0, data: 'unexpected' }),
    json({ code: 0, data: { document: { document_id: 'Created123', title: '新文档' } } }),
    json({ code: 1771001 }, 500),
  ]) {
    const { client, calls } = fixture([response]);
    await assert.rejects(client.createDocument(token, { title: '新文档' }), error => error instanceof DocsUpstreamError && error.writeMayHaveApplied);
    assert.equal(calls.length, 1);
  }
  for (const [status, body] of [[403, { code: 1770032 }], [401, { code: 99991668 }]] as const) {
    const { client } = fixture([json(body, status)]);
    await assert.rejects(client.createDocument(token, { title: '新文档' }), error => error instanceof DocsUpstreamError && !error.writeMayHaveApplied);
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let requests = 0;
  const client = new LarkDocsClient({ appId: 'app', appSecret: 'secret', domain: 'lark', redirectUri: 'https://docs.example/lark/callback', fetch: async (_url, init) => {
    requests++;
    return new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('secret'))));
  } });
  const checked = assert.rejects(client.createDocument(token, { title: '新文档' }), error => error instanceof DocsUpstreamError && error.kind === 'timeout' && error.writeMayHaveApplied);
  t.mock.timers.tick(15_000); await checked; assert.equal(requests, 1);
});

test('同文档跨用户修改在本进程串行，前一提交后后一旧版本请求在预检失败', async () => {
  const calls: Array<{ method: string; token: string | null }> = [];
  let revisionId = 5; let release!: () => void; let entered!: () => void;
  const gated = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fetcher: typeof fetch = async (input, init) => {
    const method = String(init!.method);
    calls.push({ method, token: new Headers(init!.headers).get('authorization') });
    if (method === 'PATCH') {
      entered(); await gate; revisionId++;
      return json({ code: 0, data: { block: textBlock(), document_revision_id: revisionId } });
    }
    if (String(input).includes('/blocks/')) return json({ code: 0, data: { block: textBlock() } });
    return metadata(revisionId);
  };
  const client = new LarkDocsClient({ appId: 'app', appSecret: 'secret', domain: 'lark', redirectUri: 'https://docs.example/lark/callback', fetch: fetcher });
  const first = client.updateDocumentBlock(token, { document: 'Document123', blockId: 'Block123', text: 'A', expectedRevision: 5 });
  await gated;
  const second = client.updateDocumentBlock({ ...token, accessToken: 'user-B-access' }, { document: 'Document123', blockId: 'Block123', text: 'B', expectedRevision: 5 });
  const checked = assert.rejects(second, kind('revision_conflict'));
  await Promise.resolve(); await Promise.resolve();
  assert.equal(calls.length, 3, '后一请求不可抢在前一修改完成前做版本预检');
  release(); await first; await checked;
  assert.deepEqual(calls.map(call => call.method), ['GET', 'GET', 'PATCH', 'GET']);
  assert.equal(calls[3]!.token, 'Bearer user-B-access');
});

const book = () => json({ data: { spreadsheet: { token: 'Book', title: '清单' } } });
const tab = (sheet_id: string, rows = 2) => ({ sheet_id, title: sheet_id, grid_properties: { row_count: rows, column_count: 27 } });
const values = (...rows: unknown[]) => json({ data: { valueRange: { values: rows } } });

test('电子表格使用本人只读权限，按行分批读取多个工作表，保留空列和显示值', async () => {
  const { client, calls } = fixture([book(), json({ sheets: [tab('A', 371), tab('B')] }),
    values(['名称', null, '数量'], ['甲', false, 0]), values(['末行']), values([[{ text: '链接', link: 'https://example.org' }]])]);
  const result = await client.readDocument(token, { url: 'https://team.larksuite.com/sheets/Book?from=share' });
  assert.deepEqual(result, { type: 'sheet', title: '清单', documentId: 'Book', truncated: false,
    content: '【A】(sheet=A)\n1\t名称\t\t数量\n2\t甲\tfalse\t0\n371\t末行\n\n【B】(sheet=B)\n1\t链接 (https://example.org)' });
  assert.ok(calls[2]!.url.includes('/values/A!A1:AA370?'));
  assert.ok(calls[3]!.url.includes('/values/A!A371:AA371?'));
  assert.ok(calls.every(c => c.url.startsWith('https://open.larksuite.com/open-apis/sheets/') && c.init.method === 'GET'
    && new Headers(c.init.headers).get('authorization') === 'Bearer user-A-access'));
  assert.ok(new URL(client.authorizationUrl('state', challenge)).searchParams.get('scope')!.split(' ').includes('sheets:spreadsheet:readonly'));
});

test('Wiki 表格只读指定工作表，字符截断不拆分 emoji，停止后续请求', async () => {
  const { client, calls } = fixture([json({ node: { obj_type: 'sheet', obj_token: 'Book' } }), book(),
    json({ sheets: [tab('A'), tab('B', 5000)] }), values(['😀末尾'])], 'feishu');
  const result = await client.readDocument(token, { url: 'https://team.feishu.cn/wiki/W?sheet=B', maxChars: [...'【B】(sheet=B)\n1\t😀'].length });
  assert.equal(result.truncated, true);
  assert.equal(result.content, '【B】(sheet=B)\n1\t😀\n\n[内容已截断]');
  assert.equal(calls.length, 4);
  assert.ok(calls[3]!.url.includes('/Book/values/B!'));
});

test('分页查找内嵌 Sheet，保留正文、失败提示和后续可读表格', async () => {
  const { client, calls } = fixture([json({ document: { title: '标题', revision_id: 7 } }), json({ content: '正文' }),
    json({ items: [{ block_type: 2 }], has_more: true, page_token: 'next&x' }),
    json({ items: ['Denied_A', 'Book_B'].map(token => ({ block_id: "Block", block_type: 30, sheet: { token } })), has_more: false }),
    json({ code: 99991672, msg: 'upstream-secret' }, 403), json({ sheets: [tab('A'), tab('B')] }), values([null, '乙'])]);
  const result = await client.readDocument(token, { url: 'https://team.larksuite.com/docx/Doc' });
  assert.equal(result.content, '正文\n\n[内嵌表格 1]\n[表格读取失败，forbidden]\n\n[内嵌表格 2]\n【B】(sheet=B)\n1\t\t乙\n\n[内容已截断]');
  assert.equal(result.truncated, true);
  assert.match(calls[3]!.url, /document_revision_id=7&page_token=next%26x/);
  assert.match(calls[6]!.url, /Book\/values\/B!/);
});

test('表格链接不能用于文档写入，非法工作表选择器、越权和未知 ID 不回退', async () => {
  const url = 'https://team.larksuite.com/sheets/Book';
  const f = fixture([]);
  for (const query of ['?sheet=..%2Fbad', '?sheet=A&sheet=B']) await assert.rejects(f.client.readDocument(token, { url: url + query }), kind('invalid_request'));
  await assert.rejects(f.client.appendDocument(token, { document: url, text: 'x' }), kind('unsupported_document'));
  assert.equal(f.calls.length, 0);
  const wiki = fixture([json({ node: { obj_type: 'sheet', obj_token: 'Book' } })]);
  await assert.rejects(wiki.client.appendDocument(token, { document: 'https://team.larksuite.com/wiki/W', text: 'x' }), kind('unsupported_document'));
  assert.equal(wiki.calls.length, 1);
  const missing = fixture([book(), json({ sheets: [tab('A')] })]);
  await assert.rejects(missing.client.readDocument(token, { url: url + '?sheet=B' }), kind('not_found'));
  const denied = fixture([json({ code: 99991672 }, 403)]);
  await assert.rejects(denied.client.readDocument(token, { url }), kind('forbidden'));
  assert.equal(denied.calls.length, 1);
});

test('超大空表按请求上限停止并标记截断，禁止无限读取', async () => {
  const { client, calls } = fixture([book(), json({ sheets: [tab('A', 50000)] }), ...Array.from({ length: 38 }, () => values())]);
  const result = await client.readDocument(token, { url: 'https://team.larksuite.com/sheets/Book' });
  assert.equal(result.truncated, true);
  assert.equal(calls.length, 40);
});

const edit = { url: 'https://team.larksuite.com/sheets/Book?sheet=A', spreadsheetToken: 'Book',
  sheetId: 'A', expectedRevision: 7, range: 'B2:C3', values: [['完成', 0], [true, '乙']] };
const beforeEdit = () => json({ data: { spreadsheetToken: 'Book', revision: 7, valueRange: { values: [['旧值']] } } });
const afterEdit = () => json({ data: { spreadsheetToken: 'Book', updatedRange: 'A!B2:C3', updatedCells: 4, revision: 8 } });

test('独立 Sheet 和 Wiki 表格核对版本后只用本人身份发送一次 PUT', async () => {
  for (const wiki of [true, false]) {
    const f = fixture([...(wiki ? [json({ node: { obj_type: 'sheet', obj_token: 'Book' } })] : []), beforeEdit(), afterEdit()]);
    const result = await f.client.updateSheetRange(token, { ...edit, url: wiki ? 'https://team.larksuite.com/wiki/Node' : edit.url });
    assert.deepEqual(result, { sheetId: 'A', range: 'B2:C3', updatedCells: 4, revisionId: 8 });
    const put = f.calls.at(-1)!;
    assert.equal(put.url, 'https://open.larksuite.com/open-apis/sheets/v2/spreadsheets/Book/values');
    assert.equal(put.init.method, 'PUT');
    assert.deepEqual(JSON.parse(String(put.init.body)), { valueRange: { range: 'A!B2:C3', values: edit.values } });
    assert.ok(f.calls.every(c => new Headers(c.init.headers).get('authorization') === 'Bearer user-A-access'));
    assert.equal(f.calls.filter(c => c.init.method !== 'GET').length, 1);
  }
});

test('内嵌表格从读取结果取得定位信息，写前检查原文档块与工作表绑定', async () => {
  const url = 'https://team.larksuite.com/docx/Doc';
  const block = { block_type: 30, block_id: 'Block', sheet: { token: 'Book_A' } };
  const f = fixture([json({ document: { title: '正文' } }), json({ content: '' }), json({ items: [block], has_more: false }),
    json({ sheets: [tab('A')] }), beforeEdit(), json({ block }), beforeEdit(),
    json({ updatedRange: 'A!B2:B2', updatedCells: 1 })]);
  const doc = await f.client.readDocument(token, { url });
  assert.deepEqual(doc.sheets, [{ blockId: 'Block', sheetId: 'A', spreadsheetToken: 'Book', revisionId: 7 }]);
  const input = { ...edit, url, blockId: 'Block', range: 'B2', values: [['已完成']] };
  await f.client.updateSheetRange(token, input);
  assert.ok(f.calls[5]!.url.endsWith('/documents/Doc/blocks/Block'));
  const replaced = fixture([json({ block: { ...block, sheet: { token: 'Other_A' } } })]);
  await assert.rejects(replaced.client.updateSheetRange(token, input), kind('revision_conflict'));
  assert.equal(replaced.calls.length, 1);
  const ambiguous = fixture([json({ block: { ...block, sheet: { token: 'Book_X_A' } } })]);
  await assert.rejects(ambiguous.client.updateSheetRange(token, { ...input, sheetId: 'X_A' }), kind('revision_conflict'));
  assert.equal(ambiguous.calls.length, 1);
});

test('拒绝跨工作表、非法区域、尺寸不符、超限、非标量及过期版本', async () => {
  const f = fixture([]);
  for (const change of [{ range: 'A!B2:C3' }, { range: 'A0:B1' }, { range: 'A1:C2' }, { range: 'A1:Z999' },
    { range: 'C3:B2' }, { sheetId: 'B' }, { spreadsheetToken: 'Other' }, { blockId: 'Block' },
    { values: [['1', '2'], ['3']] }, { values: [[NaN, 1], [2, 3]] }, { values: [[{ type: 'formula' }, 1], [2, 3]] }]) {
    await assert.rejects(f.client.updateSheetRange(token, { ...edit, ...change } as typeof edit), kind('invalid_request'));
  }
  assert.equal(f.calls.length, 0);
  const stale = fixture([beforeEdit()]);
  await assert.rejects(stale.client.updateSheetRange(token, { ...edit, expectedRevision: 6 }), kind('revision_conflict'));
  assert.equal(stale.calls.length, 1);
});

test('表格权限拒绝不重试，写入回执不匹配提示可能已生效', async () => {
  for (const response of [json({ updatedCells: 4, updatedRange: 'A!A1:B2' }), json({}, 500), json({}, 403)]) {
    const f = fixture([beforeEdit(), response]);
    await assert.rejects(f.client.updateSheetRange(token, edit), e => e instanceof DocsUpstreamError &&
      (response.status === 403 ? e.kind === 'forbidden' : e.writeMayHaveApplied));
    assert.equal(f.calls.length, 2);
  }
});
