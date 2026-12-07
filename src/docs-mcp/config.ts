import 'dotenv/config';
import { config as loadEnv } from 'dotenv';
import { lstat, readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import type { DocsServiceConfig } from './types.ts';

loadEnv({ path: '.env.prod', quiet: true });
const DEFAULT_CLIENT_ORIGINS = ['https://claude.ai', 'https://chatgpt.com', 'https://cursor.com', 'https://vscode.dev'];
const list = (value = '') => value.split(',').map(item => item.trim()).filter(Boolean);

function origins(value: string | undefined, metadata = true) {
  return new Set((value === undefined ? DEFAULT_CLIENT_ORIGINS : list(value)).map(item => {
    const url = new URL(item);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(loopback && !metadata && url.protocol === 'http:')) || url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || (metadata && (loopback || isIP(url.hostname.replace(/^\[|\]$/g, ''))))) throw new Error('DocsClientOriginInvalid');
    return url.origin;
  }));
}

export type DocsRuntimeConfig = DocsServiceConfig & { awsRegion?: string; secretId: string };
export async function readDocsConfig(env = process.env): Promise<DocsRuntimeConfig> {
  const publicUrl = new URL(env.DOCS_MCP_PUBLIC_URL || 'https://mcp.yoroll.io');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname);
  if ((publicUrl.protocol !== 'https:' && !(local && publicUrl.protocol === 'http:')) || publicUrl.pathname !== '/' || publicUrl.username || publicUrl.password || publicUrl.search || publicUrl.hash) throw new Error('DocsPublicUrlInvalid');
  const resourcePath = env.DOCS_MCP_PATH || '/lark/mcp';
  if (!/^\/[a-zA-Z0-9/_-]{1,255}$/.test(resourcePath) || resourcePath.includes('//') || resourcePath.endsWith('/') || ['/authorize', '/token', '/register', '/revoke', '/consent', '/healthz', '/lark', '/lark/callback'].includes(resourcePath)) throw new Error('DocsResourcePathInvalid');
  const resourceUrl = new URL(resourcePath, publicUrl);
  const port = Number(env.DOCS_MCP_PORT ?? 9176);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DocsPortInvalid');
  const host = env.DOCS_MCP_HOST || '127.0.0.1';
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('DocsHostMustBeLoopback');
  const domain = env.LARK_DOMAIN || 'lark';
  if (domain !== 'lark' && domain !== 'feishu') throw new Error('DocsLarkDomainInvalid');
  if (env.DOCS_MCP_ENCRYPTION_KEY_FILE) {
    const info = await lstat(env.DOCS_MCP_ENCRYPTION_KEY_FILE);
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o007)) throw new Error('DocsEncryptionKeyFileNotPrivate');
  }
  const keyText = env.DOCS_MCP_ENCRYPTION_KEY_FILE
    ? (await readFile(env.DOCS_MCP_ENCRYPTION_KEY_FILE, 'utf8')).trim()
    : env.DOCS_MCP_ENCRYPTION_KEY?.trim();
  if (!keyText || !/^[A-Za-z0-9+/]{43}=$/.test(keyText)) throw new Error('DocsEncryptionKeyRequired');
  const encryptionKey = Buffer.from(keyText, 'base64');
  if (encryptionKey.length !== 32 || encryptionKey.toString('base64') !== keyText) throw new Error('DocsEncryptionKeyInvalid');
  const allowedTenantKeys = new Set(list(env.DOCS_MCP_ALLOWED_TENANTS));
  const bootstrapOpenIds = new Set(list(env.DOCS_MCP_BOOTSTRAP_OPEN_IDS));
  if (!allowedTenantKeys.size && !bootstrapOpenIds.size) throw new Error('DocsTeamAuthorizationRequired');
  if ([...allowedTenantKeys].some(value => !/^[A-Za-z0-9_-]{1,128}$/.test(value)) || [...bootstrapOpenIds].some(value => !/^ou_[A-Za-z0-9_-]+$/.test(value))) throw new Error('DocsTeamAuthorizationInvalid');
  return {
    publicUrl, resourceUrl, port, host, domain, encryptionKey,
    statePath: resolve(env.DOCS_MCP_STATE_PATH || '.data/docs-mcp/auth.sqlite'),
    allowedTenantKeys, bootstrapOpenIds,
    allowedRedirectOrigins: origins(env.DOCS_MCP_REDIRECT_ORIGINS, false),
    allowedMetadataOrigins: origins(env.DOCS_MCP_METADATA_ORIGINS),
    awsRegion: env.AWS_REGION || env.AWS_DEFAULT_REGION,
    secretId: env.AWS_SECRET_ID || 'simple-codex',
  };
}
