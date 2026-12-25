import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';
import type { Request, Response } from 'express';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import { redirectUriMatches } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { AccessDeniedError, InvalidClientError, InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidScopeError, InvalidTargetError, InvalidTokenError, OAuthError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { OAuthClientInformationFullSchema, type OAuthClientInformationFull, type OAuthTokenRevocationRequest, type OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { DocsServiceConfig, DocsLarkClient, LarkIdentity, LarkTokens } from './types.ts';
import type { DocsStore } from './store.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ACCESS_TOKEN_TTL = 24 * HOUR;
const MONTH = 30 * 24 * HOUR;
const READ_SCOPE = 'docs:read';
const WRITE_SCOPE = 'docs:write';
const opaque = () => randomBytes(32).toString('base64url');
const hash = (value: string) => createHash('sha256').update(value).digest('base64url');
const escaped = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
const equalHash = (value: string, digest: string) => {
  const a = Buffer.from(hash(value)); const b = Buffer.from(digest);
  return a.length === b.length && timingSafeEqual(a, b);
};

type Authorization = {
  sheetConsent?: boolean;
  clientId: string; redirectUri: string; state?: string; scopes: string[]; codeChallenge: string;
  resource: string; cookieHash: string; csrfHash: string; cookieName: string;
};
type LarkFlow = Authorization & { verifier: string };
type Grant = { sheetConsent?: boolean; id: string; clientId: string; resource: string; identity: LarkIdentity; tokens: LarkTokens; scopes: string[]; expiresAt: number };
type Code = { grantId: string; clientId: string; redirectUri: string; resource: string; codeChallenge: string; scopes: string[] };
type Token = { grantId: string; clientId: string; resource: string; scopes: string[]; expiresAt: number };

function canWriteSheets(tokens: LarkTokens) {
  return tokens.scopes === undefined || tokens.scopes.includes('sheets:spreadsheet:write_only') || tokens.scopes.includes('sheets:spreadsheet');
}

function publicAddress(address: string) {
  if (isIP(address) === 4) {
    const [a = 0, b = 0] = address.split('.').map(Number);
    return a !== 0 && a !== 10 && a !== 127 && a < 224 && !(a === 100 && b >= 64 && b <= 127)
      && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31)
      && !(a === 192 && (b === 168 || b === 0 || b === 2)) && !(a === 198 && (b === 18 || b === 19 || b === 51)) && !(a === 203 && b === 0);
  }
  // Only global unicast IPv6, excluding documentation addresses; mapped IPv4 is rejected.
  return isIP(address) === 6 && /^[23]/i.test(address) && !address.toLowerCase().startsWith('2001:db8:');
}

async function metadataDocument(url: URL): Promise<unknown> {
  const signal = AbortSignal.timeout(5000);
  const addresses = await new Promise<LookupAddress[]>((resolve, reject) => {
    const abort = () => reject(new InvalidClientError('Client metadata request timed out'));
    signal.addEventListener('abort', abort, { once: true });
    lookup(url.hostname, { all: true, verbatim: true }).then(value => {
      signal.removeEventListener('abort', abort); resolve(value);
    }, () => { signal.removeEventListener('abort', abort); reject(new InvalidClientError('Client metadata lookup failed')); });
  });
  if (!addresses.length || addresses.some(entry => !publicAddress(entry.address))) throw new InvalidClientError('Client metadata host is not public');
  const first = addresses[0]!;
  // Pin the verified DNS response to the actual TLS connection to prevent rebinding.
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, {
      method: 'GET', headers: { Accept: 'application/json' }, timeout: 5000, signal,
      lookup: (_hostname, options, callback) => {
        if (typeof options === 'object' && options.all) callback(null, addresses);
        else callback(null, first.address, first.family);
      },
    }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new InvalidClientError('Client metadata request was rejected')); return; }
      let size = 0; const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 32 * 1024) { response.destroy(); reject(new InvalidClientError('Client metadata is too large')); return; }
        chunks.push(chunk);
      });
      response.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(new InvalidClientError('Invalid client metadata')); }
      });
      response.on('error', () => reject(new InvalidClientError('Client metadata request failed')));
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => reject(new InvalidClientError('Client metadata request failed')));
    request.end();
  });
}

export class DocsOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;
  private config: DocsServiceConfig;
  private store: DocsStore;
  private lark: DocsLarkClient;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly cookieOptions = { httpOnly: true, secure: true, sameSite: 'lax' as const, path: '/' };

  constructor(config: DocsServiceConfig, store: DocsStore, lark: DocsLarkClient, loadMetadata: (url: URL) => Promise<unknown> = metadataDocument) {
    this.config = config; this.store = store; this.lark = lark;
    this.clientsStore = {
      getClient: async clientId => {
        if (clientId.startsWith('https://')) {
          let url: URL;
          try { url = new URL(clientId); } catch { return undefined; }
          if (url.href !== clientId || url.username || url.password || url.hash || !config.allowedMetadataOrigins.has(url.origin)) return undefined;
          const cached = store.get<OAuthClientInformationFull>('metadata-clients', clientId);
          if (cached) { this.validateClient(cached); return cached; }
          try {
            const parsed = OAuthClientInformationFullSchema.parse(await loadMetadata(url));
            if (parsed.client_id !== clientId) throw new InvalidClientError('Client metadata identity mismatch');
            // A public CIMD describes all grants the client supports, not only
            // this server's grants (VS Code also advertises device_code).
            // Intersect capabilities here; DCR remains strictly validated below.
            const grantTypes = parsed.grant_types ?? ['authorization_code'];
            if (!grantTypes.includes('authorization_code')) throw new InvalidClientMetadataError('Authorization-code support is required');
            const client = this.validateClient({ ...parsed,
              grant_types: grantTypes.filter(type => ['authorization_code', 'refresh_token'].includes(type)),
            });
            store.set('metadata-clients', clientId, client, Date.now() + HOUR);
            return client;
          } catch { throw new InvalidClientError('Client metadata could not be verified'); }
        }
        const client = store.get<OAuthClientInformationFull>('clients', clientId);
        return client ? this.validateClient(client) : undefined;
      },
      registerClient: async metadata => {
        // Never issue a client secret: all clients are public and must use S256 PKCE.
        const client = this.validateClient({ ...metadata, client_id: opaque(), client_id_issued_at: Math.floor(Date.now() / 1000) });
        store.set('clients', client.client_id, client);
        return client;
      },
    };
  }

  private validateRedirect(value: string) {
    let url: URL;
    try { url = new URL(value); } catch { throw new InvalidClientMetadataError('Invalid redirect URI'); }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?]|$)/i.test(value);
    if (url.username || url.password || url.hash || (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))
      || (!loopback && !this.config.allowedRedirectOrigins.has(url.origin))) throw new InvalidClientMetadataError('Redirect origin is not allowed');
    return url;
  }

  private validateClient(client: OAuthClientInformationFull) {
    if (client.token_endpoint_auth_method !== 'none' || client.client_secret !== undefined || !client.redirect_uris.length
      || client.redirect_uris.length > 20 || client.grant_types?.some(type => !['authorization_code', 'refresh_token'].includes(type))
      || client.response_types?.some(type => type !== 'code')) throw new InvalidClientMetadataError('Only public authorization-code clients are supported');
    for (const redirect of client.redirect_uris) this.validateRedirect(redirect);
    if (client.scope !== undefined) this.scopes(client.scope.split(' '));
    return client;
  }

  private scopes(requested: string[] | undefined, allowed: string[] = [READ_SCOPE, WRITE_SCOPE], defaults = true) {
    // New capabilities must never change omitted-scope authorization or an old grant.
    const scopes = requested?.length ? [...new Set(requested)] : defaults ? [READ_SCOPE] : [];
    if (scopes.some(scope => !scope || !allowed.includes(scope))
      || (scopes.includes(WRITE_SCOPE) && !scopes.includes(READ_SCOPE))) throw new InvalidScopeError('Only explicitly granted document scopes are permitted; docs:write requires docs:read');
    return scopes;
  }

  private resource(resource?: URL) {
    const expected = this.config.resourceUrl.href;
    if (resource !== undefined && resource.href !== expected) throw new InvalidTargetError('Resource does not match this document service');
    return expected;
  }

  private requireTokenResource(resource: URL | undefined, expected: string) {
    if (this.resource(resource) !== expected) throw new InvalidGrantError('Resource does not match the grant');
  }

  private headers(res: Response) {
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'", 'X-Frame-Options': 'DENY' });
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.validateClient(client);
    const registered = await this.clientsStore.getClient(client.client_id);
    if (!registered) throw new InvalidClientError('Unknown client');
    this.validateRedirect(params.redirectUri);
    if (!registered.redirect_uris.some(value => redirectUriMatches(params.redirectUri, value))) throw new InvalidRequestError('Redirect URI does not match registration');
    if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge)) throw new InvalidRequestError('S256 PKCE is required');
    const id = opaque(); const cookie = opaque(); const csrf = opaque();
    const cookieName = `__Host-docs-${hash(id).slice(0, 20)}`;
    const request: Authorization = { sheetConsent: params.scopes?.includes(WRITE_SCOPE) === true, clientId: registered.client_id, redirectUri: params.redirectUri, state: params.state,
      scopes: this.scopes(params.scopes), codeChallenge: params.codeChallenge, resource: this.resource(params.resource),
      cookieHash: hash(cookie), csrfHash: hash(csrf), cookieName };
    this.store.set('consent', id, request, Date.now() + 10 * MINUTE);
    this.headers(res);
    // A no-referrer document makes normal HTML form POSTs send Origin: null.
    // Keep same-origin Origin for CSRF checks; cross-origin referrers are still
    // suppressed. Token/callback/error responses keep no-referrer above.
    res.set('Referrer-Policy', 'same-origin');
    res.cookie(cookieName, cookie, { ...this.cookieOptions, maxAge: 10 * MINUTE });
    const writable = request.scopes.includes(WRITE_SCOPE);
    const title = writable ? '团队文档读写授权' : '团队文档只读授权';
    const heading = writable ? '允许此客户端读取、新建和修改文档？' : '允许此客户端读取文档？';
    const permission = writable
      ? 'docs:read（读取）和 docs:write（新建文档、追加和修改内容）。写入会实际改变文档内容；仅能修改你本人有编辑权限的文档。'
      : 'docs:read（只读）。不会授予新建、编辑或删除文档的权限。';
    res.type('html').send(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${title}</title><h1>${heading}</h1><p>客户端：<strong>${escaped(registered.client_name || registered.client_id)}</strong></p><p>客户端 ID：${escaped(registered.client_id)}</p><p>完成后返回：${escaped(params.redirectUri)}</p><p>权限：${permission}读取范围包括新版文档、内嵌和独立电子表格及对应知识库节点。${writable ? '允许覆盖你有权编辑的电子表格单元格，包括文档内嵌表格。' : '电子表格仅可读取。'}使用你本人的飞书身份和文档访问权限，不会使用其他成员的身份。</p><form method="post" action="/consent"><input type="hidden" name="request_id" value="${id}"><input type="hidden" name="csrf_token" value="${csrf}"><button name="decision" value="approve">同意并登录飞书</button> <button name="decision" value="deny">拒绝</button></form></html>`);
  }

  private cookie(req: Request, name: string) {
    const values = (req.headers.cookie || '').split(';').map(value => value.trim()).filter(value => value.startsWith(`${name}=`));
    if (values.length !== 1) return undefined;
    try { return decodeURIComponent(values[0]!.slice(name.length + 1)); } catch { return undefined; }
  }

  private browserBinding(req: Request, pending: Authorization) {
    const cookie = this.cookie(req, pending.cookieName);
    if (!cookie || !equalHash(cookie, pending.cookieHash)) throw new AccessDeniedError('Browser authorization binding is invalid');
  }

  private field(value: unknown) {
    if (typeof value !== 'string' || !value || value.length > 4096) throw new InvalidRequestError('Invalid authorization request');
    return value;
  }

  private browserError(res: Response, error: unknown) {
    this.headers(res);
    res.status(400).json(error instanceof OAuthError ? error.toResponseObject() : { error: 'access_denied', error_description: 'Document authorization failed' });
  }

  private consentComplete(res: Response, target: string) {
    const destination = new URL(target);
    if (!['https:', 'http:'].includes(destination.protocol) || destination.username || destination.password || destination.hash) throw new InvalidRequestError('Invalid authorization destination');
    this.headers(res);
    // Commit a new document before GET navigation: form-action 'self' also applies to
    // cross-origin redirects following a form POST in Chrome. Do not relax that CSP.
    const href = escaped(destination.href);
    res.status(200).location(destination.href).type('html').send(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${href}"><title>授权选择已提交</title></head><body><h1>授权选择已提交</h1><p>正在继续授权流程。如果没有自动跳转，请<a href="${href}" rel="noreferrer">点击继续</a>。</p></body></html>`);
  }

  async handleConsent(req: Request, res: Response): Promise<void> {
    try {
      if (req.method !== 'POST' || req.get('origin') !== this.config.publicUrl.origin || !req.is('application/x-www-form-urlencoded')) throw new AccessDeniedError('Consent must be submitted from this service');
      const id = this.field(req.body?.request_id); const csrf = this.field(req.body?.csrf_token);
      const pending = this.store.get<Authorization>('consent', id);
      if (!pending) throw new InvalidGrantError('Authorization request is expired or already used');
      this.browserBinding(req, pending);
      if (!equalHash(csrf, pending.csrfHash)) throw new AccessDeniedError('Consent token is invalid');
      if (!['approve', 'deny'].includes(req.body?.decision)) throw new InvalidRequestError('Consent decision is required');
      const client = await this.clientsStore.getClient(pending.clientId);
      if (!client || !client.redirect_uris.some(value => redirectUriMatches(pending.redirectUri, value))) throw new InvalidClientError('Client registration changed');
      if (!this.store.take<Authorization>('consent', id)) throw new InvalidGrantError('Authorization request is already used');
      this.headers(res);
      if (req.body.decision === 'deny') {
        res.clearCookie(pending.cookieName, this.cookieOptions);
        this.consentComplete(res, this.clientRedirect(pending, { error: 'access_denied' })); return;
      }
      const state = opaque(); const verifier = opaque();
      this.store.set('lark-flow', state, { ...pending, verifier } satisfies LarkFlow, Date.now() + 10 * MINUTE);
      this.consentComplete(res, this.lark.authorizationUrl(state, hash(verifier), pending.scopes));
    } catch (error) { this.browserError(res, error); }
  }

  private clientRedirect(request: { redirectUri: string; state?: string }, values: Record<string, string>) {
    const target = new URL(request.redirectUri);
    for (const [name, value] of Object.entries(values)) target.searchParams.set(name, value);
    if (request.state !== undefined) target.searchParams.set('state', request.state);
    return target.href;
  }

  private allowedIdentity(identity: LarkIdentity, bootstrap: boolean) {
    if (!identity.openId || !identity.tenantKey) throw new AccessDeniedError('User identity is incomplete');
    if (this.config.allowedTenantKeys.size) {
      if (!this.config.allowedTenantKeys.has(identity.tenantKey)) throw new AccessDeniedError('This team is not permitted');
      return;
    }
    const fixed = this.store.get<string>('settings', 'tenant');
    if (fixed) {
      if (fixed !== identity.tenantKey) throw new AccessDeniedError('This team is not permitted');
    } else {
      if (!bootstrap || !this.config.bootstrapOpenIds.has(identity.openId)) throw new AccessDeniedError('An approved administrator must initialize this team');
      this.store.set('settings', 'tenant', identity.tenantKey);
    }
  }

  private validateLarkTokens(tokens: LarkTokens, scopes: string[] = [READ_SCOPE]) {
    if (!tokens.accessToken || !Number.isFinite(tokens.expiresAt) || tokens.expiresAt <= Date.now()
      || (tokens.refreshExpiresAt !== undefined && !Number.isFinite(tokens.refreshExpiresAt))) throw new AccessDeniedError('User authorization is not valid');
    this.validateLarkScopes(tokens, scopes);
  }

  private validateLarkScopes(tokens: LarkTokens, scopes: string[]) {
    // Some Lark token responses omit scope. If provided, do not promote a partial
    // upstream grant to MCP write access. APIs still enforce the user's own ACL.
    if (tokens.scopes !== undefined && (!Array.isArray(tokens.scopes) || tokens.scopes.some(scope => typeof scope !== 'string'))) throw new AccessDeniedError('User authorization scopes are invalid');
    if (scopes.includes(WRITE_SCOPE) && tokens.scopes !== undefined && !tokens.scopes.includes('docx:document')
      && (!tokens.scopes.includes('docx:document:write_only') || !tokens.scopes.includes('docx:document:create'))) throw new AccessDeniedError('User must authorize document creation and editing');
  }

  async handleLarkCallback(req: Request, res: Response): Promise<void> {
    let verified: LarkFlow | undefined;
    try {
      if (req.method !== 'GET') throw new InvalidRequestError('Invalid callback method');
      const state = this.field(req.query.state);
      const pending = this.store.get<LarkFlow>('lark-flow', state);
      if (!pending) throw new InvalidGrantError('Callback is expired or already used');
      this.browserBinding(req, pending);
      if (!this.store.take<LarkFlow>('lark-flow', state)) throw new InvalidGrantError('Callback is already used');
      verified = pending;
      this.headers(res); res.clearCookie(pending.cookieName, this.cookieOptions);
      if (req.query.error !== undefined) {
        res.redirect(302, this.clientRedirect(pending, { error: 'access_denied' })); return;
      }
      const code = this.field(req.query.code);
      const tokens = await this.lark.exchangeCode(code, pending.verifier);
      this.validateLarkTokens(tokens, pending.scopes);
      const identity = await this.lark.identity(tokens);
      const ownCode = opaque(); const grantId = opaque(); const expiresAt = Date.now() + MONTH;
      this.store.transaction(() => {
        this.allowedIdentity(identity, true);
        const grant: Grant = { sheetConsent: pending.sheetConsent === true && canWriteSheets(tokens), id: grantId, clientId: pending.clientId, resource: pending.resource, scopes: pending.scopes, identity, tokens, expiresAt };
        this.store.set('grants', grantId, grant, expiresAt);
        const authorizationCode: Code = { grantId, clientId: pending.clientId, redirectUri: pending.redirectUri, resource: pending.resource, codeChallenge: pending.codeChallenge, scopes: pending.scopes };
        this.store.set('codes', ownCode, authorizationCode, Date.now() + 2 * MINUTE);
      });
      res.redirect(302, this.clientRedirect(pending, { code: ownCode }));
    } catch (error) {
      if (verified) {
        this.headers(res);
        res.redirect(302, this.clientRedirect(verified, { error: 'access_denied' }));
      } else this.browserError(res, error);
    }
  }

  private code(client: OAuthClientInformationFull, code: string) {
    const value = this.store.get<Code>('codes', code);
    if (!value || value.clientId !== client.client_id) throw new InvalidGrantError('Authorization code is invalid');
    return value;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    return this.code(client, authorizationCode).codeChallenge;
  }

  private grant(id: string, clientId: string, resource: string) {
    const grant = this.store.get<Grant>('grants', id);
    if (!grant || grant.id !== id || grant.clientId !== clientId || grant.resource !== resource || grant.expiresAt <= Date.now()) throw new InvalidGrantError('User grant is invalid or revoked');
    this.allowedIdentity(grant.identity, false);
    return grant;
  }

  private issue(grant: Grant, scopes: string[]): OAuthTokens {
    const access = opaque(); const refresh = opaque(); const expiresAt = Math.min(Date.now() + ACCESS_TOKEN_TTL, grant.expiresAt);
    const record: Token = { grantId: grant.id, clientId: grant.clientId, resource: grant.resource, scopes, expiresAt };
    this.store.set('access', access, record, expiresAt);
    this.store.set('refresh', refresh, { ...record, expiresAt: grant.expiresAt }, grant.expiresAt);
    return { access_token: access, token_type: 'Bearer', expires_in: Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)), scope: scopes.join(' '), refresh_token: refresh };
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string, codeVerifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    return this.store.transaction(() => {
      const code = this.code(client, authorizationCode);
      if (redirectUri !== code.redirectUri) throw new InvalidGrantError('Redirect URI does not match authorization');
      this.requireTokenResource(resource, code.resource);
      // The SDK normally validates S256 before entering this method and passes undefined.
      if (codeVerifier !== undefined && (!/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier) || !equalHash(codeVerifier, code.codeChallenge))) throw new InvalidGrantError('PKCE verifier is invalid');
      const grant = this.grant(code.grantId, client.client_id, code.resource);
      if (!this.store.take<Code>('codes', authorizationCode)) throw new InvalidGrantError('Authorization code is already used');
      return this.issue(grant, code.scopes);
    });
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    let reused = false;
    const result = this.store.transaction(() => {
      const token = this.store.get<Token>('refresh', refreshToken);
      if (!token) {
        const spent = this.store.get<Token>('spent-refresh', refreshToken);
        if (spent?.clientId === client.client_id) {
          this.requireTokenResource(resource, spent.resource);
          this.store.delete('grants', spent.grantId);
          reused = true;
          return;
        }
        throw new InvalidGrantError('Refresh token is invalid');
      }
      if (token.clientId !== client.client_id) throw new InvalidGrantError('Refresh token is invalid');
      this.requireTokenResource(resource, token.resource);
      const narrowed = scopes === undefined ? token.scopes : this.scopes(scopes, token.scopes, false);
      const grant = this.grant(token.grantId, client.client_id, token.resource);
      if (!this.store.take<Token>('refresh', refreshToken)) throw new InvalidGrantError('Refresh token is already used');
      this.store.set('spent-refresh', refreshToken, token, token.expiresAt);
      grant.expiresAt = Date.now() + MONTH;
      this.store.set('grants', grant.id, grant, grant.expiresAt);
      return this.issue(grant, narrowed);
    });
    // Throw only after the family revocation has committed; throwing inside would roll it back.
    if (reused) throw new InvalidGrantError('Refresh token reuse detected; the user grant is revoked');
    return result!;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    try {
      const record = this.store.get<Token>('access', token);
      if (!record || record.expiresAt <= Date.now() || record.resource !== this.config.resourceUrl.href) throw new InvalidTokenError('Access token is invalid');
      const grant = this.grant(record.grantId, record.clientId, record.resource);
      if (record.scopes.some(scope => !grant.scopes.includes(scope))) throw new InvalidTokenError('Access token scope is invalid');
      return { token, clientId: record.clientId, scopes: [...record.scopes], expiresAt: Math.floor(record.expiresAt / 1000), resource: new URL(record.resource),
        extra: { grantId: grant.id, user: grant.identity.openId, tenant: grant.identity.tenantKey,
          ...(record.scopes.includes(WRITE_SCOPE) && grant.sheetConsent && canWriteSheets(grant.tokens) ? { sheetWrite: true } : {}) } };
    } catch { throw new InvalidTokenError('Access token is invalid or revoked'); }
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    this.store.transaction(() => {
      const token = this.store.get<Token>('access', request.token) ?? this.store.get<Token>('refresh', request.token);
      if (!token || token.clientId !== client.client_id) return;
      this.store.delete('grants', token.grantId);
      this.store.delete('access', request.token); this.store.delete('refresh', request.token);
    });
  }

  private async locked<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const result = previous.catch(() => {}).then(operation);
    this.locks.set(id, result);
    try { return await result; }
    finally { if (this.locks.get(id) === result) this.locks.delete(id); }
  }

  private async userTokens(auth: AuthInfo, requiredScope: 'docs:read' | 'docs:write', rejectedAccess?: string) {
    const actual = await this.verifyAccessToken(auth.token);
    if (actual.clientId !== auth.clientId || auth.resource?.href !== this.config.resourceUrl.href || !actual.scopes.includes(READ_SCOPE)
      || actual.extra?.grantId !== auth.extra?.grantId || actual.extra?.user !== auth.extra?.user || actual.extra?.tenant !== auth.extra?.tenant) throw new InvalidTokenError('User grant binding is invalid');
    if (!actual.scopes.includes(requiredScope)) throw new InvalidScopeError('This operation requires a separate docs:read docs:write authorization');
    const grant = this.grant(String(actual.extra!.grantId), actual.clientId, actual.resource!.href);
    this.validateLarkScopes(grant.tokens, actual.scopes);
    const rejected = rejectedAccess !== undefined && grant.tokens.accessToken === rejectedAccess;
    if (!rejected && grant.tokens.expiresAt > Date.now() + MINUTE) return grant.tokens;
    if (!grant.tokens.refreshToken || (grant.tokens.refreshExpiresAt !== undefined && grant.tokens.refreshExpiresAt <= Date.now())) {
      this.store.delete('grants', grant.id); throw new InvalidTokenError('User must authorize again');
    }
    try {
      const refreshed = await this.lark.refreshTokens(grant.tokens);
      // Omitted scope on refresh means unchanged upstream permissions, not a
      // reason to forget a previously explicit scope restriction.
      if (refreshed.scopes === undefined && grant.tokens.scopes !== undefined) refreshed.scopes = [...grant.tokens.scopes];
      this.validateLarkTokens(refreshed, grant.scopes);
      const identity = await this.lark.identity(refreshed);
      if (identity.openId !== grant.identity.openId || identity.tenantKey !== grant.identity.tenantKey) throw new AccessDeniedError('Refreshed user identity changed');
      this.allowedIdentity(identity, false);
      // Revocation may have happened while the upstream request was in flight.
      const current = this.grant(grant.id, grant.clientId, grant.resource);
      current.tokens = refreshed;
      this.store.set('grants', current.id, current, current.expiresAt);
      return refreshed;
    } catch {
      this.store.delete('grants', grant.id);
      throw new InvalidTokenError('User authorization could not be refreshed; authorize again');
    }
  }

  async withLarkToken<T>(auth: AuthInfo, operation: (tokens: LarkTokens) => Promise<T>, options: { requiredScope?: 'docs:read' | 'docs:write'; retryUnauthorized?: boolean; sheetWrite?: boolean } = {}): Promise<T> {
    const actual = await this.verifyAccessToken(auth.token);
    const id = String(actual.extra!.grantId);
    if (options.sheetWrite && actual.extra?.sheetWrite !== true) throw new InvalidScopeError('Sheet editing requires renewed write consent');
    const requiredScope = options.sheetWrite ? WRITE_SCOPE : options.requiredScope ?? READ_SCOPE;
    const tokens = await this.locked(id, () => this.userTokens(auth, requiredScope));
    if (options.sheetWrite && !canWriteSheets(tokens)) throw new InvalidScopeError('Sheet write permission missing');
    try { return await operation(tokens); }
    catch (error) {
      // A write may have reached Lark even when its response is lost. Never replay it,
      // including an unauthorized response; refresh is allowed only before dispatch.
      if (requiredScope === WRITE_SCOPE || options.retryUnauthorized === false
        || !(error && typeof error === 'object' && 'kind' in error && error.kind === 'unauthorized')) throw error;
      const refreshed = await this.locked(id, () => this.userTokens(auth, requiredScope, tokens.accessToken));
      return operation(refreshed);
    }
  }
}
