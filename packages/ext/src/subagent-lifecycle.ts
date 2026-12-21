/**
 * Subagent lifecycle: task restore + orphan recovery, and the explicit retire/interrupt helpers.
 * Nothing here runs on a timer; a task's pane lives until its master retires it or the process ends.
 */
import type { CoreClientLike, TerminalInfo } from './core-client.ts';
import type { TerminalControlPort } from './terminal-runtime.ts';
import { sessionStatePath } from './session-state.ts';
import {
  isRetired, type TaskEntry, type TaskRow,
} from './task-row.ts';
import { readSpawns, readTaskRecord, readTaskView, seedTaskView, TASK_VIEW_NAME } from './task-store.ts';

/* ── task restore + recovery ─────────────────────────────── */

/** `terminal.kill` then `terminal.rm` — the app closes the pane, and its tab goes with the last
 *  terminal. A terminal that already exited is not an error, and neither is one core reaped itself. */
export async function retirePane(
  control: Pick<TerminalControlPort, 'kill' | 'remove'>,
  paneId: string,
): Promise<void> {
  try { await control.kill(paneId); } catch { /* already exited */ }
  try { await control.remove(paneId); } catch { /* core reaps finished terminals */ }
}

/** What one reap of a subtree established (S17). */
export interface SubtreeReap {
  /** Descendants closed, deepest first, in the order the enumeration found them. The target's own
   *  pane is not here: that is the retire itself, and calling it a descendant would make every
   *  worker report a subtree of one. */
  killed: string[];
  /** Descendants a fresh listing still shows as live after the last round, whether or not this reap
   *  closed them: named, never counted as gone. */
  stillRunning: string[];
  /** The read (1-based) that found NOTHING below the target. It is the only evidence the answer may
   *  rest a "its subtree went with it" on — a cascade's completion is not observable from the call
   *  that causes it (the plan's U1), and a list of ids fixed before the kills is not that either.
   *  `null` means the bound ran out while reads still found workers. */
  emptiedInRead: number | null;
  /** How many subtree reads this reap took. */
  reads: number;
  /** The core did not answer for the subtree, so `killed` and `stillRunning` prove nothing either
   *  way. A caller must not claim the subtree is gone on this. */
  unverified: boolean;
}

/** How many times the reaper re-reads the subtree before it stops closing what appears. A child
 *  spawned inside the window costs one round; three is orders of magnitude more than a live tree
 *  produces, and bounded so a pathological spawner cannot pin the retire forever. Reaching the bound
 *  is reported, never rounded up to a clean tree. */
const REAP_READS = 3;

/**
 * S17: close one terminal and everything below it, and report what was READ.
 *
 * The core's own `close`/kill cascades (`die_with_parent`) but returns only the target's terminal,
 * so the completion of a cascade cannot be observed from the call that caused it (U1/U2). piher
 * owns the enumeration: each read lists the subtree again, closes what it lists deepest-first, and
 * the next read is what sees a child spawned inside the previous one. The target's own pane is
 * retired last, and then one listing says which of the closed terminals the core still keeps.
 *
 * Two things this can and cannot say. It CAN say "a read found nothing below the target" — that is
 * `emptiedInRead`, and it is the only basis for a claim that the subtree is gone. It cannot say
 * "nothing will ever be below it": a worker spawned after the last read is outside any enumeration,
 * so a reap that hits `REAP_READS` while still finding workers answers `emptiedInRead: null` and
 * says so instead.
 */
export async function reapSubtree(
  control: Pick<TerminalControlPort, 'kill' | 'remove' | 'descendants' | 'listTerminals'>,
  paneId: string,
): Promise<SubtreeReap> {
  const killed: string[] = [];
  const seen = new Set<string>();
  let emptiedInRead: number | null = null;
  let reads = 0;
  for (let round = 0; round < REAP_READS; round++) {
    let below: TerminalInfo[];
    try {
      below = await control.descendants(paneId);
    } catch {
      // Nothing was enumerated, so nothing may be claimed: the target is still retired, and the
      // caller says out loud that what was below it is unknown.
      await retirePane(control, paneId);
      return { killed, stillRunning: [], emptiedInRead: null, reads, unverified: true };
    }
    reads += 1;
    if (below.length === 0) {
      emptiedInRead = reads;
      break;
    }
    // `descendants` answers deepest first, so this order never closes a parent before its child. A
    // terminal already closed in an earlier round is closed again rather than skipped: the core may
    // still be taking it down, and `retirePane` tolerates a pane that is already gone.
    for (const terminal of below) {
      if (!seen.has(terminal.id)) { seen.add(terminal.id); killed.push(terminal.id); }
      await retirePane(control, terminal.id);
    }
  }
  await retirePane(control, paneId);
  // The confirmation reads the terminals this reap closed, off one fresh listing: one the core kept
  // is named, and one it took down is gone from it. It never re-walks the subtree, because the
  // target's own exit may take the parent edges the walk needs — a blind read must not pass for a
  // clean tree.
  const ids = new Set(killed);
  try {
    const listed = await control.listTerminals();
    const still = listed.filter((terminal) => terminal.state === 'live' && ids.has(terminal.id)).map((terminal) => terminal.id);
    return { killed, stillRunning: still, emptiedInRead, reads, unverified: false };
  } catch {
    return { killed, stillRunning: [], emptiedInRead: null, reads, unverified: true };
  }
}

/**
 * S17: interrupt one terminal and everything below it, in the same bottom-up order. Panes and
 * transcripts stay (interrupt is not cancel); what stops is every turn in the subtree, so a stopped
 * master does not leave its own workers burning tokens behind it.
 */
export async function interruptSubtree(
  control: Pick<TerminalControlPort, 'interrupt' | 'descendants'>,
  paneId: string,
): Promise<{ interrupted: string[]; unverified: boolean }> {
  let below: TerminalInfo[];
  try {
    below = await control.descendants(paneId);
  } catch {
    return { interrupted: [], unverified: true };
  }
  const interrupted = below.map((terminal) => terminal.id);
  for (const id of interrupted) {
    try { await control.interrupt(id); } catch { /* already finished: nothing to stop */ }
  }
  return { interrupted, unverified: false };
}

/** A task whose report arrived while no session was listening: the record says a report was
 *  delivered and that no settlement consumed it, and this session does not know the task at all. */
export interface OrphanSettlement {
  taskId: string;
  paneId: string;
  description: string;
  /** The child's repository, so the notice can name where its record is. */
  cwd?: string;
}

/** D: the master's own view dies with its session, so a worker that reported afterwards is nobody's
 *  row. The spawn index names what this workspace delegated and where the record lives; the record
 *  says whether a report is waiting. Known (this session holds it) and retired tasks are not orphans,
 *  and neither is one whose settlement was consumed — that is finished work, not lost work. */
export function planOrphanRecovery(
  spawns: ReadonlyArray<{ taskId: string; paneId: string; description: string; cwd?: string }>,
  rows: ReadonlyMap<string, TaskRow>,
  known: ReadonlySet<string>,
): OrphanSettlement[] {
  const out: OrphanSettlement[] = [];
  for (const spawn of spawns) {
    if (known.has(spawn.taskId)) continue;
    const row = rows.get(spawn.taskId);
    if (!row || isRetired(row)) continue;
    if (!row.gen.reportDelivered || row.gen.consumedAt !== null) continue;
    out.push({
      taskId: spawn.taskId,
      paneId: row.gen.paneId || spawn.paneId,
      description: row.description || spawn.description,
      ...(spawn.cwd ? { cwd: spawn.cwd } : {}),
    });
  }
  return out;
}

/** D: settlements this workspace never consumed, found through the master's spawn index. A worker
 *  that reports after its master's session ended leaves a record and a report document nobody holds;
 *  this is how the next session in the same workspace hears about it. */
export async function recoverOrphanedSettlements(
  masterCwd: string,
  known: ReadonlySet<string>,
): Promise<OrphanSettlement[]> {
  const spawns = readSpawns(masterCwd);
  if (spawns.length === 0) return [];
  const rows = new Map<string, TaskRow>();
  for (const spawn of spawns) {
    const row = readTaskRecord(spawn.cwd, spawn.taskId);
    if (row) rows.set(spawn.taskId, row);
  }
  return planOrphanRecovery(spawns, rows, known);
}

export interface TaskBoardHost {
  client: CoreClientLike;
  tasks: Map<string, TaskEntry>;
  panes: Map<string, string>;
  /** Repository the restore reads records from (the session's own checkout). */
  restoreCwd: () => string;
  /** This session's transcript path; null when it has none (S25: the view stays in memory). */
  sessionFile: () => string | null;
  /** In-memory view: the task ids this session delegated, in order. */
  viewIds: string[];
}

/** Seed one memory entry from its record. Unresolved rows arrive running when no report was
 *  delivered yet, consumed when it was — so the recovery never re-arms a finished row. */
function seedEntryFromRow(host: Pick<TaskBoardHost, 'tasks' | 'panes'>, row: TaskRow): void {
  if (isRetired(row) || host.tasks.has(row.taskId)) return;
  const entry: TaskEntry = {
    ...row,
    gen: { ...row.gen },
    ...(row.worktree ? { worktree: { ...row.worktree } } : {}),
  };
  host.tasks.set(row.taskId, entry);
  if (row.gen.paneId) host.panes.set(row.gen.paneId, row.taskId);
}

/**
 * Restore on `session_start` (and `session_tree`): read the view, then each referenced record,
 * drop retired rows, seed memory. Additive: rows this session already holds are kept, and a
 * record that now says retired drops its memory row so every surface drops it. A record
 * this session's own repository does not hold is looked up through the spawn index: a child
 * spawned into another checkout (a multi-repo lead) writes its record under that checkout,
 * and reading only the master's repo made every such child vanish from the board on restart
 * while its pane stayed alive — the master then read an empty list as death and spawned a
 * second lead over the first.
 */
export function restoreTasks(host: TaskBoardHost, cwd?: string): void {
  try {
    const ids = readTaskView(host.sessionFile());
    if (ids) for (const id of ids) if (!host.viewIds.includes(id)) host.viewIds.push(id);
    const repo = cwd ?? host.restoreCwd();
    const spawnCwdByTask = new Map(readSpawns(repo).map((s) => [s.taskId, s.cwd] as const));
    for (const taskId of [...host.viewIds]) {
      const indexedCwd = spawnCwdByTask.get(taskId);
      const row = readTaskRecord(repo, taskId)
        ?? (indexedCwd !== undefined && indexedCwd !== repo
          ? readTaskRecord(indexedCwd, taskId)
          : null);
      if (!row) continue;
      const known = host.tasks.get(taskId);
      // `retire` is final across sessions (S24): the record's decision wins over memory, and it
      // only ever moves one way, so adopting it here can never resurrect a task.
      if (known && row.retiredAt !== null) known.retiredAt = row.retiredAt;
      if (isRetired(row)) continue;
      if (!known) seedEntryFromRow(host, row);
    }
  } catch {
    /* recovery failure must not block the live session */
  }
}

/**
 * A fork inherits the state it branched from: copy the parent's view document once, before the
 * restore reads it. Records are shared, not copied: the fork continues the same tasks.
 */
export function seedForkView(sessionFile: string | null, previousSessionFile: string | null | undefined): void {
  const to = sessionStatePath(sessionFile ?? null, TASK_VIEW_NAME);
  const from = sessionStatePath(previousSessionFile ?? null, TASK_VIEW_NAME);
  seedTaskView(to, from);
}
