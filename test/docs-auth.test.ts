import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { DocsStore } from '../src/docs-mcp/store.ts';
import { DocsOAuthProvider } from '../src/docs-mcp/auth.ts';
import type { DocsServiceConfig, DocsLarkClient, LarkTokens } from '../src/docs-mcp/types.ts';

const challenge = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');
class FakeLark implements DocsLarkClient {
  refreshCalls = 0;
  exchangeCalls = 0;
  expireAccess = false;
  forbidden = false;
  authorizationUrl(state: string, codeChallenge: string) { return `https://lark.example/authorize?state=${state}&code_challenge=${codeChallenge}`; }
  async exchangeCode(code: string, verifier: string) {
    this.exchangeCalls++;
    assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
    return { accessToken: `lark-access:${code}`, refreshToken: `lark-refresh:${code}`, expiresAt: Date.now() + (this.expireAccess ? 1000 : 3_600_000), refreshExpiresAt: Date.now() + 86_400_000 };
  }
  async refreshTokens(tokens: LarkTokens) {
    this.refreshCalls++;
    await new Promise(resolve => setTimeout(resolve, 10));
    return { accessToken: `${tokens.accessToken}:new`, refreshToken: `${tokens.refreshToken}:new`, expiresAt: Date.now() + 3_600_000, refreshExpiresAt: Date.now() + 86_400_000 };
  }
  async identity(tokens: LarkTokens) {
    const user = tokens.accessToken.split(':')[1]!;
    return { openId: user, tenantKey: user.startsWith('foreign') ? 'other-team' : 'team', name: user };
  }
  async readDocument(tokens: LarkTokens) {
    if (this.forbidden) throw { kind: 'forbidden' };
    return { documentId: 'doc', type: 'docx' as const, title: 'title', content: tokens.accessToken, truncated: false };
  }
}

async function fixture(t: TestContext, bootstrap = false) {
  const temporary = await mkdtemp(join(tmpdir(), 'docs-auth-'));
  const directory = await realpath(temporary); const key = randomBytes(32);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config: DocsServiceConfig = {
    publicUrl: new URL('https://docs.example/'), resourceUrl: new URL('https://docs.example/lark/mcp'),
    host: '127.0.0.1', port: 0, statePath: join(directory, 'private', 'auth.sqlite'), encryptionKey: key,
    domain: 'lark', allowedTenantKeys: new Set(bootstrap ? [] : ['team']), bootstrapOpenIds: new Set(['admin']),
    allowedRedirectOrigins: new Set(['https://client.example']), allowedMetadataOrigins: new Set(['https://metadata.example', 'https://127.0.0.1']),
  };
  const store = new DocsStore(config.statePath, key); t.after(() => store.close());
  const lark = new FakeLark(); const provider = new DocsOAuthProvider(config, store, lark);
  const app = express();
  app.use(mcpAuthRouter({ provider, issuerUrl: config.publicUrl, resourceServerUrl: config.resourceUrl, scopesSupported: ['docs:read'],
    authorizationOptions: { rateLimit: false }, tokenOptions: { rateLimit: false }, clientRegistrationOptions: { rateLimit: false }, revocationOptions: { rateLimit: false } }));
  app.post('/consent', express.urlencoded({ extended: false }), (req, res) => { void provider.handleConsent(req, res); });
  app.get('/lark/callback', (req, res) => { void provider.handleLarkCallback(req, res); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = (path: string, init?: RequestInit) => fetch(`${base}${path}`, { redirect: 'manual', ...init });
  async function register(name = '<script>alert(1)</script>') {
    const response = await request('/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['https://client.example/callback'], token_endpoint_auth_method: 'none', client_name: name }) });
    assert.equal(response.status, 201);
    return await response.json() as OAuthClientInformationFull;
  }
  async function consent(client: OAuthClientInformationFull, verifier = 'a'.repeat(43)) {
    const url = new URL('/authorize', config.publicUrl);
    for (const [name, value] of Object.entries({ client_id: client.client_id, redirect_uri: client.redirect_uris[0]!, response_type: 'code', code_challenge_method: 'S256', code_challenge: challenge(verifier), scope: 'docs:read', state: 'client-state', resource: config.resourceUrl.href })) url.searchParams.set(name, value);
    const response = await request(`${url.pathname}${url.search}`);
    assert.equal(response.status, 200);
    const html = await response.text();
    const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
    assert.match(response.headers.get('set-cookie')!, /HttpOnly/);
    assert.match(response.headers.get('set-cookie')!, /Secure/);
    assert.match(response.headers.get('set-cookie')!, /SameSite=Lax/);
    assert.equal(response.headers.get('referrer-policy'), 'same-origin');
    const id = html.match(/name="request_id" value="([^"]+)"/)![1]!;
    const csrf = html.match(/name="csrf_token" value="([^"]+)"/)![1]!;
    return { id, csrf, cookie, html, verifier };
  }
  async function upstream(client: OAuthClientInformationFull, user = 'alice', verifier = 'a'.repeat(43)) {
    const pending = await consent(client, verifier);
    const response = await request('/consent', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: config.publicUrl.origin, Cookie: pending.cookie }, body: new URLSearchParams({ request_id: pending.id, csrf_token: pending.csrf, decision: 'approve' }) });
    assert.equal(response.status, 200);
    const upstream = new URL(response.headers.get('location')!);
    const state = upstream.searchParams.get('state')!;
    const callback = await request(`/lark/callback?${new URLSearchParams({ state, code: user })}`, { headers: { Cookie: pending.cookie } });
    return { ...pending, state, callback };
  }
  async function authorize(client: OAuthClientInformationFull, user = 'alice', verifier = 'a'.repeat(43)) {
    const flow = await upstream(client, user, verifier);
    assert.equal(flow.callback.status, 302);
    const redirect = new URL(flow.callback.headers.get('location')!);
    assert.equal(redirect.searchParams.get('state'), 'client-state');
    const code = redirect.searchParams.get('code')!;
    return { ...flow, code };
  }
  async function exchange(client: OAuthClientInformationFull, code: string, verifier = 'a'.repeat(43), extra: Record<string, string> = {}) {
    return request('/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier: verifier, redirect_uri: client.redirect_uris[0]!, resource: config.resourceUrl.href, ...extra }) });
  }
  return { config, store, lark, provider, request, register, consent, upstream, authorize, exchange };
}

test('授权必须明确同意，转义客户端名，CSRF与浏览器cookie验证失败不消费合法请求', async t => {
  const f = await fixture(t); const client = await f.register(); const pending = await f.consent(client);
  assert.match(pending.html, /&lt;script&gt;/); assert.doesNotMatch(pending.html, /<script>/);
  assert.equal(f.lark.exchangeCalls, 0);
  const body = new URLSearchParams({ request_id: pending.id, csrf_token: pending.csrf, decision: 'approve' });
  for (const headers of [
    { Origin: 'https://attacker.example', Cookie: pending.cookie },
    { Origin: f.config.publicUrl.origin, Cookie: 'wrong=wrong' },
  ]) {
    const response = await f.request('/consent', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    assert.equal(response.status, 400);
  }
  const badCsrf = await f.request('/consent', { method: 'POST', headers: { Origin: f.config.publicUrl.origin, Cookie: pending.cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ request_id: pending.id, csrf_token: 'forged', decision: 'approve' }) });
  assert.equal(badCsrf.status, 400);
  const good = await f.request('/consent', { method: 'POST', headers: { Origin: f.config.publicUrl.origin, Cookie: pending.cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  assert.equal(good.status, 200);
  const replay = await f.request('/consent', { method: 'POST', headers: { Origin: f.config.publicUrl.origin, Cookie: pending.cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  assert.equal(replay.status, 400);
});

test('SDK验证PKCE，错误verifier、客户端、redirect、resource不消耗授权码，成功后不可重放', async t => {
  const f = await fixture(t); const client = await f.register(); const other = await f.register('other');
  const flow = await f.authorize(client);
  for (const response of [
    await f.exchange(client, flow.code, 'b'.repeat(43)),
    await f.exchange(other, flow.code),
    await f.exchange(client, flow.code, undefined, { redirect_uri: 'https://client.example/wrong' }),
    await f.exchange(client, flow.code, undefined, { resource: 'https://other.example/mcp' }),
  ]) assert.equal(response.status, 400);
  await assert.rejects(f.provider.exchangeAuthorizationCode(client, flow.code, 'b'.repeat(43), client.redirect_uris[0], f.config.resourceUrl), /PKCE/i);
  const good = await f.exchange(client, flow.code); assert.equal(good.status, 200);
  const tokens = await good.json() as OAuthTokens;
  assert.doesNotMatch(JSON.stringify(tokens), /lark-access|lark-refresh/);
  assert.equal((await f.exchange(client, flow.code)).status, 400);
  const callbackReplay = await f.request(`/lark/callback?${new URLSearchParams({ state: flow.state, code: 'alice' })}`, { headers: { Cookie: flow.cookie } });
  assert.equal(callbackReplay.status, 400);
  assert.equal(f.lark.exchangeCalls, 1);
});

test('用户和客户端grant隔离，吊销不能跨客户端，scope不能升级', async t => {
  const f = await fixture(t); const a = await f.register('a'); const b = await f.register('b');
  const aliceFlow = await f.authorize(a, 'alice'); const bobFlow = await f.authorize(b, 'bob');
  const alice = await (await f.exchange(a, aliceFlow.code)).json() as OAuthTokens;
  const bob = await (await f.exchange(b, bobFlow.code)).json() as OAuthTokens;
  const authA = await f.provider.verifyAccessToken(alice.access_token); const authB = await f.provider.verifyAccessToken(bob.access_token);
  assert.deepEqual(Object.keys(authA.extra!).sort(), ['grantId', 'tenant', 'user']);
  assert.equal(authA.extra!.user, 'alice'); assert.equal(authB.extra!.user, 'bob');
  assert.equal(await f.provider.withLarkToken(authA, async tokens => tokens.accessToken), 'lark-access:alice');
  assert.equal(await f.provider.withLarkToken(authB, async tokens => tokens.accessToken), 'lark-access:bob');
  await assert.rejects(f.provider.exchangeRefreshToken(b, alice.refresh_token!), /invalid/i);
  await assert.rejects(f.provider.exchangeRefreshToken(a, alice.refresh_token!, ['docs:write']), /scope|read-only/i);
  await assert.rejects(f.provider.withLarkToken({ ...authA, clientId: b.client_id }, async () => 'wrong'), /binding/i);
  await f.provider.revokeToken(b, { token: alice.access_token });
  await f.provider.verifyAccessToken(alice.access_token);
  await f.provider.revokeToken(a, { token: alice.refresh_token! });
  await assert.rejects(f.provider.verifyAccessToken(alice.access_token), /revoked/i);
  await f.provider.verifyAccessToken(bob.access_token);
});

test('租户allowlist拒绝跨团队，bootstrap只有已知管理员可固定首个团队', async t => {
  const explicit = await fixture(t); const client = await explicit.register();
  const denied = (response: Response) => {
    assert.equal(response.status, 302);
    assert.equal(new URL(response.headers.get('location')!).searchParams.get('error'), 'access_denied');
  };
  denied((await explicit.upstream(client, 'foreign-user')).callback);
  const boot = await fixture(t, true); const bootClient = await boot.register();
  denied((await boot.upstream(bootClient, 'alice')).callback);
  assert.equal(boot.store.get('settings', 'tenant'), undefined);
  await boot.authorize(bootClient, 'admin');
  assert.equal(boot.store.get('settings', 'tenant'), 'team');
  await boot.authorize(bootClient, 'alice');
  denied((await boot.upstream(bootClient, 'foreign-user')).callback);
});

test('refresh轮换单次消费，按grant合并并发上游刷新，403绝不刷新或回退app token', async t => {
  const f = await fixture(t); f.lark.expireAccess = true;
  const client = await f.register(); const flow = await f.authorize(client);
  const tokens = await (await f.exchange(client, flow.code)).json() as OAuthTokens;
  const auth = await f.provider.verifyAccessToken(tokens.access_token);
  const results = await Promise.all(Array.from({ length: 4 }, () => f.provider.withLarkToken(auth, async value => value.accessToken)));
  assert.equal(new Set(results).size, 1); assert.equal(results[0], 'lark-access:alice:new'); assert.equal(f.lark.refreshCalls, 1);
  await assert.rejects(f.provider.withLarkToken(auth, async () => { throw { kind: 'forbidden' }; }));
  assert.equal(f.lark.refreshCalls, 1);
  const refreshed = await f.provider.exchangeRefreshToken(client, tokens.refresh_token!);
  assert.notEqual(refreshed.refresh_token, tokens.refresh_token);
  const narrowed = await f.provider.exchangeRefreshToken(client, refreshed.refresh_token!, []);
  assert.equal(narrowed.scope, '');
  await assert.rejects(f.provider.exchangeRefreshToken(client, narrowed.refresh_token!, ['docs:read']), /scope|read-only/i);
});

test('伪造callback与非公共/未许可CIMD不能读取用户身份，DCR仅接收none认证', async t => {
  const f = await fixture(t); const client = await f.register();
  const forged = await f.request('/lark/callback?state=forged&code=admin');
  assert.equal(forged.status, 400); assert.equal(f.lark.exchangeCalls, 0);
  assert.equal(await f.provider.clientsStore.getClient('https://attacker.example/client.json'), undefined);
  await assert.rejects(async () => f.provider.clientsStore.getClient('https://127.0.0.1/client.json'), /verified/i);
  const response = await f.request('/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: client.redirect_uris, token_endpoint_auth_method: 'client_secret_post' }) });
  assert.equal(response.status, 400);
});

test('OAuth客户端和用户grant可加密持久化后恢复，不向客户端暴露上游凭据', async t => {
  const f = await fixture(t); const client = await f.register(); const flow = await f.authorize(client);
  const tokens = await (await f.exchange(client, flow.code)).json() as OAuthTokens;
  const restartedStore = new DocsStore(f.config.statePath, f.config.encryptionKey); t.after(() => restartedStore.close());
  const restarted = new DocsOAuthProvider(f.config, restartedStore, f.lark);
  assert.equal((await restarted.clientsStore.getClient(client.client_id))!.client_id, client.client_id);
  const auth = await restarted.verifyAccessToken(tokens.access_token);
  assert.doesNotMatch(JSON.stringify(auth), /lark-access|lark-refresh/);
  assert.equal(await restarted.withLarkToken(auth, async value => value.accessToken), 'lark-access:alice');
});

test('合法state没有原浏览器cookie不能触发回调换票，拒绝授权不会跳转上游', async t => {
  const f = await fixture(t); const client = await f.register(); const pending = await f.consent(client);
  const approved = await f.request('/consent', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: f.config.publicUrl.origin, Cookie: pending.cookie }, body: new URLSearchParams({ request_id: pending.id, csrf_token: pending.csrf, decision: 'approve' }) });
  assert.equal(approved.status, 200);
  const state = new URL(approved.headers.get('location')!).searchParams.get('state')!;
  const callbackPath = `/lark/callback?${new URLSearchParams({ state, code: 'alice' })}`;
  assert.equal((await f.request(callbackPath)).status, 400);
  assert.equal(f.lark.exchangeCalls, 0);
  assert.equal((await f.request(callbackPath, { headers: { Cookie: pending.cookie } })).status, 302);
  const denied = await f.consent(client);
  const denyResponse = await f.request('/consent', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: f.config.publicUrl.origin, Cookie: denied.cookie }, body: new URLSearchParams({ request_id: denied.id, csrf_token: denied.csrf, decision: 'deny' }) });
  assert.equal(denyResponse.status, 200);
  assert.equal(new URL(denyResponse.headers.get('location')!).searchParams.get('error'), 'access_denied');
  assert.equal(f.lark.exchangeCalls, 1);
});

test('上游用户token刷新不会覆盖同时发生的下游refresh续期', async t => {
  const f = await fixture(t); f.lark.expireAccess = true;
  const client = await f.register(); const flow = await f.authorize(client);
  const tokens = await (await f.exchange(client, flow.code)).json() as OAuthTokens;
  const auth = await f.provider.verifyAccessToken(tokens.access_token);
  const grantId = String(auth.extra!.grantId);
  type StoredGrant = { expiresAt: number; [key: string]: unknown };
  const oldGrant = f.store.get<StoredGrant>('grants', grantId)!;
  oldGrant.expiresAt = Date.now() + 86_400_000;
  f.store.set('grants', grantId, oldGrant, oldGrant.expiresAt);
  let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void; const blocked = new Promise<void>(resolve => { release = resolve; });
  const refresh = f.lark.refreshTokens.bind(f.lark);
  f.lark.refreshTokens = async value => { entered(); await blocked; return refresh(value); };
  const read = f.provider.withLarkToken(auth, async value => value.accessToken);
  await started;
  await f.provider.exchangeRefreshToken(client, tokens.refresh_token!);
  const extended = f.store.get<StoredGrant>('grants', grantId)!.expiresAt;
  assert.ok(extended > oldGrant.expiresAt);
  release(); await read;
  assert.equal(f.store.get<StoredGrant>('grants', grantId)!.expiresAt, extended);
});

test('原生客户端自动允许字面loopback回调且仅放宽端口，授权码绑定实际回调', async t => {
  const f = await fixture(t);
  assert.equal(f.config.allowedRedirectOrigins.has('http://127.0.0.1:1234'), false);
  for (const redirect of ['http://127.0.0.1:1234/callback?app=native', 'http://localhost:1234/callback?app=native', 'http://[::1]:1234/callback?app=native']) {
    const registration = await f.request('/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none' }) });
    assert.equal(registration.status, 201);
    const client = await registration.json() as OAuthClientInformationFull;
    const actual = new URL(redirect); actual.port = '45678';
    const native = { ...client, redirect_uris: [actual.href] };
    const flow = await f.authorize(native);
    // The original registered port is not the actual authorization redirect and cannot redeem this code.
    assert.equal((await f.exchange(client, flow.code)).status, 400);
    assert.equal((await f.exchange(native, flow.code)).status, 200);
    for (const bad of [`${actual.origin}/wrong?app=native`, `${actual.origin}/callback?app=other`, actual.href.replace('/callback', '/callback/extra'), actual.href.replace(actual.hostname, 'localhost.evil.example')]) {
      const query = new URLSearchParams({ client_id: client.client_id, redirect_uri: bad, response_type: 'code', code_challenge_method: 'S256', code_challenge: challenge('a'.repeat(43)), resource: f.config.resourceUrl.href });
      assert.equal((await f.request(`/authorize?${query}`)).status, 400);
    }
  }
  for (const redirect of ['http://localhost.evil.example/callback', 'http://127.0.0.1.evil.example/callback', 'http://127.0.0.1:1234/callback#fragment', 'http://user@127.0.0.1:1234/callback']) {
    const response = await f.request('/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none' }) });
    assert.equal(response.status, 400);
  }
});

test('refresh重放检测撤销整个grant，错客户端不能利用旧refresh撤销受害者授权', async t => {
  const f = await fixture(t); const client = await f.register('native'); const attacker = await f.register('other-client');
  const flow = await f.authorize(client);
  const original = await (await f.exchange(client, flow.code)).json() as OAuthTokens;
  const rotated = await f.provider.exchangeRefreshToken(client, original.refresh_token!);
  await assert.rejects(f.provider.exchangeRefreshToken(attacker, original.refresh_token!), /invalid/i);
  await f.provider.verifyAccessToken(rotated.access_token);
  const replay = await f.request('/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: client.client_id, grant_type: 'refresh_token', refresh_token: original.refresh_token!, resource: f.config.resourceUrl.href }) });
  assert.equal(replay.status, 400);
  assert.match(JSON.stringify(await replay.json()), /reuse|revoked/i);
  await assert.rejects(f.provider.verifyAccessToken(original.access_token), /revoked/i);
  await assert.rejects(f.provider.verifyAccessToken(rotated.access_token), /revoked/i);
  await assert.rejects(f.provider.exchangeRefreshToken(client, rotated.refresh_token!), /invalid|revoked/i);
});

test('上游拒绝和换票验证失败安全返回客户端，只有匹配浏览器可消费回调state', async t => {
  const f = await fixture(t); const client = await f.register();
  async function begin() {
    const pending = await f.consent(client);
    const response = await f.request('/consent', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: f.config.publicUrl.origin, Cookie: pending.cookie }, body: new URLSearchParams({ request_id: pending.id, csrf_token: pending.csrf, decision: 'approve' }) });
    assert.equal(response.status, 200);
    return { ...pending, state: new URL(response.headers.get('location')!).searchParams.get('state')! };
  }
  async function assertDenied(response: Response) {
    assert.equal(response.status, 302);
    const location = new URL(response.headers.get('location')!);
    assert.equal(location.origin, 'https://client.example');
    assert.equal(location.searchParams.get('state'), 'client-state');
    assert.equal(location.searchParams.get('error'), 'access_denied');
    assert.equal(location.searchParams.has('error_description'), false);
    assert.doesNotMatch(await response.text(), /raw-upstream-secret/);
    assert.match(response.headers.get('set-cookie')!, /Expires=Thu, 01 Jan 1970/);
  }
  const pending = await begin();
  const callback = `/lark/callback?${new URLSearchParams({ state: pending.state, error: 'access_denied', error_description: 'raw-upstream-secret' })}`;
  const forged = await f.request(callback);
  assert.equal(forged.status, 400); assert.equal(forged.headers.get('location'), null);
  assert.equal(f.lark.exchangeCalls, 0);
  await assertDenied(await f.request(callback, { headers: { Cookie: pending.cookie } }));
  assert.equal(f.lark.exchangeCalls, 0);
  const replay = await f.request(callback, { headers: { Cookie: pending.cookie } });
  assert.equal(replay.status, 400); assert.equal(replay.headers.get('location'), null);
  const exchange = f.lark.exchangeCode.bind(f.lark);
  f.lark.exchangeCode = async () => { throw new Error('raw-upstream-secret'); };
  const failedExchange = await begin();
  await assertDenied(await f.request(`/lark/callback?${new URLSearchParams({ state: failedExchange.state, code: 'alice' })}`, { headers: { Cookie: failedExchange.cookie } }));
  f.lark.exchangeCode = exchange;
  f.lark.identity = async () => { throw new Error('raw-upstream-secret'); };
  const failedIdentity = await begin();
  await assertDenied(await f.request(`/lark/callback?${new URLSearchParams({ state: failedIdentity.state, code: 'alice' })}`, { headers: { Cookie: failedIdentity.cookie } }));
});

test('同意POST先返回安全过渡文档，再meta刷新到固定目的地，不放宽CSP或接受伪origin', async t => {
  const f = await fixture(t);
  const client = await f.provider.clientsStore.registerClient!({ redirect_uris: ['http://127.0.0.1:45678/callback?label=%22%3Ctag%3E&a=b'], token_endpoint_auth_method: 'none' });
  const unescape = (value: string) => value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  for (const decision of ['approve', 'deny']) {
    const pending = await f.consent(client);
    const body = new URLSearchParams({ request_id: pending.id, csrf_token: pending.csrf, decision, target: 'https://attacker.example/', return_url: 'https://attacker.example/' });
    const forged = await f.request('/consent', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://attacker.example', Cookie: pending.cookie }, body });
    assert.equal(forged.status, 400); assert.equal(forged.headers.get('location'), null);
    const response = await f.request('/consent', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: f.config.publicUrl.origin, Cookie: pending.cookie }, body });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    const target = response.headers.get('location')!;
    assert.equal(new URL(target).origin, decision === 'approve' ? 'https://lark.example' : 'http://127.0.0.1:45678');
    const html = await response.text();
    assert.match(html, /&amp;/);
    const meta = html.match(/<meta http-equiv="refresh" content="([^"]+)">/)![1]!;
    const link = html.match(/<a href="([^"]+)"/)![1]!;
    assert.equal(unescape(meta), `0;url=${target}`);
    assert.equal(unescape(link), target);
    assert.doesNotMatch(html, /attacker\.example|<tag>|<script|access_token|refresh_token|lark-access|lark-refresh|csrf_token/);
    assert.equal(f.lark.exchangeCalls, 0);
  }
});
