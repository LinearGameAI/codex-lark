import { createServer } from 'node:http';
import { readDocsConfig } from './config.ts';
import { DocsStore } from './store.ts';
import { LarkDocsClient } from './lark.ts';
import { createDocsApp } from './server.ts';
import { loadCredentials } from '../secrets.ts';

async function main() {
  process.umask(0o077);
  const config = await readDocsConfig();
  const credentials = await loadCredentials(config.secretId, config.awsRegion);
  const store = new DocsStore(config.statePath, config.encryptionKey);
  const lark = new LarkDocsClient({ ...credentials, domain: config.domain, redirectUri: new URL('/lark/callback', config.publicUrl).href });
  const { app } = createDocsApp(config, store, lark);
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000, maxHeaderSize: 16 * 1024 }, app);
  server.keepAliveTimeout = 5000;
  let stopping = false;
  const cleanup = setInterval(() => { try { store.cleanupExpired(); } catch { console.warn('文档授权状态维护失败。'); } }, 60 * 60 * 1000);
  cleanup.unref();
  const shutdown = () => {
    if (stopping) return;
    stopping = true; clearInterval(cleanup);
    server.close(() => { store.close(); });
  };
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
  server.on('error', () => { clearInterval(cleanup); store.close(); process.exitCode = 1; console.error('文档 MCP 监听失败，请检查本机监听配置。'); });
  server.listen(config.port, config.host, () => { console.log(`团队文档 MCP 已启动：${config.resourceUrl.href}；默认只读，写入需单独授权；凭据和内容不写入日志。`); });
}
main().catch(() => { console.error('文档 MCP 启动失败，请核对应用凭据、加密密钥和团队授权配置。'); process.exitCode = 1; });
