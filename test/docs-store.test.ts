import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { DocsStore } from '../src/docs-mcp/store.ts';

async function fixture(t: TestContext) {
  const temporary = await mkdtemp(join(tmpdir(), 'codex-docs-store-'));
  const directory = await realpath(temporary);
  const path = join(directory, 'private', 'oauth.sqlite');
  const key = randomBytes(32);
  const opened: DocsStore[] = [];
  const open = (storeKey = key) => { const store = new DocsStore(path, storeKey); opened.push(store); return store; };
  t.after(async () => { for (const store of opened) store.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, path, key, open };
}

test('文档 OAuth 值加密落盘、键哈希且重启后恢复，不修改调用者密钥', async t => {
  const f = await fixture(t); const keyCopy = Buffer.from(f.key);
  const store = f.open();
  const token = 'opaque-token-only-for-persistence-test';
  const value = { accessToken: 'upstream-user-secret-only-for-test', identity: { openId: 'user-one' } };
  store.set('tokens', token, value, Date.now() + 60_000);
  const database = new DatabaseSync(f.path);
  try {
    const row = database.prepare('SELECT key_hash, value FROM docs_kv WHERE namespace = ?').get('tokens');
    assert.equal(row?.key_hash, createHash('sha256').update(token).digest('hex'));
    assert.ok(row?.value instanceof Uint8Array);
    assert.equal(Buffer.from(row!.value as Uint8Array).includes(Buffer.from(value.accessToken)), false);
  } finally { database.close(); }
  for (const file of [f.path, `${f.path}-wal`]) {
    const bytes = await readFile(file);
    assert.equal(bytes.includes(Buffer.from(token)), false);
    assert.equal(bytes.includes(Buffer.from(value.accessToken)), false);
  }
  store.close(); assert.deepEqual(f.key, keyCopy);
  const restored = f.open(); assert.deepEqual(restored.get('tokens', token), value);
});

test('密钥错误时拒绝打开且不删除现有数据，即使数据库没有用户记录也验证密钥', async t => {
  const f = await fixture(t); const first = f.open();
  first.close();
  assert.throws(() => f.open(randomBytes(32)), /DocsStoreUnavailable/);
  const correct = f.open(); correct.set('grants', 'grant', { user: 'one' }); correct.close();
  assert.throws(() => f.open(randomBytes(32)), /DocsStoreUnavailable/);
  assert.deepEqual(f.open().get('grants', 'grant'), { user: 'one' });
});

test('过期数据不可读取或消费，take仅消费一次且命名空间互相隔离', async t => {
  const f = await fixture(t); const first = f.open(); const second = f.open();
  const future = Date.now() + 60_000;
  first.set('authorization-code', 'same-key', { kind: 'code' }, future);
  first.set('refresh-token', 'same-key', { kind: 'refresh' }, future);
  assert.deepEqual(first.take('authorization-code', 'same-key'), { kind: 'code' });
  assert.equal(second.take('authorization-code', 'same-key'), undefined);
  assert.deepEqual(second.get('refresh-token', 'same-key'), { kind: 'refresh' });
  first.set('expired', 'get', { hidden: true }, Date.now() - 1);
  first.set('expired', 'take', { hidden: true }, Date.now() - 1);
  assert.equal(second.get('expired', 'get'), undefined); assert.equal(second.take('expired', 'take'), undefined);
  first.set('expired', 'cleanup', { hidden: true }, Date.now() - 1);
  assert.equal(first.cleanupExpired(), 1);
  assert.equal(first.cleanupExpired(future), 1);
  first.delete('refresh-token', 'missing'); first.delete('refresh-token', 'same-key');
});

test('AES-GCM绑定命名空间与键，密文篡改和搬移时失败且take不会消耗损坏记录', async t => {
  const f = await fixture(t); const store = f.open();
  store.set('tokens', 'one', { value: 'one' }); store.set('tokens', 'two', { value: 'two' });
  const database = new DatabaseSync(f.path);
  try {
    const one = createHash('sha256').update('one').digest('hex');
    const two = createHash('sha256').update('two').digest('hex');
    const encrypted = database.prepare('SELECT value FROM docs_kv WHERE namespace = ? AND key_hash = ?').get('tokens', one)!.value as Uint8Array;
    database.prepare('UPDATE docs_kv SET value = ? WHERE namespace = ? AND key_hash = ?').run(encrypted, 'tokens', two);
    assert.throws(() => store.get('tokens', 'two'), /DocsStoreIntegrityError/);
    assert.throws(() => store.take('tokens', 'two'), /DocsStoreIntegrityError/);
    assert.ok(database.prepare('SELECT value FROM docs_kv WHERE namespace = ? AND key_hash = ?').get('tokens', two));
    database.prepare('UPDATE docs_kv SET namespace = ? WHERE namespace = ? AND key_hash = ?').run('another-namespace', 'tokens', one);
    assert.throws(() => store.get('another-namespace', 'one'), /DocsStoreIntegrityError/);
  } finally { database.close(); }
});

test('同步事务和嵌套savepoint失败会回滚，不破坏其他已提交记录', async t => {
  const f = await fixture(t); const store = f.open();
  store.set('grants', 'existing', { keep: true });
  assert.throws(() => store.transaction(() => {
    store.take('grants', 'existing'); store.set('grants', 'new', { keep: false }); throw new Error('rollback');
  }), /rollback/);
  assert.deepEqual(store.get('grants', 'existing'), { keep: true }); assert.equal(store.get('grants', 'new'), undefined);
  store.transaction(() => {
    store.set('grants', 'outer', { keep: true });
    assert.throws(() => store.transaction(() => { store.set('grants', 'inner', {}); throw new Error('inner'); }), /inner/);
  });
  assert.deepEqual(store.get('grants', 'outer'), { keep: true }); assert.equal(store.get('grants', 'inner'), undefined);
});

test('数据库目录700、SQLite与WAL和SHM文件600，拒绝数据库和sidecar符号链接', async t => {
  const f = await fixture(t); const store = f.open(); store.set('test', 'key', { private: true });
  assert.equal((await lstat(join(f.directory, 'private'))).mode & 0o777, 0o700);
  for (const path of [f.path, `${f.path}-wal`, `${f.path}-shm`]) assert.equal((await lstat(path)).mode & 0o777, 0o600);
  store.close();
  const external = join(f.directory, 'outside'); await writeFile(external, 'do not change', { mode: 0o644 });
  await symlink(external, `${f.path}-wal`);
  assert.throws(() => f.open(), /DocsStoreUnavailable/);
  assert.equal(await readFile(external, 'utf8'), 'do not change');
  await rm(`${f.path}-wal`); await rm(f.path); await symlink(external, f.path);
  assert.throws(() => f.open(), /DocsStoreUnavailable/);
  assert.equal(await readFile(external, 'utf8'), 'do not change');
});

test('拒绝状态目录符号链接、不支持非持久内存库并校验有效期', async t => {
  const f = await fixture(t); const directoryLink = join(f.directory, 'linked');
  await symlink(f.directory, directoryLink);
  assert.throws(() => new DocsStore(join(directoryLink, 'linked.sqlite'), f.key), /DocsStoreUnavailable/);
  assert.throws(() => new DocsStore(join(directoryLink, 'new-child', 'linked.sqlite'), f.key), /DocsStoreUnavailable/);
  await assert.rejects(lstat(join(f.directory, 'new-child')), { code: 'ENOENT' });
  assert.throws(() => new DocsStore(':memory:', f.key), /InvalidDocsStoreConfiguration/);
  assert.throws(() => new DocsStore(f.path, Buffer.alloc(31)), /InvalidDocsStoreConfiguration/);
  const store = f.open();
  assert.throws(() => store.set('test', 'key', {}, NaN), /InvalidDocsStoreExpiry/);
  assert.throws(() => store.set('test', 'key', undefined), /InvalidDocsStoreValue/);
  store.close(); assert.throws(() => store.get('test', 'key'), /DocsStoreClosed/);
});
