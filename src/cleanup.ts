import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, readdir, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { State } from './state.ts';
import type { TaskRecord } from './tasks.ts';
import { codexEnvironment } from './runner.ts';

export type CleanupOptions = { workspace: string; worktreeRoot: string; retentionDays: number };
export type CleanupReport = { removedWorkspaces: string[]; removedArtifacts: string[]; skipped: number; failed: number };
const exec = promisify(execFile);
const artifacts = new Set(['node_modules', 'dist', 'build', 'coverage', '.next', '.nuxt', '.turbo']);
const phases = new Set(['queued', 'running', 'completed', 'failed', 'cancelled', 'timeout', 'interrupted']);
const idPattern = /^t[a-f0-9]{8}$/;

async function git(cwd: string, ...args: string[]) {
  return (await exec('git', ['-C', cwd, ...args], {
    env: { ...codexEnvironment(), GIT_TERMINAL_PROMPT: '0' }, timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
  })).stdout;
}

async function gitCheck(cwd: string, ...args: string[]) {
  try { await git(cwd, ...args); return true; }
  catch (error) { if ((error as { code?: unknown }).code === 1) return false; throw error; }
}

function validateState(state: State) {
  const map = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value);
  if (!map(state.data) || !map(state.data.tasks) || !map(state.data.current) || !map(state.data.threads) || !map(state.data.seen)) throw new Error('InvalidCleanupState');
  for (const [id, task] of Object.entries(state.data.tasks)) {
    if (!map(task) || task.id !== id || !idPattern.test(id) || typeof task.ownerKey !== 'string' || !phases.has(task.phase)
      || !Number.isFinite(task.updatedAt) || task.updatedAt < 0
      || (task.workspace !== undefined && (typeof task.workspace !== 'string' || !isAbsolute(task.workspace)))
      || (task.branch !== undefined && typeof task.branch !== 'string')
      || (task.workspaceCleanedAt !== undefined && (!Number.isFinite(task.workspaceCleanedAt) || task.workspaceCleanedAt < 0))
      || (task.previousTaskId !== undefined && typeof task.previousTaskId !== 'string')) throw new Error('InvalidCleanupTask');
  }
  for (const id of Object.values(state.data.current)) {
    if (typeof id !== 'string' || !state.data.tasks[id]) throw new Error('InvalidCleanupCurrent');
  }
}

function protectedIds(state: State, active: ReadonlySet<string>) {
  const protectedTasks = new Set<string>();
  const roots = new Set([...active, ...Object.values(state.data.current), ...Object.values(state.data.tasks)
    .filter(task => task.phase === 'queued' || task.phase === 'running').map(task => task.id)]);
  for (const root of roots) {
    const first = state.data.tasks[root];
    if (!first) throw new Error('InvalidCleanupActive');
    const visited = new Set<string>();
    let task: TaskRecord | undefined = first;
    while (task && !visited.has(task.id)) {
      visited.add(task.id); protectedTasks.add(task.id);
      if (task.workspace || !task.previousTaskId) break;
      const previous: TaskRecord | undefined = state.data.tasks[task.previousTaskId];
      if (!previous || previous.ownerKey !== first.ownerKey) throw new Error('InvalidCleanupPreviousContext');
      task = previous;
    }
  }
  return protectedTasks;
}

function registrations(output: string) {
  const result = new Map<string, { branch?: string; locked: boolean }>();
  for (const block of output.split('\0\0')) {
    const fields = block.split('\0').filter(Boolean);
    if (!fields.length) continue;
    const directory = fields.find(field => field.startsWith('worktree '))?.slice(9);
    if (!directory || !isAbsolute(directory)) throw new Error('InvalidWorktreeRegistration');
    result.set(resolve(directory), { branch: fields.find(field => field.startsWith('branch '))?.slice(7), locked: fields.some(field => field === 'locked' || field.startsWith('locked ')) });
  }
  return result;
}

function hasGitMetadata(names: string[]): boolean {
  return names.includes('.git') || (names.includes('HEAD') && (names.includes('objects') || names.includes('commondir')));
}

// Do not follow links. A nested repository or environment file is never a disposable build artifact.
async function containsProtectedContent(directory: string): Promise<boolean> {
  const entries = await readdir(directory, { withFileTypes: true });
  // Bare repositories have no .git entry, but can contain irreplaceable commits.
  if (hasGitMetadata(entries.map(entry => entry.name))) return true;
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === '.env' || entry.name.startsWith('.env.')) return true;
    const path = join(directory, entry.name);
    const info = await lstat(path);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory() && await containsProtectedContent(path)) return true;
  }
  return false;
}

async function removeArtifacts(workspace: string, report: CleanupReport) {
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const path = join(directory, entry.name);
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      if (await realpath(path) !== path) throw new Error('CleanupPathChanged');
      if (artifacts.has(entry.name)) {
        const name = relative(workspace, path).split(sep).join('/');
        const ignored = await gitCheck(workspace, 'check-ignore', '--quiet', '--no-index', '--', name);
        if (ignored && !(await git(workspace, 'ls-files', '-z', '--', `:(literal)${name}`)).length && !await containsProtectedContent(path)) {
          // Recheck immediately before mutation. The caller prevents task starts/continuations during cleanup.
          if ((await lstat(path)).isSymbolicLink() || await realpath(path) !== path) throw new Error('CleanupPathChanged');
          await rm(path, { recursive: true, force: false });
          report.removedArtifacts.push(path);
          continue;
        }
        // An explicitly non-disposable artifact root must not be partially stripped.
        continue;
      }
      // Repositories inside ordinary source directories are boundaries, not task artifacts.
      const children = await readdir(path);
      if (hasGitMetadata(children)) continue;
      await visit(path);
    }
  }
  await visit(workspace);
}

/** Caller holds the bridge maintenance lock and prevents scheduler starts until this resolves. */
export async function cleanupTasks(state: State, options: CleanupOptions, protectedTaskIds: ReadonlySet<string>, now = Date.now()): Promise<CleanupReport> {
  validateState(state);
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isInteger(options.retentionDays) || options.retentionDays < 0 || options.retentionDays > 3650) throw new Error('InvalidCleanupOptions');
  const keep = protectedIds(state, protectedTaskIds);
  const report: CleanupReport = { removedWorkspaces: [], removedArtifacts: [], skipped: 0, failed: 0 };
  const base = await realpath(options.workspace);
  if (await realpath((await git(base, 'rev-parse', '--show-toplevel')).trim()) !== base) throw new Error('InvalidCleanupBase');
  let root: string;
  try {
    if ((await lstat(options.worktreeRoot)).isSymbolicLink()) throw new Error('InvalidCleanupRoot');
    root = await realpath(options.worktreeRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return report;
    throw error;
  }
  if (root === base) throw new Error('InvalidCleanupRoot');
  const baseline = (await git(base, 'rev-parse', 'HEAD')).trim();
  const registered = registrations(await git(base, 'worktree', 'list', '--porcelain', '-z'));
  const groups = new Map<string, { tasks: TaskRecord[]; unsafeLink: boolean }>();
  const lexicalGroups = new Map<string, TaskRecord[]>();
  for (const task of Object.values(state.data.tasks)) {
    if (!task.workspace) continue;
    const path = resolve(task.workspace);
    const group = lexicalGroups.get(path) ?? []; group.push(task); lexicalGroups.set(path, group);
  }
  for (const [path, tasks] of lexicalGroups) {
    try {
      const actual = await realpath(path);
      const group = groups.get(actual) ?? { tasks: [], unsafeLink: false };
      group.tasks.push(...tasks); group.unsafeLink ||= (await lstat(path)).isSymbolicLink(); groups.set(actual, group);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && tasks.every(task => task.workspaceCleanedAt !== undefined)) report.skipped++;
      else report.failed++;
    }
  }
  const cutoff = now - options.retentionDays * 86_400_000;
  for (const [path, group] of groups) {
    try {
      const name = basename(path);
      const expectedBranch = `codex/task-${name}`;
      const registration = registered.get(path);
      if (path === base || dirname(path) !== root || !idPattern.test(name) || group.unsafeLink
        || group.tasks.every(task => task.workspaceCleanedAt !== undefined)
        || !registration || registration.locked || registration.branch !== `refs/heads/${expectedBranch}`
        || group.tasks.some(task => task.branch !== expectedBranch || keep.has(task.id) || task.updatedAt >= cutoff)) {
        report.skipped++; continue;
      }
      if ((await lstat(path)).isSymbolicLink() || await realpath(path) !== path
        || await realpath((await git(path, 'rev-parse', '--show-toplevel')).trim()) !== path
        || (await git(path, 'symbolic-ref', '--quiet', 'HEAD')).trim() !== registration.branch) throw new Error('InvalidCleanupWorktree');
      await removeArtifacts(path, report);
      // These index flags can hide modified source files even from non-forced worktree removal.
      // Never treat a quiet status as proof of cleanliness when any tracked path has such a flag.
      const hiddenIndexPaths = (await git(path, 'ls-files', '-v', '-z')).split('\0').some(entry => /^[a-zS] /.test(entry));
      const dirty = await git(path, 'status', '--porcelain=v1', '-z', '--untracked-files=all');
      const ignored = await git(path, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z');
      if (hiddenIndexPaths || dirty.length || ignored.length || !await gitCheck(path, 'merge-base', '--is-ancestor', 'HEAD', baseline)) {
        report.skipped++; continue;
      }
      await git(base, 'worktree', 'remove', '--', path);
      for (const task of group.tasks) task.workspaceCleanedAt = now;
      report.removedWorkspaces.push(path);
      await state.save();
    } catch { report.failed++; }
  }
  return report;
}
