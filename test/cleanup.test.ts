import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cleanupTasks } from '../src/cleanup.ts';
import { State } from '../src/state.ts';
import { GitWorkspaces } from '../src/workspaces.ts';
import type { TaskRecord } from '../src/tasks.ts';

const exec = promisify(execFile);
const now = Date.UTC(2026, 11, 7);
const old = now - 8 * 86_400_000;
async function git(cwd: string, ...args: string[]) { return (await exec('git', ['-C', cwd, ...args])).stdout.trim(); }
async function exists(path: string) { return access(path).then(() => true, () => false); }
async function file(path: string, content = 'disposable\n') { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, content); }

async function fixture(t: TestContext) {
  const temporary = await mkdtemp(join(tmpdir(), 'codex-cleanup-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const dir = await realpath(temporary);
  const base = join(dir, 'repo'); const root = join(dir, 'tasks');
  await mkdir(base); await mkdir(root);
  await git(base, 'init', '-q'); await git(base, 'config', 'user.name', 'Cleanup test'); await git(base, 'config', 'user.email', 'cleanup@example.com');
  await file(join(base, 'source.txt'), 'source\n');
  await file(join(base, '.gitignore'), 'node_modules/\ndist/\nbuild/\ncoverage/\n.next/\n.nuxt/\n.turbo/\n.env\n.env.*\nprivate/\n');
  await git(base, 'add', '.'); await git(base, 'commit', '-qm', 'initial');
  const state = new State(join(dir, 'state.json'));
  const manager = new GitWorkspaces(base, root);
  const options = { workspace: base, worktreeRoot: root, retentionDays: 7 };
  async function task(id = 't11111111') {
    const record: TaskRecord = { id, ownerKey: 'owner', title: 'test', prompt: 'test', phase: 'completed', createdAt: old, updatedAt: old, queuedAt: old, messageId: 'om_test', messageIds: [] };
    Object.assign(record, await manager.prepare(record)); state.data.tasks[id] = record;
    return record as TaskRecord & { workspace: string; branch: string };
  }
  const clean = (protectedIds = new Set<string>()) => cleanupTasks(state, options, protectedIds, now);
  return { dir, base, root, state, options, task, clean };
}

test('清除过期可恢复产物和已合并工作树，保留分支及持久化任务历史', async t => {
  const f = await fixture(t); const task = await f.task();
  await file(join(task.workspace, 'node_modules', 'package', 'index.js'));
  await file(join(task.workspace, 'packages', 'client', 'dist', 'bundle.js'));
  // Dependency links may be unlinked, but their external targets must not be traversed.
  const outside = join(f.dir, 'external'); await file(join(outside, 'keep.txt'), 'keep\n');
  await symlink(outside, join(task.workspace, 'node_modules', 'linked'));
  const report = await f.clean();
  assert.deepEqual(report.removedWorkspaces, [task.workspace]);
  assert.equal(report.removedArtifacts.length, 2); assert.equal(report.failed, 0);
  assert.equal(await exists(task.workspace), false);
  assert.equal(await readFile(join(outside, 'keep.txt'), 'utf8'), 'keep\n');
  assert.equal(await git(f.base, 'branch', '--list', task.branch), task.branch);
  const restored = new State(f.state.path); await restored.load();
  assert.equal(restored.data.tasks[task.id]!.workspaceCleanedAt, now);
  assert.equal(restored.data.tasks[task.id]!.workspace, task.workspace);
  assert.equal((await f.clean()).failed, 0);
});

test('未知忽略文件和环境文件不删除，工作树只移除白名单产物', async t => {
  const f = await fixture(t); const task = await f.task();
  await file(join(task.workspace, '.env'), 'SECRET=keep\n');
  await file(join(task.workspace, 'private', 'credentials'), 'keep\n');
  await file(join(task.workspace, 'coverage', 'index.html'));
  const report = await f.clean();
  assert.equal(report.removedWorkspaces.length, 0); assert.equal(report.removedArtifacts.length, 1);
  assert.equal(await readFile(join(task.workspace, '.env'), 'utf8'), 'SECRET=keep\n');
  assert.equal(await readFile(join(task.workspace, 'private', 'credentials'), 'utf8'), 'keep\n');
  assert.equal(task.workspaceCleanedAt, undefined);
});

for (const mode of ['tracked', 'untracked', 'unmerged'] as const) {
  test(`保留 ${mode} 代码，仅删除过期依赖`, async t => {
    const f = await fixture(t); const task = await f.task();
    const source = mode === 'untracked' ? 'new-source.txt' : 'source.txt';
    await file(join(task.workspace, source), 'keep changes\n');
    if (mode === 'unmerged') { await git(task.workspace, 'add', source); await git(task.workspace, 'commit', '-qm', 'task changes'); }
    await file(join(task.workspace, 'node_modules', 'package', 'index.js'));
    const report = await f.clean();
    assert.equal(report.removedWorkspaces.length, 0); assert.equal(report.removedArtifacts.length, 1);
    assert.equal(await readFile(join(task.workspace, source), 'utf8'), 'keep changes\n');
    assert.equal(report.failed, 0);
  });
}

for (const mode of ['recent-shared', 'current-predecessor', 'queued-predecessor', 'active', 'running'] as const) {
  test(`不删除 ${mode} 仍会使用的共享目录或产物`, async t => {
    const f = await fixture(t); const original = await f.task();
    const shared: TaskRecord = { ...original, id: 't22222222' };
    f.state.data.tasks[shared.id] = shared;
    const active = new Set<string>();
    if (mode === 'recent-shared') shared.updatedAt = now;
    else if (mode === 'active') active.add(shared.id);
    else if (mode === 'running') shared.phase = 'running';
    else {
      delete shared.workspace; delete shared.branch;
      shared.previousTaskId = original.id;
      if (mode === 'current-predecessor') f.state.data.current.owner = shared.id;
      else shared.phase = 'queued';
    }
    await file(join(original.workspace, 'dist', 'bundle.js'));
    const report = await f.clean(active);
    assert.equal(report.removedWorkspaces.length, 0); assert.equal(report.removedArtifacts.length, 0);
    assert.equal(await exists(join(original.workspace, 'dist', 'bundle.js')), true);
  });
}

test('共享目录所有引用均过期时统一标记为已清理', async t => {
  const f = await fixture(t); const original = await f.task();
  const shared: TaskRecord = { ...original, id: 't22222222' }; f.state.data.tasks[shared.id] = shared;
  const report = await f.clean();
  assert.equal(report.removedWorkspaces.length, 1);
  assert.equal(original.workspaceCleanedAt, now); assert.equal(shared.workspaceCleanedAt, now);
});

test('白名单中包含受跟踪文件或嵌套 Git、环境文件时整个目录保留', async t => {
  const f = await fixture(t); const task = await f.task();
  await file(join(task.workspace, 'dist', 'tracked.js'), 'keep tracked\n');
  await git(task.workspace, 'add', '-f', 'dist/tracked.js');
  await file(join(task.workspace, 'dist', 'cached.js'));
  await file(join(task.workspace, 'node_modules', 'nested', '.git', 'config'), 'keep git\n');
  await file(join(task.workspace, 'build', '.env.production'), 'SECRET=keep\n');
  const report = await f.clean();
  assert.equal(report.removedWorkspaces.length, 0); assert.equal(report.removedArtifacts.length, 0);
  assert.equal(await exists(join(task.workspace, 'dist', 'cached.js')), true);
  assert.equal(await exists(join(task.workspace, 'node_modules', 'nested', '.git', 'config')), true);
  assert.equal(await exists(join(task.workspace, 'build', '.env.production')), true);
});

test('不跨符号链接删除产物，且不清理嵌套仓库', async t => {
  const f = await fixture(t); const task = await f.task();
  const outside = join(f.dir, 'outside'); await file(join(outside, 'dist', 'keep.js'), 'keep\n');
  await symlink(join(outside, 'dist'), join(task.workspace, 'dist'));
  await symlink(outside, join(task.workspace, 'linked'));
  await file(join(task.workspace, 'nested', '.git', 'config'), 'keep git\n');
  await file(join(task.workspace, 'nested', 'build', 'keep.js'), 'keep\n');
  const report = await f.clean();
  assert.equal(report.removedArtifacts.length, 0); assert.equal(report.removedWorkspaces.length, 0);
  assert.equal(await readFile(join(outside, 'dist', 'keep.js'), 'utf8'), 'keep\n');
  assert.equal(await exists(join(task.workspace, 'nested', 'build', 'keep.js')), true);
});

test('主仓库、根目录之外、未引用孤儿工作树和分支不匹配的目录不处理', async t => {
  const f = await fixture(t); const original = await f.task();
  original.branch = 'some-other-branch';
  const baseRecord: TaskRecord = { ...original, id: 't22222222', workspace: f.base };
  f.state.data.tasks[baseRecord.id] = baseRecord;
  const outsidePath = join(f.dir, 't33333333');
  await git(f.base, 'worktree', 'add', '-b', 'codex/task-t33333333', outsidePath);
  f.state.data.tasks.t33333333 = { ...original, id: 't33333333', workspace: outsidePath, branch: 'codex/task-t33333333' };
  const orphan = join(f.root, 't44444444'); await git(f.base, 'worktree', 'add', '-b', 'codex/task-t44444444', orphan);
  await file(join(original.workspace, 'dist', 'keep.js'));
  await file(join(f.base, 'dist', 'keep.js'));
  await file(join(outsidePath, 'dist', 'keep.js'));
  await file(join(orphan, 'dist', 'keep.js'));
  const report = await f.clean();
  assert.equal(report.removedWorkspaces.length, 0); assert.equal(report.removedArtifacts.length, 0);
  assert.equal(await exists(orphan), true);
});

test('工作树路径为符号链接、或 Git 注册锁定时不处理', async t => {
  const f = await fixture(t); const task = await f.task();
  await file(join(task.workspace, 'dist', 'keep.js'));
  const link = join(f.root, 't22222222'); await symlink(task.workspace, link);
  task.workspace = link;
  assert.equal((await f.clean()).removedArtifacts.length, 0);
  task.workspace = join(f.root, 't11111111');
  await git(f.base, 'worktree', 'lock', task.workspace);
  assert.equal((await f.clean()).removedArtifacts.length, 0);
  assert.equal(await exists(join(task.workspace, 'dist', 'keep.js')), true);
});

test('单个目录检查失败时继续处理其他目录；状态损坏则拒绝整个清理', async t => {
  const f = await fixture(t); const missing = await f.task(); const valid = await f.task('t22222222');
  missing.workspace = join(f.root, 'missing');
  const report = await f.clean();
  assert.equal(report.failed, 1); assert.deepEqual(report.removedWorkspaces, [valid.workspace]);
  const another = await f.task('t33333333');
  f.state.data.tasks.broken = null as unknown as TaskRecord;
  await assert.rejects(f.clean(), /InvalidCleanupTask/);
  assert.equal(await exists(another.workspace), true);
});

test('Git 路径含通配字符时仍以字面路径检查受跟踪文件', async t => {
  const f = await fixture(t); const task = await f.task();
  const tracked = join(task.workspace, 'pkg[1]', 'dist', 'source.js');
  await file(tracked, 'keep tracked\n');
  await git(task.workspace, 'add', '-f', '--', ':(literal)pkg[1]/dist/source.js');
  const report = await f.clean();
  assert.equal(report.removedArtifacts.length, 0);
  assert.equal(await readFile(tracked, 'utf8'), 'keep tracked\n');
});

test('清理拒绝超出上限的保留期和不安全时间值', async t => {
  const f = await fixture(t);
  await assert.rejects(cleanupTasks(f.state, { ...f.options, retentionDays: 3651 }, new Set(), now), /InvalidCleanupOptions/);
  await assert.rejects(cleanupTasks(f.state, f.options, new Set(), Number.MAX_SAFE_INTEGER + 1), /InvalidCleanupOptions/);
});

test('保护白名单产物内的 bare 仓库，且不进入普通目录中的 bare 仓库清理', async t => {
  const f = await fixture(t); const task = await f.task();
  const nested = join(task.workspace, 'build', 'backup.git');
  await mkdir(join(task.workspace, 'build'));
  await git(task.workspace, 'clone', '--bare', f.base, nested);
  const ordinary = join(task.workspace, 'archive.git');
  await git(task.workspace, 'init', '--bare', ordinary);
  await file(join(ordinary, 'build', 'keep.txt'), 'repository data\n');
  const report = await f.clean();
  assert.equal(report.removedArtifacts.length, 0); assert.equal(report.removedWorkspaces.length, 0);
  assert.equal(await git(nested, 'rev-parse', 'HEAD'), await git(f.base, 'rev-parse', 'HEAD'));
  assert.equal(await readFile(join(ordinary, 'build', 'keep.txt'), 'utf8'), 'repository data\n');
});

for (const flag of ['assume-unchanged', 'skip-worktree'] as const) {
  test(`保留被 ${flag} 索引标记隐藏的未提交源码修改`, async t => {
    const f = await fixture(t); const task = await f.task();
    await git(task.workspace, 'update-index', `--${flag}`, 'source.txt');
    await file(join(task.workspace, 'source.txt'), 'keep hidden changes\n');
    assert.equal(await git(task.workspace, 'status', '--porcelain=v1'), '');
    await file(join(task.workspace, 'node_modules', 'package', 'index.js'));
    const report = await f.clean();
    assert.equal(report.removedWorkspaces.length, 0);
    assert.equal(report.removedArtifacts.length, 1);
    assert.equal(report.failed, 0);
    assert.equal(await readFile(join(task.workspace, 'source.txt'), 'utf8'), 'keep hidden changes\n');
    assert.equal(task.workspaceCleanedAt, undefined);
  });
}
