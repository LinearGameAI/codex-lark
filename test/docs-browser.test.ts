import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:https';
import type { Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { createDocsApp } from '../src/docs-mcp/server.ts';
import { DocsStore } from '../src/docs-mcp/store.ts';
import type { DocsLarkClient, DocsServiceConfig, DocumentResult, LarkIdentity, LarkTokens } from '../src/docs-mcp/types.ts';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';

const browserTest = process.env.DOCS_BROWSER_TEST === '1' ? test : test.skip;
const exec = promisify(execFile);

class LocalBrowserLark implements DocsLarkClient {
  authorizationCalls = 0;
  exchangeCalls = 0;
  identityCalls = 0;
  authorizationScopes: (string[] | undefined)[] = [];
  private origin: string;
  constructor(origin: string) { this.origin = origin; }
  authorizationUrl(state: string, codeChallenge: string, scopes?: string[]) {
    this.authorizationCalls++; this.authorizationScopes.push(scopes);
    return `${this.origin}/authorize?${new URLSearchParams({ state, code_challenge: codeChallenge })}`;
  }
  async exchangeCode(code: string, verifier: string): Promise<LarkTokens> {
    this.exchangeCalls++;
    assert.equal(code, 'local-browser-code'); assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
    return { accessToken: 'local-fake-user-access', refreshToken: 'local-fake-user-refresh', expiresAt: Date.now() + 3_600_000, refreshExpiresAt: Date.now() + 86_400_000 };
  }
  async refreshTokens(): Promise<LarkTokens> { throw new Error('Browser fixture must not refresh tokens'); }
  async identity(): Promise<LarkIdentity> {
    this.identityCalls++;
    return { openId: 'ou_local_browser', tenantKey: 'local-test-team' };
  }
  async createDocument(): Promise<never> { throw new Error('Browser fixture must not create documents'); }
  async getDocumentBlocks(): Promise<never> { throw new Error('Browser fixture must not read blocks'); }
  async appendDocument(): Promise<never> { throw new Error('Browser fixture must not append documents'); }
  async updateSheetRange(): Promise<never> { throw new Error('不应修改表格'); }
  async updateDocumentBlock(): Promise<never> { throw new Error('Browser fixture must not update blocks'); }
  async readDocument(): Promise<DocumentResult> { throw new Error('Browser fixture must not read documents'); }
}

browserTest('真实Chrome OAuth回归：同源Origin、跨源meta导航、伪造拒绝均符合浏览器行为', { timeout: 30_000 }, async t => {
  // Dynamic import is intentional: production installs omit this dev dependency,
  // and ordinary npm test must still be able to skip browser-only regression.
  const { chromium } = await import('playwright-core');
  const executablePath = process.env.DOCS_CHROME_EXECUTABLE ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  await access(executablePath);
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'docs-browser-')));
  const servers: Server[] = [];
  let store: DocsStore | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  t.after(async () => {
    await browser?.close();
    for (const server of servers) server.closeAllConnections();
    await Promise.all(servers.filter(server => server.listening).map(server => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))));
    store?.close();
    await rm(directory, { recursive: true, force: true });
  });
  // A throwaway localhost certificate keeps __Host-/Secure-cookie behavior the
  // same as production. Only this isolated test context ignores TLS validation.
  const tlsConfig = join(directory, 'localhost.cnf');
  const tlsKey = join(directory, 'localhost.key'); const tlsCert = join(directory, 'localhost.crt');
  await writeFile(tlsConfig, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=extensions\n[dn]\nCN=localhost\n[extensions]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n', { mode: 0o600 });
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', tlsConfig, '-keyout', tlsKey, '-out', tlsCert], { timeout: 8000 });
  const tls = { key: await readFile(tlsKey), cert: await readFile(tlsCert) };
  const listen = async (app: express.Express) => {
    const server = createServer(tls, app); servers.push(server);
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    return server;
  };
  const root = express();
  const consentOrigins: (string | undefined)[] = [];
  root.use((req, _res, next) => { if (req.method === 'POST' && req.path === '/consent') consentOrigins.push(req.get('origin')); next(); });
  const server = await listen(root);
  const port = (server.address() as AddressInfo).port;
  const origin = `https://localhost:${port}`;
  const callbackApp = express();
  let callbackMethod: string | undefined;
  callbackApp.get('/client/callback', (req, res) => { callbackMethod = req.method; res.type('text').send('Local OAuth client callback'); });
  const callbackServer = await listen(callbackApp);
  const callbackOrigin = `https://localhost:${(callbackServer.address() as AddressInfo).port}`;
  const upstreamApp = express();
  upstreamApp.get('/authorize', (req, res) => {
    if (typeof req.query.state !== 'string' || typeof req.query.code_challenge !== 'string') { res.status(400).end(); return; }
    res.redirect(302, `${origin}/lark/callback?${new URLSearchParams({ state: req.query.state, code: 'local-browser-code' })}`);
  });
  const upstreamServer = await listen(upstreamApp);
  const upstreamOrigin = `https://127.0.0.1:${(upstreamServer.address() as AddressInfo).port}`;
  assert.notEqual(origin, callbackOrigin); assert.notEqual(origin, upstreamOrigin); assert.notEqual(callbackOrigin, upstreamOrigin);
  const config: DocsServiceConfig = {
    publicUrl: new URL(`${origin}/`), resourceUrl: new URL(`${origin}/lark/mcp`), host: '127.0.0.1', port,
    statePath: join(directory, 'private', 'auth.sqlite'), encryptionKey: randomBytes(32), domain: 'lark',
    allowedTenantKeys: new Set(['local-test-team']), bootstrapOpenIds: new Set(),
    allowedRedirectOrigins: new Set([callbackOrigin]), allowedMetadataOrigins: new Set(),
  };
  store = new DocsStore(config.statePath, config.encryptionKey);
  const lark = new LocalBrowserLark(upstreamOrigin);
  root.use(createDocsApp(config, store, lark).app);
  browser = await chromium.launch({ executablePath, headless: true, timeout: 10_000,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run'] });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  // Three local origins model the docs service, OAuth client and Lark provider.
  // No user profile, external page, real Lark login or production API is used.
  const localOrigins = new Set([origin, callbackOrigin, upstreamOrigin]);
  await context.route('**/*', route => {
    if (localOrigins.has(new URL(route.request().url()).origin)) return route.continue();
    return route.abort('blockedbyclient');
  });
  const registered = await context.request.post(`${origin}/register`, { data: {
    client_name: 'Local Chrome regression', redirect_uris: [`${callbackOrigin}/client/callback`], token_endpoint_auth_method: 'none',
  } });
  assert.equal(registered.status(), 201);
  const client = await registered.json() as OAuthClientInformationFull;
  const params = new URLSearchParams({ client_id: client.client_id, redirect_uri: client.redirect_uris[0]!, response_type: 'code',
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update('v'.repeat(43)).digest('base64url'),
    scope: 'docs:read', state: 'local-browser-state', resource: config.resourceUrl.href });
  const authorize = `${origin}/authorize?${params}`;

  await t.test('真实拒绝通过200 meta页面跨源返回本机callback，CSP仍为self且无Lark交换', async () => {
    const page = await context.newPage();
    const shown = await page.goto(authorize);
    assert.equal(shown?.status(), 200);
    assert.equal(shown?.headers()['referrer-policy'], 'same-origin');
    assert.match(shown?.headers()['content-security-policy'] ?? '', /form-action 'self'(?:;|$)/);
    const post = page.waitForResponse(response => response.url() === `${origin}/consent` && response.request().method() === 'POST');
    const callback = page.waitForURL(url => url.origin === callbackOrigin && url.pathname === '/client/callback');
    await page.getByRole('button', { name: '拒绝', exact: true }).click();
    const response = await post;
    assert.equal(response.status(), 200);
    assert.equal(response.headers()['referrer-policy'], 'no-referrer');
    assert.match(response.headers()['content-security-policy'] ?? '', /form-action 'self'(?:;|$)/);
    assert.equal(new URL(response.headers()['location']!).origin, callbackOrigin);
    await callback;
    assert.equal(new URL(page.url()).searchParams.get('error'), 'access_denied');
    assert.equal(new URL(page.url()).searchParams.get('state'), 'local-browser-state');
    assert.equal(consentOrigins.at(-1), origin);
    assert.equal(callbackMethod, 'GET');
    assert.equal(lark.exchangeCalls, 0); assert.equal(lark.authorizationCalls, 0);
    await page.close();
  });

  await t.test('浏览器反向对照：同一HTML若退回no-referrer，真实表单Origin:null被拒绝', async () => {
    const page = await context.newPage();
    await page.route('**/authorize?**', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), 'referrer-policy': 'no-referrer' } });
    });
    const shown = await page.goto(authorize);
    assert.equal(shown?.headers()['referrer-policy'], 'no-referrer');
    const post = page.waitForResponse(response => response.url() === `${origin}/consent` && response.request().method() === 'POST');
    await page.getByRole('button', { name: '拒绝', exact: true }).click();
    const response = await post;
    assert.equal(response.status(), 403);
    assert.equal((await response.json()).error, 'invalid_origin');
    assert.equal(consentOrigins.at(-1), 'null');
    assert.equal(lark.exchangeCalls, 0); assert.equal(lark.authorizationCalls, 0);
    await page.close();
  });

  await t.test('修复不放松MCP Origin:null，也不放松consent Origin/cookie/CSRF校验', async () => {
    const page = await context.newPage(); await page.goto(authorize);
    const id = await page.locator('input[name=request_id]').inputValue();
    const csrf = await page.locator('input[name=csrf_token]').inputValue();
    const nullData = await context.request.post(config.resourceUrl.href, { headers: { Origin: 'null' }, data: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    assert.equal(nullData.status(), 403); assert.equal((await nullData.json()).error, 'invalid_origin');
    const nullConsent = await context.request.post(`${origin}/consent`, { headers: { Origin: 'null' }, form: { request_id: id, csrf_token: csrf, decision: 'deny' } });
    assert.equal(nullConsent.status(), 403); assert.equal((await nullConsent.json()).error, 'invalid_origin');
    const badCsrf = await context.request.post(`${origin}/consent`, { headers: { Origin: origin }, form: { request_id: id, csrf_token: 'forged-local-csrf', decision: 'deny' } });
    assert.equal(badCsrf.status(), 400);
    const badCookie = await context.request.post(`${origin}/consent`, { headers: { Origin: origin, Cookie: 'unrelated=local-test' }, form: { request_id: id, csrf_token: csrf, decision: 'deny' } });
    assert.equal(badCookie.status(), 400);
    // Invalid attempts above must not consume the legitimate browser request.
    const post = page.waitForResponse(response => response.url() === `${origin}/consent` && response.request().method() === 'POST');
    await page.getByRole('button', { name: '拒绝', exact: true }).click();
    assert.equal((await post).status(), 200);
    assert.equal(lark.exchangeCalls, 0); assert.equal(lark.authorizationCalls, 0);
    assert.equal((await context.request.get(`${origin}/healthz`)).headers()['referrer-policy'], 'no-referrer');
    await page.close();
  });

  await t.test('真实同意经不同本机provider origin返回callback authcode，身份交换恰好一次', async () => {
    const page = await context.newPage();
    await page.goto(authorize);
    const post = page.waitForResponse(response => response.url() === `${origin}/consent` && response.request().method() === 'POST');
    const callback = page.waitForURL(url => url.origin === callbackOrigin && url.pathname === '/client/callback');
    const upstreamGet = page.waitForRequest(request => request.url().startsWith(`${upstreamOrigin}/authorize?`));
    const serviceCallback = page.waitForResponse(response => new URL(response.url()).origin === origin && new URL(response.url()).pathname === '/lark/callback');
    await page.getByRole('button', { name: '同意并登录飞书', exact: true }).click();
    const transition = await post;
    assert.equal(transition.status(), 200);
    assert.equal(new URL(transition.headers()['location']!).origin, upstreamOrigin);
    assert.equal(transition.headers()['referrer-policy'], 'no-referrer');
    assert.match(transition.headers()['content-security-policy'] ?? '', /form-action 'self'(?:;|$)/);
    assert.equal((await upstreamGet).method(), 'GET');
    assert.equal((await serviceCallback).status(), 302, 'GET callback仍可直接302回OAuth客户端');
    await callback;
    const result = new URL(page.url());
    assert.equal(result.searchParams.get('error'), null);
    assert.ok(result.searchParams.get('code'));
    assert.equal(result.searchParams.get('state'), 'local-browser-state');
    assert.equal(lark.authorizationCalls, 1); assert.equal(lark.exchangeCalls, 1); assert.equal(lark.identityCalls, 1);
    assert.deepEqual(lark.authorizationScopes.at(-1), ['docs:read']);
    assert.equal(callbackMethod, 'GET'); assert.equal(consentOrigins.at(-1), origin);
    await page.close();
  });

  await t.test('真实读写拒绝清楚展示写能力且不进入上游，不把同意页误标为只读', async () => {
    const page = await context.newPage();
    const writeParams = new URLSearchParams(params); writeParams.set('scope', 'docs:read docs:write');
    const shown = await page.goto(`${origin}/authorize?${writeParams}`);
    assert.equal(shown?.status(), 200); assert.equal(shown?.headers()['referrer-policy'], 'same-origin');
    assert.equal(await page.title(), '团队文档读写授权');
    assert.match(await page.locator('h1').innerText(), /新建和修改/);
    assert.match(await page.locator('body').innerText(), /docs:write（新建文档、追加和修改内容）/);
    const post = page.waitForResponse(response => response.url() === `${origin}/consent` && response.request().method() === 'POST');
    const callback = page.waitForURL(url => url.origin === callbackOrigin && url.pathname === '/client/callback');
    await page.getByRole('button', { name: '拒绝', exact: true }).click();
    assert.equal((await post).status(), 200); await callback;
    assert.equal(new URL(page.url()).searchParams.get('error'), 'access_denied');
    assert.equal(consentOrigins.at(-1), origin); assert.equal(callbackMethod, 'GET');
    assert.equal(lark.authorizationCalls, 1); assert.equal(lark.exchangeCalls, 1);
    await page.close();
  });

  await t.test('真实读写同意跨源回调和换票只授予显式请求scope，不破坏Origin和CSP', async () => {
    const page = await context.newPage();
    const writeParams = new URLSearchParams(params); writeParams.set('scope', 'docs:read docs:write');
    const shown = await page.goto(`${origin}/authorize?${writeParams}`);
    assert.equal(shown?.headers()['referrer-policy'], 'same-origin');
    assert.match(shown?.headers()['content-security-policy'] ?? '', /form-action 'self'(?:;|$)/);
    const post = page.waitForResponse(response => response.url() === `${origin}/consent` && response.request().method() === 'POST');
    const callback = page.waitForURL(url => url.origin === callbackOrigin && url.pathname === '/client/callback');
    await page.getByRole('button', { name: '同意并登录飞书', exact: true }).click();
    const transition = await post;
    assert.equal(transition.status(), 200); assert.equal(transition.headers()['referrer-policy'], 'no-referrer');
    assert.match(transition.headers()['content-security-policy'] ?? '', /form-action 'self'(?:;|$)/);
    await callback; const code = new URL(page.url()).searchParams.get('code'); assert.ok(code);
    assert.deepEqual(lark.authorizationScopes.at(-1), ['docs:read', 'docs:write']);
    const tokens = await context.request.post(`${origin}/token`, { form: { grant_type: 'authorization_code', client_id: client.client_id,
      code, code_verifier: 'v'.repeat(43), redirect_uri: client.redirect_uris[0]!, resource: config.resourceUrl.href } });
    assert.equal(tokens.status(), 200);
    const body = await tokens.json(); assert.equal(body.scope, 'docs:read docs:write');
    assert.doesNotMatch(JSON.stringify(body), /local-fake-user-access|local-fake-user-refresh/);
    assert.equal(consentOrigins.at(-1), origin); assert.equal(callbackMethod, 'GET');
    assert.equal(lark.authorizationCalls, 2); assert.equal(lark.exchangeCalls, 2); assert.equal(lark.identityCalls, 2);
    await page.close();
  });
});
