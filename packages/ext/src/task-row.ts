/**
 * Task rows: the one row type behind delegation state (spec S1-S12, `docs/spec/domain.md`).
 *
 * A task is one delegation unit — a spawned subagent, never a tool call (S1). Every later
 * action sends, retires, retries or resumes the same task; only the generation (pane, tab,
 * transcript) is replaced on revive (S3). The durable facts are exactly the row below (S10);
 * liveness is an observation from core and lives in memory only (S11).
 */
import { foldWorktree, type WorktreeRecord } from './worktree.ts';
import type { DeliveredReport } from './report-documents.ts';
import type { Lifecycle } from './agent-manifest.ts';

/** One observation of a task's liveness, read from core when a surface needs it (S11). It feeds
 *  only the state text a surface prints; an action never reads it to decide (S26). A stale
 *  observation can mislabel a row — never revive, retire or steer the wrong one. */
export interface TaskObservation {
  paneExists: boolean;
  agentStatus: string | null;
  lastActivityMs: number | null;
  at: number;
}

/** The state text `list` and the widget print (contracts): the three predicates plus what core
 *  last said. Without an observation the durable facts alone decide: a delivered report reads
 *  `idle`, anything else `running` — the zero-observation base a fresh spawn shares. */
export type TaskStateText = 'running' | 'idle' | 'no report' | 'no pane';

export function describeTaskState(
  row: Pick<TaskRow, 'gen'>,
  obs?: Pick<TaskObservation, 'paneExists' | 'agentStatus'> | null,
): TaskStateText {
  if (obs) {
    if (!obs.paneExists) return 'no pane';
    if (obs.agentStatus === 'working' || obs.agentStatus === 'blocked') return 'running';
  }
  return row.gen.consumedAt !== null ? 'idle' : obs ? 'no report' : 'running';
}

/** What one level verified about the subtree below it (spec S15): the numbers a delegating agent
 *  states in its own settlement, rolled up one level at a time. Every count is something the level
 *  itself established — a child's numbers ride in that child's settlement, and a level that never
 *  settled contributes no number at all, only `unaccounted` (S18). */
export interface SubtreeCounts {
  /** Descendants this level created, at every depth below it (its own children included). */
  spawned: number;
  /** Of those, the ones whose own settlement reached their parent. */
  settled: number;
  /** Of those, the ones that ended without settling: a failure notice, a silent timeout, a kill. */
  failed: number;
  /** Levels below that ended without settling, so their own subtree numbers are missing rather
   *  than zero. The one honest answer to "how many grandchildren?" when a child was killed
   *  mid-flight. */
  unaccounted: number;
}

/** What a parent's row states about the subtree below one child (S15, S18).
 *
 *  `unaccounted` is a row written for a delegating child that has not settled yet — the spawner
 *  knows the agent may have descendants and has verified none of them. It survives a child that is
 *  killed mid-flight, which is exactly how S18's "its subtree as failed or unknown" reaches the
 *  parent without the parent reading below its child (N2). */
export type SubtreeAccount = ({ kind: 'counted' } & SubtreeCounts) | { kind: 'unaccounted' };

/** One generation: the pane, tab and transcript a revive replaces wholesale (S3). Earlier
 *  generations leave no durable trace. */
export interface TaskGeneration {
  paneId: string;
  slug: string;
  /** S7: the app space the pane landed in, and the tab inside it — the placement the spawn resolved,
   *  reused as it is by a revive instead of being resolved again. Empty when the spawn placed no
   *  pane (`herdr.space` is the app's, so a row written before it existed carries none). */
  spaceId: string;
  tabId: string;
  tabName: string;
  /** The worker's transcript: resume needs it to exist. */
  sessionFile: string | null;
  launchCommand: string[];
  startedAt: number;
  /** The report reached the master (S10). */
  consumedAt: number | null;
  /** How that reached it (S15): the worker's own settlement (`settled`) or the master's finding
   *  that it ended without one (`failed`). `consumedAt` says when, this says what. Absent while
   *  nothing was delivered, and on rows written before it existed. */
  outcome?: 'settled' | 'failed' | null;
  reportDelivered: { fingerprint: string; at: number } | null;
}

export interface TaskRow {
  /** Minted at spawn; the task's identity across revives (S1). */
  taskId: string;
  description: string;
  /** Agent manifest name the worker was launched with. */
  kind: string;
  lifecycle: 'one-shot' | 'persistent';
  /** The spawner's declaration at spawn: `false` marks this task background — its settlement is
   *  stored in the master's context without waking a turn, and only closes the frontier when
   *  it is the last task of any kind still out. Absent (or true) is blocking: this report is
   *  one the master is waiting on. Rows written before the declaration existed are absent, and
   *  absent is blocking — the safe reading, since a missed wake stalls and an extra one only
   *  costs a turn. */
  blocking?: boolean;
  cwd: string;
  /** S9: the sessions that delegated this task, root first, ending with the session that spawned it.
   *  Every record lives in one directory per repository, so this is what tells a listing's own
   *  children, its subtree (shown by its own parent) and another session's live work apart. Absent on
   *  a row written before the chain existed: such a row cannot be attributed, so it stays visible. */
  chainSessions?: string[];
  /** S14: the base the spawn composed the agent at, and handed the child as `PIHER_AGENT_BASE`. A
   *  revive reads exactly this, so a task whose checkout is not the spawning process's cwd still
   *  resumes the agent it was spawned with. Absent on a row written before it was recorded; the revive
   *  then falls back to the process's agent base and says nothing it cannot prove. */
  agentBase?: string;
  /** S15/S18: what this row states about the subtree below the child it names. Two shapes, and the
   *  difference is load-bearing: `unaccounted` means "this agent may have descendants and none of
   *  them is verified", and is what a delegating child's row holds from spawn until its own
   *  settlement, through a revive, and forever if it is killed mid-flight. Absent means the child
   *  states no subtree at all — a worker's row (a worker cannot have one, S2/S13) or a row written
   *  before the field existed. A record whose field is present but unreadable parses as
   *  `unaccounted`, never as absent. */
  subtree?: SubtreeAccount;
  /** The checkout the spawn created, if any. */
  worktree?: WorktreeRecord;
  createdAt: number;
  /** The master's final word (S9). */
  retiredAt: number | null;
  gen: TaskGeneration;
}

/** What id resolution answers: a resident memory row or a transient record copy, flagged when
 *  the row belongs to another session (S17). Transient rows resolve for action, never adopted. */
export type ResolvedTaskEntry = { entry: TaskEntry; foreign: boolean } | { error: string };

/** A task resident in memory: the durable row plus transient control state. The transient
 *  fields are stripped at the document seam (`toTaskRow`) and never reach disk. Liveness is
 *  not among them: it is observed from core per surface, never stored (S11, S12). */
export interface TaskEntry extends TaskRow {
  /** The settlement last delivered for this row, by the poller that read its report document. It names
   *  the document instance (address + the worker's `at`), so a re-armed watch can never read the same
   *  report as news (spec S7). */
  deliveredReport?: DeliveredReport | null;
}

/** The durable row alone: what a record file holds. */
export function toTaskRow(entry: TaskEntry): TaskRow {
  const { deliveredReport: _d, ...row } = entry;
  void _d;
  const fingerprint = row.gen.reportDelivered ? { ...row.gen.reportDelivered } : null;
  const delivered = fingerprint ? { reportDelivered: fingerprint } : {};
  return {
    ...row,
    gen: { ...row.gen, ...delivered },
    ...(row.worktree ? { worktree: { ...row.worktree } } : {}),
  };
}

/* ── predicates (S12) ─────────────────────────────────────────── */

/**
 * Which of the three cases a row outside my own view is (S9): every delegation record lives in one
 * directory per repository, so a listing sees other sessions' rows and its own subtree's rows too.
 *
 * - `mine` — my child, whose view entry is missing (a fork, a hand-edited view): shown as mine;
 * - `subtree` — descended from me through another session: its own parent lists it, never I do;
 * - `other` — another session's live work: visible and marked, as it always was. A row with no chain
 *   (written before the chain existed) cannot be attributed, so it is `other`, never hidden.
 *
 * `ownSessionIds` is every session this PROCESS has run under, not just the live one: a resume or a
 * branch switch inside one process re-derives the current id while the chain a row carries was
 * frozen at spawn, so comparing against the live id alone would hand my own subtree to `other` after
 * a switch. The set only grows, so a row of an earlier run stays attributable to me.
 */
export type ForeignRowKind = 'mine' | 'subtree' | 'other';

export function classifyForeignRow(
  row: Pick<TaskRow, 'chainSessions'>,
  ownSessionIds: ReadonlySet<string>,
): ForeignRowKind {
  const chain = row.chainSessions ?? [];
  const spawner = chain.at(-1);
  if (ownSessionIds.size === 0 || spawner === undefined) return 'other';
  if (ownSessionIds.has(spawner)) return 'mine';
  return chain.some((session) => session !== '' && ownSessionIds.has(session))
    ? 'subtree'
    : 'other';
}

/* ── accounting (S15, S18) ────────────────────────────────────── */

/**
 * One level's own subtree, from the rows it holds: its children, each one a child of its own with
 * the numbers that child stated. This is the whole formula, applied once per level (S15) — the
 * parent never reads below its child, so a depth costs one document per level and no transport
 * (N2, N3).
 *
 * A child counts as `settled` only when its own settlement arrived (`gen.outcome`), and as
 * `failed` only when it ended without one — retired before delivering anything, a failure notice,
 * or a kill. A child still in flight is counted in `spawned` alone: the number never claims what
 * did not happen.
 *
 * The child's own account is read the same way everywhere. `{kind: 'counted'}` adds its numbers;
 * `{kind: 'unaccounted'}` adds one level nobody can count; and **no account at all** adds nothing,
 * because that is what a worker's row is — an agent without `delegate` cannot have a subtree (S2,
 * S13). The two are not the same fact, and a row never flips between them on its own: an
 * unreadable field parses to `unaccounted` (see `foldSubtree`), never to absent.
 */
export function subtreeCountsOf(
  rows: ReadonlyArray<Pick<TaskRow, 'subtree' | 'retiredAt' | 'gen'>>,
): SubtreeCounts {
  const counts: SubtreeCounts = { spawned: 0, settled: 0, failed: 0, unaccounted: 0 };
  for (const row of rows) {
    counts.spawned += 1;
    const below = row.subtree;
    if (below?.kind === 'counted') {
      counts.spawned += below.spawned;
      counts.settled += below.settled;
      counts.failed += below.failed;
      counts.unaccounted += below.unaccounted;
    } else if (below?.kind === 'unaccounted') {
      // The child may have started a tree of its own and never told us about it.
      counts.unaccounted += 1;
    }
    // Anything else (no account at all) is a child that cannot have descendants: nothing to count.
    if (row.gen.outcome === 'settled') counts.settled += 1;
    else if (row.gen.outcome === 'failed') counts.failed += 1;
    // A row written before the word existed says only THAT a report reached the master, which is what
    // `consumedAt` meant then too. It is counted as what it says it verified, not dropped from both
    // numbers and left reading as a level still in flight.
    else if (row.gen.consumedAt !== null) counts.settled += 1;
    else if (row.retiredAt !== null) counts.failed += 1;
  }
  return counts;
}

export function isRetired(row: Pick<TaskRow, 'retiredAt'>): boolean {
  return row.retiredAt !== null;
}

export function isSpent(row: Pick<TaskRow, 'lifecycle' | 'gen'>): boolean {
  return row.lifecycle === 'one-shot' && row.gen.consumedAt !== null;
}

export function isActionable(row: Pick<TaskRow, 'retiredAt' | 'lifecycle' | 'gen'>): boolean {
  return !isRetired(row) && !isSpent(row);
}

/* ── tolerant parsing ─────────────────────────────────────────── */

/** Legacy short/resident/missing kinds normalize to task; agent names pass through. */
export function normalizeEntryKind(kind: string | null | undefined): string {
  if (!kind || kind === 'short' || kind === 'resident') return 'task';
  return kind;
}

/** Only a .jsonl path is accepted, so an invalid report cannot overwrite a valid one. */
export function applyReportedSessionFile(
  current: string | null,
  reported: string | null | undefined,
): string | null {
  if (typeof reported === 'string' && /\.jsonl$/i.test(reported)) return reported;
  return current;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asTime(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asCount(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

const SUBTREE_KEYS = ['spawned', 'settled', 'failed', 'unaccounted'] as const;

/**
 * A subtree account out of an unknown value. The two shapes a row can be in are told apart and
 * nothing else is invented:
 *
 *  - the field is absent (`undefined`/`null`): the row states **no** account, which is a worker
 *    row (a worker has nothing below it, S2/S13) or a row written before the field existed;
 *  - the field is present and unreadable: the row states an account nobody can trust, which is
 *    `unaccounted` — the meaning the notice and the fold already give it. Reading it as absent
 *    would let a torn write silently claim a subtree of zero, the one number nobody verified.
 */
function foldSubtree(value: unknown): SubtreeAccount | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return { kind: 'unaccounted' };
  const rec = value as Record<string, unknown>;
  if (rec.kind === 'unaccounted') return { kind: 'unaccounted' };
  if (rec.kind !== 'counted') return { kind: 'unaccounted' };
  if (!SUBTREE_KEYS.every((key) => asCount(rec[key]) === rec[key])) return { kind: 'unaccounted' };
  return {
    kind: 'counted',
    spawned: asCount(rec.spawned),
    settled: asCount(rec.settled),
    failed: asCount(rec.failed),
    unaccounted: asCount(rec.unaccounted),
  };
}

/** One row out of an unknown document. Unknown fields are kept off; a row without a taskId
 *  is not a row. Never throws. */
export function parseTaskRow(value: unknown): TaskRow | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.taskId !== 'string' || rec.taskId.trim() === '') return null;
  const gen = (rec.gen !== null && typeof rec.gen === 'object' && !Array.isArray(rec.gen)
    ? rec.gen as Record<string, unknown>
    : {});
  const delivered = gen.reportDelivered !== null && typeof gen.reportDelivered === 'object'
    && !Array.isArray(gen.reportDelivered)
    && typeof (gen.reportDelivered as Record<string, unknown>).fingerprint === 'string'
    && typeof (gen.reportDelivered as Record<string, unknown>).at === 'number'
    ? {
      fingerprint: (gen.reportDelivered as Record<string, unknown>).fingerprint as string,
      at: (gen.reportDelivered as Record<string, unknown>).at as number,
    }
    : null;
  const worktree = foldWorktree(rec.worktree);
  const lifecycle: Lifecycle = rec.lifecycle === 'one-shot' ? 'one-shot' : 'persistent';
  const chainSessions = Array.isArray(rec.chainSessions)
    ? rec.chainSessions.filter((s): s is string => typeof s === 'string' && s !== '')
    : [];
  const agentBase = typeof rec.agentBase === 'string' && rec.agentBase.trim() !== ''
    ? rec.agentBase
    : null;
  const subtree = foldSubtree(rec.subtree);
  const outcome = gen.outcome === 'settled' || gen.outcome === 'failed' ? gen.outcome : null;
  return {
    taskId: rec.taskId,
    description: asString(rec.description),
    kind: normalizeEntryKind(typeof rec.kind === 'string' ? rec.kind : undefined),
    lifecycle,
    cwd: asString(rec.cwd),
    ...(chainSessions.length > 0 ? { chainSessions } : {}),
    ...(agentBase ? { agentBase } : {}),
    ...(subtree ? { subtree } : {}),
    ...(worktree ? { worktree } : {}),
    createdAt: asTime(rec.createdAt) ?? 0,
    // Records written before the action was named `retire` carry the old field; read it once so
    // an existing final decision is never resurrected as actionable.
    retiredAt: asTime(rec.retiredAt) ?? asTime(rec.closedAt),
    gen: {
      paneId: asString(gen.paneId),
      slug: asString(gen.slug),
      spaceId: asString(gen.spaceId),
      tabId: asString(gen.tabId),
      tabName: asString(gen.tabName),
      sessionFile: typeof gen.sessionFile === 'string' ? gen.sessionFile : null,
      launchCommand: Array.isArray(gen.launchCommand)
        ? gen.launchCommand.filter((part): part is string => typeof part === 'string')
        : [],
      startedAt: asTime(gen.startedAt) ?? 0,
      consumedAt: asTime(gen.consumedAt),
      ...(outcome ? { outcome } : {}),
      reportDelivered: delivered,
    },
  };
}

export interface TaskDocument {
  rows: TaskRow[];
  taskIds: string[];
}

/**
 * The `{version:1, rows:[TaskRow]}` envelope both documents share, read tolerantly: a
 * missing, torn or foreign document parses to empty lists and never raises (S6). The record
 * file holds its row under `rows`, the session view its ids under `taskIds`.
 */
export function parseTaskDocument(value: unknown): TaskDocument {
  const empty: TaskDocument = { rows: [], taskIds: [] };
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return empty;
  const rec = value as Record<string, unknown>;
  if (rec.version !== 1) return empty;
  const rows = Array.isArray(rec.rows)
    ? rec.rows.map(parseTaskRow).filter((row): row is TaskRow => row !== null)
    : [];
  const isId = (id: unknown): id is string => typeof id === 'string' && id.trim() !== '';
  const taskIds = Array.isArray(rec.taskIds) ? [...new Set(rec.taskIds.filter(isId))] : [];
  return { rows, taskIds };
}

/* ── task slugs ───────────────────────────────────────────────── */

/** Slug cap: short enough for tool args and list rows, long enough to stay distinctive. */
const SLUG_MAX = 24;

/** Kebab-case a task description; non-ASCII (CJK descriptions) sanitizes to '' — the allocator
 * then falls back to a taskId-derived ascii slug, because tool args must stay typeable. */
export function slugifyTask(description: string): string {
  return description
    .toLowerCase()
    .replace(/[''']/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, '');
}

/** Allocate a unique slug among live rows: base, then base-2, base-3, …; a description that
 * sanitizes to nothing (CJK, emoji-only) falls back to `task-<taskId prefix>`. */
export function allocateTaskSlug(
  description: string,
  taskId: string,
  taken: ReadonlySet<string>,
): string {
  const base = slugifyTask(description) || `task-${taskId.slice(0, 6)}`;
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const next = `${base}-${n}`;
    if (!taken.has(next)) return next;
  }
}

/** Stable display/argument form for a task row: `slug@paneId` when a slug exists. */
export function taskRef(task: { paneId: string; slug?: string }): string {
  return task.slug ? `${task.slug}@${task.paneId}` : task.paneId;
}

/* ── memory index ─────────────────────────────────────────────── */

/** Resolve a pane id to its task's entry through the pane→task index. A task outlives its
 *  pane; the pane id is part of the generation, so lookups by pane go through the task. */
export function taskForPane(
  tasks: ReadonlyMap<string, TaskEntry>,
  panes: ReadonlyMap<string, string>,
  paneId: string,
): TaskEntry | undefined {
  const taskId = panes.get(paneId);
  if (!taskId) return undefined;
  return tasks.get(taskId);
}
