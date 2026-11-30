/**
 * The task document store: one atomic writer and reader for both durable documents (S5, S6).
 *
 * - task record `<repo>/.piher/tasks/<taskId>.json` — `{version:1, rows:[TaskRow]}`, one row;
 * - session view `<sessionDir>/piher/<sessionId>/tasks.json` — `{version:1, taskIds:[...]}`.
 *
 * Every write is a temporary file + rename, so a crash mid-write leaves the previous document
 * intact (S6). A missing, torn or foreign document reads as "no record" and never raises (S6).
 * Nothing durable is pruned by age or by count (S8).
 */
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { sessionStatePath } from './session-state.ts';
import { mainWorktreeRoot } from './storage-layout.ts';
import { parseTaskDocument, toTaskRow, type TaskEntry, type TaskRow } from './task-row.ts';
import { swallow } from './swallow.ts';

export const TASKS_DIR_NAME = 'tasks';
export const TASK_VIEW_NAME = 'tasks.json';

/**
 * The task directory of the workspace containing `cwd`: one directory per repository inside the
 * main checkout, so every worktree of a repository shares it. A directory outside every
 * repository keeps its own records under the agent dir instead (see {@link looseTasksDir}):
 * delegation stays durable there too, and `.piher/tasks/` must be git-ignored in a repository
 * (never the parent `.piher/`, whose `roles/` are meant to be committed).
 */
export function repoTasksDir(cwd: string): string {
  const root = mainWorktreeRoot(cwd);
  return root === null ? looseTasksDir(cwd) : join(root, '.piher', TASKS_DIR_NAME);
}

/** The agent dir, the one the brief cache beside it also uses. */
function agentBaseDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
}

/**
 * Records for a directory that sits in no repository: the directory is the key, so two unrelated
 * directories never share a delegation history and the same one always finds it again. Without
 * this, a task delegated from such a directory had no record anywhere: `list` could not print it
 * and `close` could not close it once the process that held the row was gone.
 */
function looseTasksDir(cwd: string): string {
  return join(agentBaseDir(), 'piher', TASKS_DIR_NAME, keyFor(cwd));
}

/** A stable short key for a directory, used where its own path cannot be the address. */
function keyFor(cwd: string): string {
  let real = resolve(cwd);
  try {
    real = realpathSync(cwd);
  } catch { /* a directory that is gone keeps the key it had */ }
  return createHash('sha256').update(real).digest('hex').slice(0, 16);
}

export function taskRecordPath(dir: string, taskId: string): string {
  return join(dir, `${taskId}.json`);
}

/** Replace the document atomically (tmp + rename): a crash mid-write must not leave half of one. */
function writeDocument(file: string, doc: unknown): boolean {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(doc)}\n`);
    renameSync(tmp, file);
    return true;
  } catch (err) {
    console.error(`[piher] task document write failed: ${file}: ${(err as Error).message}`);
    return false;
  }
}

/**
 * Write one task record: the task, its current generation and its decision. Best-effort —
 * bookkeeping must never break delegation. Only the durable row is written; the transient
 * memory state stays out of the document (S11, S12).
 */
export function writeTaskRecord(cwd: string, entry: TaskEntry): boolean {
  const row: TaskRow = toTaskRow(entry);
  return writeDocument(taskRecordPath(repoTasksDir(cwd), row.taskId), { version: 1, rows: [row] });
}

/**
 * Delete one task record (S8: besides `close`, deleting its record file is the only way a task
 * leaves use). What never started leaves nothing behind; anything else goes through `close`.
 */
export function deleteTaskRecord(cwd: string, taskId: string): void {
  if (taskId.trim() === '') return;
  try {
    rmSync(taskRecordPath(repoTasksDir(cwd), taskId), { force: true });
  } catch (err) {
    swallow('task-store.delete-record', err);
  }
}

/** Read one task record by id. A missing, torn or foreign document is "no record", never raised. */
export function readTaskRecord(cwd: string, taskId: string): TaskRow | null {
  if (taskId.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(taskRecordPath(repoTasksDir(cwd), taskId), 'utf8'));
    const row = parseTaskDocument(parsed).rows[0] ?? null;
    // The file name is the address: a row for another task inside is a foreign document.
    if (!row || row.taskId !== taskId) return null;
    return row;
  } catch (err) {
    swallow('task-store.read-record', err);
    return null;
  }
}

/** Every readable record of the repository containing `cwd`: the candidate set `resume`
 *  resolves against. Unreadable files are skipped, not fatal. */
export function listTaskRecords(cwd: string): TaskRow[] {
  const dir = repoTasksDir(cwd);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    swallow('task-store.list-records', err);
    return [];
  }
  const rows: TaskRow[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const row = readTaskRecord(cwd, name.slice(0, -'.json'.length));
    if (row) rows.push(row);
  }
  return rows;
}

/**
 * What a master needs to find a task it delegated once its own session is gone: the child's
 * repository, where the record lives, and the pane its last generation had, which names the report
 * document. Written beside the task directory, never inside it — `tasks/` holds records only.
 */
export interface SpawnRef {
  /** The workspace whose master delegated it: two loose directories share one agent dir. */
  master: string;
  cwd: string;
  paneId: string;
  description: string;
  at: number;
}

export function spawnIndexPath(masterCwd: string): string {
  // Piher's own bookkeeping, in the agent dir: a repository holds its records and its view, never a
  // machine-local index. One file per workspace, keyed by its path.
  return join(agentBaseDir(), 'piher', 'spawn-index', `${keyFor(masterCwd)}.json`);
}

/** Best effort, like every other index piher keeps: a write that fails costs discoverability, never
 *  the delegation itself. A revive overwrites the pane, which is the fact that changes. */
export function recordSpawn(masterCwd: string, taskId: string, ref: SpawnRef): void {
  try {
    const file = spawnIndexPath(masterCwd);
    const spawns = readSpawnMap(file);
    spawns[taskId] = { ...ref, master: masterCwd };
    writeDocument(file, { version: 1, spawns });
  } catch (err) {
    swallow('task-store.record-spawn', err);
  }
}

/** This workspace's pointers, newest first. Anything unreadable is skipped, never fatal. */
export function readSpawns(masterCwd: string): Array<{ taskId: string } & SpawnRef> {
  return Object.entries(readSpawnMap(spawnIndexPath(masterCwd)))
    .map(([taskId, ref]) => ({ taskId, ...ref }))
    .filter((ref) => ref.master === masterCwd)
    .sort((a, b) => b.at - a.at);
}

function readSpawnMap(file: string): Record<string, SpawnRef> {
  const out: Record<string, SpawnRef> = {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { spawns?: unknown };
    const spawns = parsed?.spawns;
    if (!spawns || typeof spawns !== 'object' || Array.isArray(spawns)) return out;
    for (const [taskId, raw] of Object.entries(spawns as Record<string, unknown>)) {
      const ref = raw as Partial<SpawnRef> | null;
      if (!ref || typeof ref.cwd !== 'string' || typeof ref.paneId !== 'string') continue;
      out[taskId] = {
        master: typeof ref.master === 'string' ? ref.master : '',
        cwd: ref.cwd,
        paneId: ref.paneId,
        description: typeof ref.description === 'string' ? ref.description : '',
        at: typeof ref.at === 'number' ? ref.at : 0,
      };
    }
  } catch (err) {
    swallow('task-store.read-spawns', err);
  }
  return out;
}

/**
 * The session's view: the ordered task ids it delegated. Null when the session has nowhere to
 * sit (no transcript path — the view then stays in memory only, S25) or when the document is
 * missing, torn or foreign.
 */
export function readTaskView(sessionFile: string | null | undefined): string[] | null {
  const file = sessionStatePath(sessionFile ?? null, TASK_VIEW_NAME);
  if (!file) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return parseTaskDocument(parsed).taskIds;
  } catch (err) {
    swallow('task-store.read-view', err);
    return null;
  }
}

/** Replace the session view. A session with no transcript path keeps it in memory only (S25). */
export function writeTaskView(
  sessionFile: string | null | undefined,
  taskIds: readonly string[],
): boolean {
  const file = sessionStatePath(sessionFile ?? null, TASK_VIEW_NAME);
  if (!file) return false;
  return writeDocument(file, { version: 1, taskIds: [...taskIds] });
}

/** A fork gets the view it branched from: the parent's document is copied once, before the
 *  restore reads it. Records are shared, not copied: the fork continues the same tasks. */
export function seedTaskView(to: string | null, from: string | null): boolean {
  if (!to || !from || to === from) return false;
  try {
    if (existsSync(to) || !existsSync(from)) return false;
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    return true;
  } catch (err) {
    swallow('task-store.seed-view', err);
    return false;
  }
}
