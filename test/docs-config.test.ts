import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDocsConfig } from '../src/docs-mcp/config.ts';
const base = { DOCS_MCP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'), DOCS_MCP_BOOTSTRAP_OPEN_IDS: 'ou_test_admin' };

test('文档服务默认本机监听、独立MCP路径，启动必须有团队策略及加密密钥', async () => {
  const c = await readDocsConfig(base);
  assert.equal(c.host, '127.0.0.1'); assert.equal(c.port, 9176);
  assert.equal(c.resourceUrl.href, 'https://mcp.yoroll.io/lark/mcp');
  assert.deepEqual([...c.bootstrapOpenIds], ['ou_test_admin']);
  await assert.rejects(readDocsConfig({ DOCS_MCP_BOOTSTRAP_OPEN_IDS: 'ou_test_admin' }));
  await assert.rejects(readDocsConfig({ DOCS_MCP_ENCRYPTION_KEY: base.DOCS_MCP_ENCRYPTION_KEY }));
});

test('拒绝不安全公开URL、宽监听、端点冲突和元数据私网origin', async () => {
  for (const url of ['http://mcp.yoroll.io', 'https://user:password@mcp.yoroll.io', 'https://mcp.yoroll.io/path', 'https://mcp.yoroll.io/?q=token', 'https://mcp.yoroll.io/#fragment']) {
    await assert.rejects(readDocsConfig({ ...base, DOCS_MCP_PUBLIC_URL: url }));
  }
  for (const path of ['/token', '//evil', '/lark/callback', '/mcp/']) await assert.rejects(readDocsConfig({ ...base, DOCS_MCP_PATH: path }));
  await assert.rejects(readDocsConfig({ ...base, DOCS_MCP_HOST: '0.0.0.0' }));
  for (const origin of ['http://example.com', 'https://[::1]', 'https://localhost', 'https://127.0.0.1', 'https://example.com/path']) {
    await assert.rejects(readDocsConfig({ ...base, DOCS_MCP_METADATA_ORIGINS: origin }));
  }
});

test('加密key文件必须私有、不是symlink；显式租户可替代初始管理员', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'docs-config-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'storage.key');
  await writeFile(path, base.DOCS_MCP_ENCRYPTION_KEY, { mode: 0o600 });
  const config = await readDocsConfig({ DOCS_MCP_ENCRYPTION_KEY_FILE: path, DOCS_MCP_ALLOWED_TENANTS: 'tenant_team', LARK_DOMAIN: 'feishu' });
  assert.equal(config.domain, 'feishu'); assert.deepEqual([...config.allowedTenantKeys], ['tenant_team']);
  const link = join(directory, 'key-link'); await symlink(path, link);
  await assert.rejects(readDocsConfig({ ...base, DOCS_MCP_ENCRYPTION_KEY_FILE: link }));
  await chmod(path, 0o644);
  await assert.rejects(readDocsConfig({ ...base, DOCS_MCP_ENCRYPTION_KEY_FILE: path }));
});
