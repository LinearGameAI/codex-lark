#!/usr/bin/env node
// Release-only smoke: synthetic in-memory grants, never real user credentials.
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

async function main() {
  const { DocsOAuthProvider } = await import(pathToFileURL(resolve('dist/docs-mcp/auth.js')).href);
  let records = new Map();
  const key = (namespace, id) => `${namespace}\0${id}`;
  const store = {
    get(namespace, id) {
      const entry = records.get(key(namespace, id));
      if (!entry || (entry.expiresAt !== undefined && entry.expiresAt <= Date.now())) return undefined;
      return structuredClone(entry.value);
    },
    set(namespace, id, value, expiresAt) {
      records.set(key(namespace, id), { value: structuredClone(value), expiresAt });
    },
    delete(namespace, id) { records.delete(key(namespace, id)); },
    take(namespace, id) { const value = this.get(namespace, id); this.delete(namespace, id); return value; },
    transaction(operation) {
      const snapshot = structuredClone(records);
      try { return operation(); } catch (error) { records = snapshot; throw error; }
    },
  };
  const resourceUrl = new URL('https://release-smoke.invalid/lark/mcp');
  const config = {
    publicUrl: new URL('https://release-smoke.invalid/'), resourceUrl,
    allowedMetadataOrigins: new Set(), allowedRedirectOrigins: new Set(),
    allowedTenantKeys: new Set(['release-smoke-team']), bootstrapOpenIds: new Set(),
  };
  const unexpected = () => { throw new Error('Unexpected upstream call'); };
  const provider = new DocsOAuthProvider(config, store, {
    authorizationUrl: unexpected, exchangeCode: unexpected, refreshTokens: unexpected,
    identity: unexpected, readDocument: unexpected, createDocument: unexpected,
    getDocumentBlocks: unexpected, appendDocument: unexpected, updateDocumentBlock: unexpected,
  });
  const client = await provider.clientsStore.registerClient({
    redirect_uris: ['http://127.0.0.1:33418/'], token_endpoint_auth_method: 'none',
  });
  const now = Date.now();
  const scopes = ['docs:read', 'docs:write'];
  const verifier = 'v'.repeat(43);
  const grant = {
    id: 'synthetic-release-grant', clientId: client.client_id, resource: resourceUrl.href,
    identity: { openId: 'ou_release_smoke', tenantKey: 'release-smoke-team' }, scopes,
    tokens: { accessToken: 'synthetic-upstream-token', expiresAt: now + 3_600_000 },
    expiresAt: now + 30 * 86_400_000,
  };
  store.set('grants', grant.id, grant, grant.expiresAt);
  store.set('codes', 'synthetic-release-code', {
    grantId: grant.id, clientId: client.client_id, redirectUri: client.redirect_uris[0],
    resource: resourceUrl.href, codeChallenge: createHash('sha256').update(verifier).digest('base64url'), scopes,
  }, now + 120_000);
  const issued = await provider.exchangeAuthorizationCode(client, 'synthetic-release-code', verifier, client.redirect_uris[0], resourceUrl);
  const checkAccess = async token => {
    if (token.expires_in < 86_399 || token.expires_in > 86_400) throw new Error('Unexpected access lifetime');
    const actual = await provider.verifyAccessToken(token.access_token);
    if (actual.clientId !== client.client_id || actual.resource?.href !== resourceUrl.href
      || actual.extra?.user !== grant.identity.openId || actual.scopes.join(' ') !== scopes.join(' ')) throw new Error('Unexpected token binding');
  };
  await checkAccess(issued);
  const refreshed = await provider.exchangeRefreshToken(client, issued.refresh_token, undefined, resourceUrl);
  await checkAccess(refreshed);
  const refreshRecord = store.get('refresh', refreshed.refresh_token);
  if (!refreshRecord || Math.abs(refreshRecord.expiresAt - (Date.now() + 30 * 86_400_000)) > 2_000
    || refreshed.refresh_token === issued.refresh_token || store.get('refresh', issued.refresh_token)
    || store.get('codes', 'synthetic-release-code')) throw new Error('Unexpected refresh lifecycle');
  await provider.revokeToken(client, { token: refreshed.refresh_token });
  for (const token of [issued.access_token, refreshed.access_token]) {
    let rejected = false;
    try { await provider.verifyAccessToken(token); } catch { rejected = true; }
    if (!rejected) throw new Error('Revocation did not invalidate grant');
  }
  console.log(JSON.stringify({ status: 'ok', accessTokenTtlSeconds: 86_400, refreshTokenTtlDays: 30, realUserCredentialsUsed: false }));
}

main().catch(() => {
  // Deliberately omit raw SDK errors, causes and response objects.
  console.error('docs-deploy-smoke: failed');
  process.exitCode = 1;
});
