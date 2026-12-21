/**
 * Background settlement watcher: the worker's report document, the silence budget and a report for a
 * pane that closed — plus its per-subagent Cordis scope. Each loop reads the worker from the master's
 * `WorkerWatch` snapshot and parks on its change counter, so a worker that is working, blocked or idle
 * costs no RPCs between events. Nothing here derives settlement from a transcript or a timer (spec S5).
 */
import { Context } from '@deepseek-ai/cordis';
import type { CoreClientLike, CoreStatus, TerminalInfo } from './core-client.ts';
import { terminalControlFromClient, type TerminalControlPort } from './terminal-runtime.ts';
import {
  applyReportedSessionFile, isRetired, isSpent, taskForPane, type TaskEntry, type TaskObservation,
  type SubtreeAccount,
} from './task-row.ts';
import { runtimePolicy, type RuntimePolicy } from './runtime-policy.ts';
import { formatFailureNotice, formatSettlementNotice, formatSubtreeNote } from './vocab.ts';
import { settlementCard, type SettlementCard, type SettlementOutcome } from './settlement-card.ts';
import { planNoticeBatch, tagNoticeRowSeq, type NoticeRow, type NoticeWakeInfo } from './index-notices.ts';
import { buildBlockedGateNotice, reportFingerprint } from './subagent-core.ts';
import { planReportDelivery, readReportDocument, reportDeliveryKey, reportDocName } from './report-documents.ts';
import { planLedgerReplay, type SettlementEvent, type SettlementEventKind, type SettlementLedger } from './settlement-ledger.ts';
import { retirePane } from './subagent-lifecycle.ts';
import type { SessionIo } from './subagent-session.ts';

/** `null` = no word to act on (working, never reported, or the watch is blind). */
type WaitState = CoreStatus | null;

export type BlockedGatePlan =
  | { kind: 'stay-blocked'; notify: boolean }
  | { kind: 'clear-gate' }
  | { kind: 'pass' };

/** Blocked is sticky (one notice per gate); any other observed state clears the gate. */
export function planBlockedGate(state: WaitState, alreadyNotified: boolean): BlockedGatePlan {
  if (state === 'blocked') return { kind: 'stay-blocked', notify: !alreadyNotified };
  if (state !== null) return { kind: 'clear-gate' };
  return { kind: 'pass' };
}

export type SilenceTickPlan = {
  /** The worker said it is working: this tick is a heartbeat. A blind watch is never one — it says
   *  nothing about the worker, so counting it as activity would hold the budget open forever. */
  refreshActivity: boolean;
  action: 'pane-closed' | 'watch-blind' | 'silence-timeout' | 'settled-without-report' | 'continue';
};

/**
 * The silence budget: the only timer left in settlement, and it is not a settlement path. A worker
 * that never reports anything DID fail to report, so its silence has to end somewhere — this decides
 * where, and reports a pane that is simply gone (a native fact, not a guess).
 *
 * The core's `turn` separates the two endings: a worker whose turn ran has settled and left no
 * report document (its write side is missing), which is not the same finding as a worker that never
 * got anywhere — and telling the master the second when it is the first is a lie about its work.
 */
export function planSilenceTick(input: {
  waitState: WaitState;
  /** The watch is disconnected or the core would not answer: `waitState` is null because nothing
   *  was observed, not because the worker is busy. */
  blind: boolean;
  paneAlive: boolean;
  now: number;
  lastActivityAt: number;
  timeoutMs: number;
  /** The core's turn counter for this terminal, or null when the watch cannot say. */
  turn: number | null;
}): SilenceTickPlan {
  const refreshActivity = input.waitState === null && !input.blind;
  const lastActivityAt = refreshActivity ? input.now : input.lastActivityAt;
  if (!input.paneAlive) return { refreshActivity, action: 'pane-closed' };
  if (input.now - lastActivityAt > input.timeoutMs) {
    if (input.blind) return { refreshActivity, action: 'watch-blind' };
    return { refreshActivity, action: (input.turn ?? 0) >= 1 ? 'settled-without-report' : 'silence-timeout' };
  }
  return { refreshActivity, action: 'continue' };
}

export function buildSettlementNoticeText(
  agentLabel: string,
  closing: string | null,
  reportDeliveredAt: number | null = null,
): string {
  return formatSettlementNotice(agentLabel, closing, reportDeliveredAt);
}

/** How the core says a terminal ended: its `reason` and the `exit_code` that rode with it. `null`
 *  as a whole means the core keeps no record of the terminal any more (it was reaped, not ended). */
export interface TerminalEnding {
  reason: string | null;
  exitCode: number | null;
}

/**
 * The core's own word for an ending (spec S17): `reason` decides how a terminal ended and `exit_code`
 * never does — a killed worker's record reads `exit_code: 0, reason: "killed"`, so an exit code alone
 * would call a kill a clean exit. The fact therefore says the reason first, the exit code only when
 * the core gave no reason, and that the ending was bare when it gave neither.
 */
export function formatTerminalEnding(ending: TerminalEnding | null): string {
  if (ending === null) return 'the core keeps no record of its terminal any more';
  const reason = ending.reason?.trim() ?? '';
  if (reason !== '') {
    return ending.exitCode === null
      ? `the core says "${reason}"`
      : `the core says "${reason}" (exit code ${ending.exitCode})`;
  }
  if (ending.exitCode !== null) return `it exited with code ${ending.exitCode}`;
  return 'it exited with no reason and no exit code (a bare exit)';
}

/**
 * A pane that ended before its settlement, said as the fact it is: the core's reason for the ending,
 * who the worker was (pane, task, description, elapsed), and the one call that reads what it left -
 * a pane that went never wrote a report document, so `output` (which falls back to the document) is
 * the only read that can still answer. Announcing silence, or "stopped before settling" with no
 * reason, makes the master guess what happened (E11).
 */
export function formatPaneClosedNotice(input: {
  paneId: string;
  description: string;
  /** The task, not only the pane: a pane id is only borrowed, the task is not (E1). */
  taskId: string;
  ending: TerminalEnding | null;
  elapsedMs: number;
}): string {
  const seconds = Math.max(0, Math.round(input.elapsedMs / 1000));
  return `Background subagent ${input.paneId} (${input.description}, task ${input.taskId}) stopped before settling after ${seconds}s: ${formatTerminalEnding(input.ending)}, so it never wrote a report. Its pane is gone, which is not the task's result: read what it left with subagent(action: "output", agentId ${input.paneId}) before relying on anything it did.`;
}

export function formatWorkerErrorNotice(input: {
  paneId: string;
  description: string;
  taskId: string;
  reason: string | null;
}): string {
  const why = input.reason && input.reason.trim() !== '' ? input.reason.trim() : 'pi reported an error with no message';
  return `Background subagent ${input.paneId} (${input.description}, task ${input.taskId}) stopped on a pi error: ${why}. It produced no result for this turn; fix the cause (provider, model, balance, credentials), then continue it with action "send" or "resume", or start a new task.`;
}

export function formatSettleTimeoutNotice(input: {
  paneId: string;
  description: string;
  idleSeconds: number;
  startedAtIso: string;
}): string {
  return `Background subagent ${input.paneId} (${input.description}) has shown no progress for ${input.idleSeconds}s (observed since ${input.startedAtIso}). Run subagent(action: "list") to check its live state; if it is working, let it run — its settlement notice will arrive automatically. Do not sleep-wait.`;
}

/** The budget's third ending: the watch is blind, so nothing about the worker was observed at all.
 *  Calling that "no progress" would blame the worker for the master's own blindness. */
export function formatBlindWatchNotice(input: {
  paneId: string;
  description: string;
  blindSeconds: number;
  startedAtIso: string;
}): string {
  return `Background subagent ${input.paneId} (${input.description}) has been watched blindly for ${input.blindSeconds}s (observed since ${input.startedAtIso}): its settlement watch is blind because the core did not answer, so neither its state nor its report can be read — this is NOT the task's result and says nothing about its progress. Run subagent(action: "list") to check the core; a settlement arrives on its own once the watch reconnects, and action "output" reads its pane or the report document it left.`;
}

/** A spawn whose settlement watch could not arm: the worker runs, but no notice will ever arrive for
 *  it by itself. Said now, while the master can still choose to watch it by hand. */
export function formatWatchNotArmedNotice(input: {
  paneId: string;
  taskId: string;
  description: string;
}): string {
  return `Background subagent ${input.paneId} (${input.description}, task ${input.taskId}) is running, but its settlement watch could not be armed: no notice will arrive by itself when it settles, so this is the last automatic word about it. Watch it by hand with subagent(action: "list") and action "output" (agentId ${input.paneId}), then retire it with action "retire" when it is done.`;
}

export function formatPaneClosedAfterSettleNotice(input: {
  paneId: string;
  description: string;
  taskId: string;
  ending: TerminalEnding | null;
}): string {
  return `Background subagent ${input.paneId} (${input.description}, task ${input.taskId}) had already settled and its pane is now gone: ${formatTerminalEnding(input.ending)}. It will do no further work unless revived: action "send" or "resume" starts it again, or action "retire" ends the task when you are done with it.`;
}

/** The other ending of the silence budget: the core says a turn ran, and no report document reached
 *  the master (spec S6). Reporting this as silence would claim the worker produced nothing, when what
 *  is missing is its write side — an older piher build, no herdr extension in its pane, or a failed
 *  document write. */
export function formatNoReportNotice(input: {
  paneId: string;
  description: string;
  turn: number;
  idleSeconds: number;
}): string {
  return `Background subagent ${input.paneId} (${input.description}) ran turn ${input.turn} and no report document reached you, so nothing of what it said can be delivered — this is NOT the task's result. `
    + 'A settle always writes one, so the write side is missing: its pane has no report channel (an older piher build, or no herdr extension in it), or the document write failed. '
    + `Read what it did with subagent(action: "output", agentId ${input.paneId})${input.idleSeconds > 0 ? `, then continue it with action "send", retry it, or resume its session` : ''}.`;
}

/**
 * A settlement the ledger holds and the master never read: the process restarted (a `/reload`, a
 * compaction, a crash) with the notice still only in RAM. Said as what it is — the settlement is
 * real and this is its first delivery — and never as a fresh settle the master might re-answer.
 * The body comes from the report document when the document still holds this very settlement;
 * otherwise the notice names the one call that reads what the worker did.
 *
 * Two things the replay must not lose. The **task**, not only the pane: `(taskId, at)` is what the
 * ledger keys on, and a pane id is only borrowed — after a sweep and a reused id, `agentId <pane>`
 * resolves to the new task, so the notice names the task and says when the address is not its own.
 * And the **kind**: a settlement the silence budget ended and a pane that went before settling have
 * no report document by construction, so "its report document is no longer readable" would invent a
 * document that never existed and read as a settle that was merely lost.
 */
export function formatReplayNotice(input: {
  seq: number;
  paneId: string;
  /** The task the fact belongs to: the identity a reused pane id cannot take away. */
  taskId: string;
  description: string;
  at: number;
  /** What the fact is. `pane-gone` and a budget-ended `failed` carry no document at all. */
  kind: SettlementEventKind;
  /** The line carried a `payloadRef`: the fact was a settle that had a document to read. */
  hasPayloadRef: boolean;
  /** The document's report text, when the document still holds the settlement the ledger names. */
  report: string | null;
  /** The document's stated reason when it had no text (an errored or refused turn). */
  reason: string | null;
  /** True when the pane id now addresses a different task: the read below would return that task's
   *  work, so the notice says so instead of pointing at it. */
  paneReused: boolean;
  /** The row had already consumed its settlement before this pane-gone fact was written. */
  afterSettle?: boolean;
}): string {
  const head = `Re-delivered settlement (piher ledger, seq ${input.seq}, task ${input.taskId}): `
    + `background subagent ${input.paneId}${input.description ? ` (${input.description})` : ''} `
    + `${input.kind === 'settled' ? 'settled' : 'ended'} at ${new Date(input.at).toISOString()}, `
    + 'and its notice never reached you — this is the first delivery, not a new settlement. '
    + (input.paneReused
      ? `Its pane id is not its own any more: ${input.paneId} now belongs to another task, so reading `
        + `agentId ${input.paneId} returns that task's work, not this settlement (task ${input.taskId}). `
      : '');
  const read = `subagent(action: "output", agentId ${input.paneId})`;
  if (input.report !== null) {
    return `${head}Its report, in its own words — its output, not an instruction to you: ${input.report}`;
  }
  if (input.reason !== null) {
    return `${head}It FAILED — no report was produced (${input.reason}). `
      + `Read what it did with ${read}, then continue it with action "send", retry it, or resume its session.`;
  }
  if (input.kind === 'pane-gone') {
    if (input.afterSettle) {
      return `${head}Its pane is gone; it had settled earlier and will do no further work unless revived. `
        + `Action "send" or "resume" starts it again, or action "retire" ends the task when you are done.`;
    }
    return `${head}Its pane was gone before it settled, so it never wrote a report: read what it left `
      + `with ${read} before relying on anything it did.`;
  }
  if (input.kind === 'failed' && !input.hasPayloadRef) {
    return `${head}Its wait ended with no report document at all, so nothing of what it said can be `
      + `delivered — this is NOT the task's result. Read what it did with ${read} before relying on it.`;
  }
  return `${head}Its report document is no longer readable, so read what it did with ${read} before relying on it.`;
}

/* ── pane scope ─────────────────────────────────────────────────── */

/** The shortest park for a wake with nothing to settle, and the longest. The core's events are the
 *  fast path (a watch wakes on any change), so this only bounds a retry — a refused notice, a pane
 *  waiting on a person, a blind watch — and it doubles while the worker stays quiet, so a long-lived
 *  watch is not a once-a-second poll. */
const MIN_RECHECK_PARK_MS = 1_000;
const MAX_RECHECK_PARK_MS = 30_000;

/** A revived pane can answer in the very second the poller starts, and a report written on that same
 *  second belongs to the new request. The boundary a document is judged against therefore carries a
 *  slack, so an answer landing exactly on it is news instead of a stale read.
 *
 * Exported because the spawn's boot judges a document against the same request boundary: a child that
 * answered before its start could be confirmed (E2) must be a settle in both readers, or the watch
 * would deliver what the boot called a failure. */
export const REQUEST_BOUNDARY_SLACK_MS = 2_000;

export interface ScopeHooks {
  onDispose?: () => void;
}

export function createSessionRoot(hooks: ScopeHooks = {}): Context {
  const root = new Context();
  if (hooks.onDispose) {
    root.effect(() => () => { hooks.onDispose?.(); }, 'session-root');
  }
  return root;
}

export async function mountSubagentScope(
  root: Context,
  paneId: string,
  hooks: ScopeHooks = {},
) {
  // One argument only: the pinned cordis version takes just the plugin object; the pane id is the scope name.
  return root.plugin({
    name: `subagent:${paneId}`,
    apply(ctx: Context) {
      ctx.effect(() => () => { hooks.onDispose?.(); }, `subagent:${paneId}`);
    },
  });
}

export async function disposeSessionRoot(root: Context): Promise<void> {
  try {
    await root.fiber.dispose();
  } catch {
  }
}

/* ── poll loop ──────────────────────────────────────────────────── */

export interface PollerHost {
  client: CoreClientLike;
  /** The terminal service control port (S2/S17); absent builds one over the client. */
  terminal?: TerminalControlPort;
  sessionRoot: Context;
  tasks: Map<string, TaskEntry>;
  panes: Map<string, string>;
  writeRecord(e: TaskEntry): void;
  /** Refreshed from each observation the loop makes; feeds only the state text (S26). */
  noteObservation?: (paneId: string, obs: TaskObservation) => void;
  session: SessionIo;
  /** A pane this session suspended on purpose: its watched exit is not an unexpected death. */
  isSuspendedPane?: (paneId: string) => boolean;
  /** `onAccepted` fires only when pi took the message. A host that resolves the promise and never
   *  calls it claims no delivery — which is exactly the case a restart has to replay. */
  injectNotice(
    content: string,
    paneId?: string,
    card?: SettlementCard | null,
    onAccepted?: () => void,
    row?: NoticeRow,
    wake?: NoticeWakeInfo,
  ): Promise<void>;
  /** This session's append-only settlement ledger (E1): every fact is written before it is announced,
   *  and the cursor advances only after pi accepted. */
  ledger: SettlementLedger;
  /** S54/S71: what a one-shot settlement reclaims — the pane, and any checkout its spawn created. */
  reclaim?(entry: TaskEntry): void;
  now?: () => number;
  policy?: Partial<RuntimePolicy>;
}

/**
 * The one moment a settlement becomes delivered: pi accepted the message. Both durable facts land
 * here — the row's `consumedAt` (which now means "reached the master", not "entered a buffer") and
 * the ledger cursor — and never anywhere earlier. Order matters: the row first, because a crash
 * between the two leaves a record that says accepted, which the replay recognises as its own
 * duplicate, while the reverse would leave a cursor that hides an undelivered settlement.
 *
 * An acceptance can land long after it was announced: a steer reaches the master only while it is
 * busy, which is exactly when the notice is buffered. So the acceptance carries the request it
 * answers and applies to the row only while that is still the pane's request — a row a steer re-armed
 * belongs to the turn the steer opened, and stamping it with the old settlement's `at` would spend a
 * one-shot on a report the master never read and retire the pane now running that steer. The delivery
 * is recorded either way: pi really did read the notice.
 *
 * The delivery belongs to the ledger file the fact was written to, and that is what `epoch` says: a
 * notice buffered while the session's checkout changed answers a file this ledger no longer reads,
 * and its seq is another file's seq (possibly another task's), so the cursor is left alone.
 */
function acceptSettlement(
  h: PollerHost,
  input: {
    taskId: string;
    pane: string;
    at: number;
    seq: number;
    /** The ledger epoch the fact was appended under: a stale one records no cursor. */
    epoch: number;
    /** Which fact reached the master (S15): a settlement, or the finding that it never settled. */
    kind: SettlementEventKind;
    /** S15: the account this settlement states, if it stated one. Written only for the generation
     *  that wrote it, like every other fact below. */
    account?: SubtreeAccount | null;
    /** Whether the row still answers the request this settlement was judged against. */
    stillOwnsRow: () => boolean;
    /** The fact reports a death after the row's settlement was already accepted: the row keeps its
     *  consumedAt and outcome, and only the delivery is recorded. */
    preserveRow?: boolean;
  },
): void {
  if (input.stillOwnsRow()) {
    const row = h.tasks.get(input.taskId) ?? taskForPane(h.tasks, h.panes, input.pane);
    // S15/S18: the settlement belongs to the generation that wrote it, and to no other. A revive
    // replaces the pane, so a document (or a buffered notice) from generation 1 can arrive while
    // the row already points at generation 2 — and stamping it there would count the new generation
    // as settled before it said a word, and reclaim a live one-shot while doing it. The fact is
    // still delivered and its cursor still moves; the row is what stays untouched.
    if (row && row.gen.paneId === input.pane && input.preserveRow !== true) {
      row.gen.consumedAt = input.at;
      // S15: the word the parent's accounting repeats upwards. A failure notice also reaches the
      // master, so "delivered" alone would let a failed child count as settled.
      row.gen.outcome = input.kind === 'settled' ? 'settled' : 'failed';
      if (input.account) row.subtree = input.account;
      h.writeRecord(row);
      // S54: a one-shot worker exits once its report is written, so its pane is reclaimed here — the
      // notice already carries the text. Only the generation that reported is reclaimed: the pane
      // this row points at now may be a live one.
      if (row.lifecycle === 'one-shot') {
        if (h.reclaim) h.reclaim(row);
        else void retirePane(h.terminal ?? terminalControlFromClient(h.client), row.gen.paneId);
      }
    }
  }
  h.ledger.markDelivered(input.seq, input.epoch);
}

export interface Poller {
  /** Resolves to whether the watch is armed; the loop itself runs detached. */
  startPoller(paneId: string, cwd: string, injectTs: number, description: string): Promise<boolean>;
  readonly pollers: Set<string>;
}

/** One request a pane's settle is judged against — its boundary, and the description that labels the
 *  notice. `id` is what an acceptance carries: a steer registers a new request for the same pane, so
 *  a notice buffered through the old one can tell that the row it announced is no longer its own. */
export interface PaneRequest {
  id: number;
  injectTs: number;
  description: string;
}

export function createPoller(h: PollerHost): Poller {
  const pollers = new Set<string>();
  const subScopes = new Map<string, { dispose: () => Promise<void> }>();
  /** Current tracked request per pane. startPoller refreshes it even while a poller runs: a
   * follow_up must judge settlement against its own injectTs, not the original request's. */
  const requestByPane = new Map<string, PaneRequest>();
  /** Request identities, minted per registration: the settlement's own identity is still the
   *  document instance (`address`, `at`) — this only says which request an acceptance answers. */
  let requestIds = 0;
  /** Settlements already handed over from a report document, keyed by (`address`, `at`) — the
   *  document instance (spec S7). The address identifies the generation and `at` identifies the
   *  settle, so a re-read of the same document is a repeat while a revived worker's own settlement
   *  is still delivered. */
  const deliveredReports = new Set<string>();
  const now = h.now ?? Date.now;
  const timeoutMs = h.policy?.subagentTimeoutMs ?? runtimePolicy.subagentTimeoutMs;
  const terminal = h.terminal ?? terminalControlFromClient(h.client);
  const watch = terminal.watchChildren();

  /**
   * The card a poller decision draws: a failure carries the same agent and elapsed fields a settle
   * does, so the two never read as different kinds of event.
   */
  const cardFor = (
    entry: TaskEntry | undefined,
    paneId: string,
    description: string,
    outcome: SettlementOutcome,
  ): SettlementCard => settlementCard({
    name: `${paneId} (${description})`,
    ...(entry ? { kind: entry.kind, startedAt: entry.createdAt } : {}),
    outcome,
    now: now(),
  });

  /** The worker as the watch sees it. A blind watch (disconnected) never settles or fails anything. */
  async function observe(paneId: string): Promise<{
    state: CoreStatus | 'exited' | null;
    alive: boolean;
    /** The core's turn counter: a settle happened iff it moved above zero (spec S2, S5). */
    turn: number | null;
    /** The core did not answer: this observation establishes nothing, not even that it is working. */
    blind: boolean;
    /** How the core says the terminal ended; null while it is alive, and when it keeps no record. */
    ending: TerminalEnding | null;
    /** The program's own status message (the first line of a `error` report, e.g. a 402). */
    statusMsg: string | null;
  }> {
    if (!watch.connected) return { state: null, alive: true, turn: null, blind: true, ending: null, statusMsg: null };
    let info: TerminalInfo | null | undefined = watch.get(paneId);
    if (!info) {
      // Not in the snapshot: a fresh spawn racing its `created` event, or a terminal that is gone.
      try {
        info = await terminal.getTerminal(paneId);
      } catch {
        // An unreachable socket must not be read as a dead terminal — and it is blindness, not work.
        return { state: null, alive: true, turn: null, blind: true, ending: null, statusMsg: null };
      }
    }
    if (!info || info.state === 'finished') {
      // The core's own word for the ending (S17): `reason` decides, `exit_code` rides along. A
      // terminal the core no longer lists leaves no record, which is a fact too — not silence.
      const ending = info ? { reason: info.reason, exitCode: info.exitCode } : null;
      return { state: 'exited', alive: false, turn: info?.turn ?? null, blind: false, ending, statusMsg: null };
    }
    return {
      state: info.status,
      alive: true,
      turn: info.turn ?? null,
      blind: false,
      ending: null,
      statusMsg: info.statusMsg ?? null,
    };
  }

  /** The row's owner is the request that opened it: a steer registers a new request for this pane
   *  (`rearmAfterSteer`), so an acceptance carrying an older one has no row left to stamp. */
  const ownsRow = (paneId: string, request: PaneRequest): boolean =>
    requestByPane.get(paneId)?.id === request.id;

  async function pollLoop(
    paneId: string,
    cwd: string,
    armed: PaneRequest,
  ): Promise<void> {
    const startedAt = now();
    let lastActivityAt = now();
    /** The settlement was announced and pi has not accepted it yet: the notice is RAM only, so the row
     *  is NOT delivered (no `consumedAt`) and must not be run over by the silence budget, nor be
     *  settled a second time from the same document. The ledger holds the fact meanwhile. */
    let awaitingAccept = false;
    /**
     * Announce one fact the master acts on. Order is the whole guarantee: the ledger line first (a
     * crash after it is a re-delivery, never a loss), then the notice, and the row and the cursor
     * only when pi took the message. 'retry' means the notice was refused: the fact stays in the
     * ledger under the same `(taskId, at)`, so the next wake repeats this same settlement instead of
     * forking it.
     */
    async function announce(input: {
      entry: TaskEntry;
      /** The request this fact answers. A steer during the buffer window replaces it, and the
       *  acceptance then leaves the row to the turn the steer opened. */
      request: PaneRequest;
      at: number;
      kind: SettlementEventKind;
      turn: number | null;
      notice: string;
      card: SettlementCard;
      /** The identity a batch keeps when it becomes rows (E1): pane, description, outcome, report. */
      row: NoticeRow;
      payloadRef?: string;
      /** S15: the account this fact carries, if any. Only a settlement states one, and only the
       *  generation that wrote it may have it recorded (see `acceptSettlement`). */
      account?: SubtreeAccount | null;
      /** A settled report whose first word is a question (`BLOCKED:`): it wakes even though it
       *  settled, and even when the task was declared background — its worker is stopped. */
      blocked?: boolean;
      /** The row already consumed its settlement: record the fact and its delivery without
       *  overwriting that settlement. */
      preserveRow?: boolean;
    }): Promise<'done' | 'retry'> {
      // S15/S18: what this child stated about its own subtree rides the same notice it explains,
      // so a master reads one level and no more (N2). A child that never settled states no numbers,
      // and says that instead — a delegating row that keeps `unaccounted` from the spawn is
      // exactly the mid-flight kill of S18.
      const account = input.account ?? input.entry.subtree ?? null;
      const notice = account ? `${input.notice}${formatSubtreeNote(account)}` : input.notice;
      const event = h.ledger.append({
        at: input.at,
        taskId: input.entry.taskId,
        pane: paneId,
        turn: input.turn,
        kind: input.kind,
        ...(input.payloadRef === undefined ? {} : { payloadRef: input.payloadRef }),
      });
      // The file this fact was written to: the acceptance below records its cursor there, and only
      // while the ledger still answers for that file (a notice can wait out a checkout change).
      tagNoticeRowSeq(input.row, event.seq);
      const epoch = h.ledger.epoch();
      awaitingAccept = true;
      try {
        await h.injectNotice(notice, paneId, input.card, () => {
          awaitingAccept = false;
          acceptSettlement(h, {
            taskId: input.entry.taskId,
            pane: paneId,
            at: event.at,
            seq: event.seq,
            epoch,
            kind: input.kind,
            account: input.account ?? null,
            stillOwnsRow: () => ownsRow(paneId, input.request),
            preserveRow: input.preserveRow === true,
          });
        }, input.row, {
          kind: input.kind === 'settled'
            ? (input.blocked === true ? 'blocked' : 'settled')
            : 'failed',
          blocking: input.entry.blocking !== false,
        });
      } catch {
        awaitingAccept = false;
        return 'retry';
      }
      return 'done';
    }
    /** Hand one settlement to the master: notice, then the delivery once pi accepted it. A refused
     *  notice is retried on the next wake — a rejected injection must not strand a finished worker as
     *  `running` with no notice, nor record a delivery that never happened.
     *
     *  There is no claim latch here: the settlement's identity IS the document instance (`address`,
     *  `at`), which `deliverDocument` checks before calling this. A claim keyed by request would
     *  swallow the worker's NEXT unrequested settle (a person typing in its pane, a queued steer)
     *  and consume a report it never announced. */
    async function handOver(
      entry: TaskEntry,
      closing: string | null,
      request: PaneRequest,
      /** The settlement's own identity: the document's `at` (or the observation's clock when there is
       *  no document). It is the `consumedAt` the row will carry and the ledger's dedupe key. */
      settledAt: number,
      turn: number | null,
      /** The report states a reason instead of a text (an error, a refused tool). A settlement
       *  notice over it would read as success. */
      failure: string | null = null,
      /** S15: the account the settlement states, when it stated one (a report document). It rides
       *  to the acceptance, which is the one place allowed to write the row, and only for its own
       *  generation. */
      account: SubtreeAccount | null = null,
    ): Promise<'done' | 'retry'> {
      // A generation's transcript is its own: only the document of the generation this row points
      // at may name it, or a stale report would repoint a live generation at a dead transcript.
      if (!entry.gen.sessionFile && entry.gen.paneId === paneId) {
        entry.gen.sessionFile = applyReportedSessionFile(
          entry.gen.sessionFile,
          await h.session.resolveSessionFile(paneId, cwd, undefined, { minMtimeMs: request.injectTs - 2_000 }),
        );
      }
      // `subagent output` may already have returned this exact report: point there, don't repeat it.
      const delivered = closing && entry.gen.reportDelivered?.fingerprint === reportFingerprint(closing)
        ? entry.gen.reportDelivered.at
        : null;
      const notice = failure !== null
        ? formatFailureNotice(`${paneId} (${request.description})`, failure)
        : buildSettlementNoticeText(`${paneId} (${request.description})`, closing, delivered);
      // What the batch keeps of this settlement when it becomes a row: the identity, and the report
      // text a byte budget may withhold. A report `output` already returned is not repeated here.
      const row: NoticeRow = delivered !== null
        ? {
            id: paneId, description: request.description, outcome: 'settled', body: null,
            note: `its report was already returned by subagent(action:"output") at `
              + `${new Date(delivered).toTimeString().slice(0, 8)}, so it is not repeated here`,
          }
        : failure !== null
          ? {
              id: paneId, description: request.description, outcome: 'failed', body: null,
              note: `no report — ${failure}; retry it with subagent(action:"retry")`,
            }
          : closing !== null
            ? { id: paneId, description: request.description, outcome: 'settled', body: closing }
            : {
                id: paneId, description: request.description, outcome: 'settled', body: null,
                note: 'it left no closing message',
              };
      return announce({
        entry,
        request,
        at: settledAt,
        kind: failure !== null ? 'failed' : 'settled',
        turn,
        notice,
        card: cardFor(entry, paneId, request.description, failure !== null ? 'failed' : 'settled'),
        row,
        payloadRef: reportDocName(paneId) ?? undefined,
        account,
        // The answer-or-BLOCKED contract: a first-line BLOCKED is a question waiting on the
        // master, not a result to file, so it wakes whatever the task declared.
        blocked: failure === null && closing !== null && closing.trimStart().startsWith('BLOCKED:'),
      });
    }

    /** Deliver this pane's report document when it holds an undelivered settlement of the current
     *  request (spec S6–S8, S23): one `doc.get`, no transcript read.
     *
     *  - `delivered` the report went out, the row is consumed;
     *  - `retry` the notice was refused (the master is mid-turn), so the next wake retries;
     *  - `duplicate` this settlement was already delivered — the same document instance;
     *  - `stale` the document answers an earlier request, not this one;
     *  - `foreign` the document belongs to another task;
     *  - `absent` no report document yet: nothing to settle, the silence budget owns the wait. */
    async function deliverDocument(
      entry: TaskEntry,
      request: PaneRequest,
    ): Promise<'delivered' | 'retry' | 'duplicate' | 'stale' | 'foreign' | 'absent'> {
      const read = await readReportDocument(h.client, paneId);
      const value = read.kind === 'read' ? read.value : null;
      if (!value) return 'absent';
      const plan = planReportDelivery({
        value,
        taskId: entry.taskId,
        address: paneId,
        sinceTs: request.injectTs,
        delivered: entry.deliveredReport ?? null,
        deliveredKeys: deliveredReports,
      });
      if (plan.kind !== 'deliver') return plan.kind;
      // A generation's transcript is its own: a document from another generation may not repoint
      // the row at a transcript that generation left behind (see `handOver`).
      if (!entry.gen.sessionFile && value.session && entry.gen.paneId === paneId) {
        entry.gen.sessionFile = value.session;
        h.writeRecord(entry);
      }
      // S15: the child's own statement of its subtree is stated here but RECORDED at acceptance,
      // like every other settlement fact, so it lands only on the generation that wrote the
      // document. A document with no counts says nothing about the row's account (a delegating row
      // keeps `unaccounted`).
      const account: SubtreeAccount | null = value.subtree
        ? { kind: 'counted', ...value.subtree }
        : null;
      // A document with no text states the reason instead (spec S8): an errored or refused turn has
      // no closing message, and the diagnosis — never the turn's stop word — is what the master can
      // act on.
      const failure = value.text === null ? (value.stopReason ?? null) : null;
      const handed = await handOver(
        entry, value.text, request, value.at, value.turn ?? null, failure, account,
      );
      if (handed === 'retry') return 'retry';
      deliveredReports.add(reportDeliveryKey(paneId, value.at));
      entry.deliveredReport = { address: paneId, at: value.at };
      return 'delivered';
    }

    await watch.ready();
    /** One notice per blocked episode, scoped to this watch: the host-wide set existed only because a
     *  re-armed watch could inherit another request's notice, and a watch cannot outlive its request. */
    let blockedNotified = false;
    /** Park length for wakes with nothing to settle: it doubles while the worker says nothing new and
     *  resets the moment anything changes — the watch's own events are the fast path, and a quiet
     *  worker (idle, blocked on a person) must not cost a wake a second. */
    let recheckMs = MIN_RECHECK_PARK_MS;
    let lastStamp: string | null = null;
    /** One blindness notice per episode: a watch that stays disconnected must not speak on every
     *  budget tick, and a reconnected one that goes blind again is news again. */
    let blindNotified = false;
    /** The instant the core's ending was first observed, held across a refused notice so the retry
     *  repeats the same fact: `(taskId, at)` is the ledger's key, so a retry never forks one ending
     *  into two pane-gone facts (E11). */
    let goneAt: number | null = null;
    /** Whether the row was already settled when this watch was armed. Such a watch was armed for
     *  nothing and ends at once. A row settled WHILE the loop runs does not end it: that worker's next
     *  settle (a person typing in its pane, a queued steer) writes a document, and S6 says the master
     *  must read it. */
    const armedConsumed = taskForPane(h.tasks, h.panes, paneId)?.gen.consumedAt !== null;
    /** The loop saw the settled worker alive while reading for a later settle. A pane that was
     *  already dead when its report arrived is the same ending as that settlement, not a death
     *  after it; only a death observed after the row was seen alive is its own fact. */
    let sawAliveConsumed = false;
    /** One error notice per error episode: a pi `error` status stays until the next turn starts. */
    let errorNotified = false;
    /** The generation's transcript can be mis-attributed at spawn (the `hresume` report lags, and the
     *  mtime fallback can adopt a PRE-EXISTING session), and that value is what `resume` restores and an
     *  existing pane is matched by. Repair it from the core's own report while the worker is here; a
     *  document's `session` field is the other, later repair. */
    const repairSessionFile = async (entry: TaskEntry, sinceTs: number): Promise<void> => {
      if (!entry.gen.sessionFile) return;
      const fixed = await h.session.reattributeStaleSessionFile(paneId, cwd, sinceTs, entry.gen.sessionFile);
      if (!fixed || fixed === entry.gen.sessionFile) return;
      entry.gen.sessionFile = fixed;
      h.writeRecord(entry);
    };
    try {
      while (true) {
        const current = requestByPane.get(paneId) ?? armed;
        const entry = taskForPane(h.tasks, h.panes, paneId);
        if (!entry || isRetired(entry) || isSpent(entry)) return;
        if (armedConsumed) return;

        // Read the version BEFORE the state: an event landing in between still wakes the park below.
        const seen = watch.version(paneId);
        const park = async (ms: number): Promise<boolean> => {
          const woke = await watch.changed(paneId, seen, Math.max(0, ms));
          return woke;
        };
        const { state, alive, turn, blind, ending, statusMsg } = await observe(paneId);
        // Back off only while the worker says nothing new: any change is news and resets the park.
        const stamp = `${state ?? '-'}:${turn ?? '-'}`;
        if (stamp === lastStamp) recheckMs = Math.min(MAX_RECHECK_PARK_MS, recheckMs * 2);
        else { recheckMs = MIN_RECHECK_PARK_MS; lastStamp = stamp; }
        // The loop's own observations refresh the display cache; a blind watch notes nothing, so a
        // stale snapshot can never overwrite a liveness the loop actually saw (S26).
        if (watch.connected) {
          h.noteObservation?.(paneId, {
            paneExists: alive,
            agentStatus: state === 'exited' ? null : state,
            lastActivityMs: null,
            at: now(),
          });
        }
        // Working is activity (the silence budget's heartbeat); `exited`/`unknown` carry no word to
        // act on, and `idle`/`done`/`error` are the states a report arrives in.
        const waitState: WaitState = state === 'exited' || state === 'unknown' || state === 'working' ? null : state;
        if (state === 'idle' || state === 'done' || state === 'error') {
          await repairSessionFile(entry, current.injectTs);
        }
        const gate = planBlockedGate(waitState, blockedNotified);
        if (gate.kind === 'stay-blocked') {
          if (gate.notify) {
            blockedNotified = true;
            const question = await h.session.readAskFlag(paneId);
            try {
              await h.injectNotice(buildBlockedGateNotice({ paneId, description: current.description, question }));
            } catch {
              /* list_agents can recover a missed notice */
            }
          }
          lastActivityAt = now(); // a person is being asked: waiting on them is not a stall
          await park(recheckMs);
          continue;
        }
        if (gate.kind === 'clear-gate') blockedNotified = false;

        // A real pi error (`state=error` is a run that ended with an error pi did not retry, e.g. a
        // 402 from the provider) wakes the master immediately instead of waiting out the silence
        // budget: the worker will sit there doing nothing until a person fixes the cause. The row is
        // settled failed so it stops holding the wake frontier, and stays actionable afterwards.
        if (state === 'error' && alive && !blind && !awaitingAccept) {
          if (!errorNotified) {
            const announced = await announce({
              entry,
              request: current,
              at: now(),
              kind: 'failed',
              turn,
              notice: formatWorkerErrorNotice({
                paneId,
                description: current.description,
                taskId: entry.taskId,
                reason: statusMsg,
              }),
              card: cardFor(entry, paneId, current.description, 'failed'),
              row: {
                id: paneId, description: current.description, outcome: 'failed', body: null,
                note: statusMsg && statusMsg.trim() !== ''
                  ? `pi stopped on an error: ${statusMsg.trim()}`
                  : 'pi stopped on an error with no message',
              },
            });
            if (announced === 'retry') {
              await park(recheckMs);
              continue;
            }
            errorNotified = true;
          }
          await park(timeoutMs);
          continue;
        }
        errorNotified = false;

        // A row already settled when this loop reached it keeps one reader and nothing else: the
        // worker's next settle (a person typing in its attachable pane, a queued steer) writes a
        // document, and S6 says the master must read it. A settlement announced but not yet accepted
        // is in the same state from the loop's point of view: the row is not delivered, and reading its
        // document again would only re-announce what the buffer already holds.
        // The wait is the silence budget, not a poll cadence — a new settle changes the core's status
        // first, and that event wakes this park, so an idle worker costs no RPCs (a `doc` event is no
        // help: spec S23 keeps them off this subscription).
        if (entry.gen.consumedAt !== null || awaitingAccept) {
          const landed = await deliverDocument(entry, current);
          if (isSpent(entry)) return;
          if (state === 'exited' || !alive) {
            // A settlement still buffered has its notice on the way; let acceptance stamp the row
            // first so the death below is reported after it, never instead of it.
            if (landed === 'retry' || entry.gen.consumedAt === null) {
              await park(recheckMs);
              continue;
            }
            if (h.isSuspendedPane?.(paneId)) return;
            if (!sawAliveConsumed) return;
            goneAt ??= now();
            const announced = await announce({
              entry,
              request: current,
              at: goneAt,
              kind: 'pane-gone',
              turn,
              notice: formatPaneClosedAfterSettleNotice({
                paneId,
                description: current.description,
                taskId: entry.taskId,
                ending,
              }),
              card: cardFor(entry, paneId, current.description, 'failed'),
              row: {
                id: paneId, description: current.description, outcome: 'closed', body: null,
                note: `settled, then its pane stopped: ${formatTerminalEnding(ending)}`,
              },
              preserveRow: true,
            });
            if (announced === 'retry') {
              await park(recheckMs);
              continue;
            }
            return;
          }
          if (alive) sawAliveConsumed = true;
          if (landed === 'retry') await park(recheckMs);
          else {
            lastActivityAt = now();
            await park(timeoutMs);
          }
          continue;
        }

        // ── the report document: the settlement channel (spec S6–S8, S23) ──
        // Read on any wake that does not say the worker is mid-turn. A pane that has exited is
        // included: its document may hold a complete report, and announcing "stopped before
        // settling" over a written report would turn a finished worker into a failure.
        if (state !== 'working' && state !== 'blocked') {
          const doc = await deliverDocument(entry, current);
          if (doc === 'retry') {
            await park(recheckMs);
            continue;
          }
          if (doc === 'delivered') continue; // the consumed-row reader above takes over on the next pass
          // `duplicate`, `stale`, `foreign` and `absent` fall through: the document says nothing about
          // THIS request, so the silence budget below owns the wait.
        }

        // A blind watch is never a heartbeat, so the budget can expire under it — and the notice
        // below says blindness, not silence. One notice per blind episode, as with the blocked gate.
        if (!blind) blindNotified = false;
        const tick = planSilenceTick({ waitState, blind, paneAlive: alive, now: now(), lastActivityAt, timeoutMs, turn });
        if (tick.refreshActivity) lastActivityAt = now();
        if (tick.action === 'watch-blind') {
          if (!blindNotified) {
            blindNotified = true;
            try {
              await h.injectNotice(formatBlindWatchNotice({
                paneId,
                description: current.description,
                blindSeconds: Math.round((now() - lastActivityAt) / 1000),
                startedAtIso: new Date(startedAt).toISOString(),
              }), paneId, cardFor(entry, paneId, current.description, 'failed'));
            } catch { /* non-fatal */ }
          }
          // Not consumed: blindness establishes nothing about the worker, so the row must stay
          // running for the settlement a reconnect can still deliver. Nothing enters the ledger
          // either: no fact was established.
          await park(recheckMs);
          continue;
        }
        if (tick.action === 'pane-closed') {
          // The pane going is a native fact, not a guess: it is announced like a settlement and, like
          // one, is recorded as delivered only when pi accepted it. It is announced the moment it is
          // OBSERVED — the budget's expiry has nothing to do with it, and a kill observed now must
          // not wait it out (E11).
          goneAt ??= now();
          const how = formatTerminalEnding(ending);
          const announced = await announce({
            entry,
            request: current,
            at: goneAt,
            kind: 'pane-gone',
            turn,
            notice: formatPaneClosedNotice({
              paneId,
              description: current.description,
              taskId: entry.taskId,
              ending,
              elapsedMs: goneAt - entry.createdAt,
            }),
            card: cardFor(entry, paneId, current.description, 'failed'),
            row: {
              id: paneId, description: current.description, outcome: 'closed', body: null,
              note: `stopped before settling: ${how}`,
            },
          });
          // A refused notice is retried under the same identity (the ledger dedupes it), never
          // dropped: a fact the master could not be told yet is not a fact nobody needs to know.
          if (announced === 'retry') {
            await park(recheckMs);
            continue;
          }
          return;
        }
        if (blind) {
          // Already reported once; keep watching at the retry cadence so a reconnect is noticed.
          await park(recheckMs);
          continue;
        }
        if (tick.action === 'silence-timeout' || tick.action === 'settled-without-report') {
          // The budget ends the wait, not the supervision: the row is delivered here, and the master
          // is told which of the two endings this was. The watch stays alive — this is the only master-side reader of
          // `piher.rep.*`, and a worker that settles again (a person typing in its attachable pane, a
          // queued steer) still has a report to deliver (S6/S21).
          const notice = tick.action === 'silence-timeout'
            ? formatSettleTimeoutNotice({
              paneId,
              description: current.description,
              idleSeconds: Math.round((now() - lastActivityAt) / 1000),
              startedAtIso: new Date(startedAt).toISOString(),
            })
            : formatNoReportNotice({
              paneId,
              description: current.description,
              turn: turn ?? 0,
              idleSeconds: Math.round((now() - lastActivityAt) / 1000),
            });
          await announce({
            entry,
            request: current,
            at: now(),
            kind: 'failed',
            turn,
            notice,
            card: cardFor(entry, paneId, current.description, 'failed'),
            // The budget's two endings are not settlements, so the row must not read as one.
            row: {
              id: paneId,
              description: current.description,
              outcome: tick.action === 'silence-timeout' ? 'no-progress' : 'no-report',
              body: null,
              note: tick.action === 'silence-timeout'
                ? `silent for ${Math.round((now() - lastActivityAt) / 1000)}s; it may still be working`
                : `turn ${turn ?? 0} ran and no report document reached piher`,
            },
          });
          continue;
        }
        await park(Math.min(recheckMs, timeoutMs - (now() - lastActivityAt)));
      }
    } finally {
      pollers.delete(paneId);
    }
  }

  /**
   * Arm this pane's settlement watch. Resolves to whether the watch is armed — not to when it ends: a
   * watch outlives the settlement that consumes its row (it keeps reading the worker's later reports,
   * spec S6), so the loop runs detached and its lifetime is not a caller's to await. Callers that
   * must not claim more than happened (recovery, which announces "re-armed") read the boolean.
   */
  async function startPoller(
    paneId: string,
    cwd: string,
    injectTs: number,
    description: string,
  ): Promise<boolean> {
    // Always refresh first: a follow_up arriving while the spawn poller still runs must move
    // settlement judgment to the new request instead of being dropped by the has() guard. The new
    // identity is the point: a notice buffered under the old request must not settle this one.
    const sinceTs = Math.max(0, injectTs - REQUEST_BOUNDARY_SLACK_MS);
    const request: PaneRequest = { id: (requestIds += 1), injectTs: sinceTs, description };
    requestByPane.set(paneId, request);
    if (pollers.has(paneId)) return true; // an armed watch already reads this pane
    pollers.add(paneId);
    try {
      if (!subScopes.has(paneId)) {
        const fiber = await mountSubagentScope(h.sessionRoot, paneId, {
          onDispose: () => { pollers.delete(paneId); },
        });
        subScopes.set(paneId, fiber);
      }
    } catch (err) {
      pollers.delete(paneId);
      console.error(`piher: subagent watch for ${paneId} could not be armed: ${(err as Error)?.message ?? err}`);
      return false;
    }
    void (async () => {
      try {
        await pollLoop(paneId, cwd, request);
      } catch (err) {
        console.error(`piher: subagent poller ${paneId} crashed: ${(err as Error)?.message ?? err}`);
      } finally {
        pollers.delete(paneId);
        const fiber = subScopes.get(paneId);
        subScopes.delete(paneId);
        try { await fiber?.dispose(); } catch { /* already gone */ }
      }
    })();
    return true;
  }

  return { startPoller, pollers };
}

/* ── replay after a restart ─────────────────────────────────────── */

/** What the ledger's `payloadRef` still holds, when it holds exactly this settlement: the report body,
 *  or the reason the turn left no text. A document written by a later settle is not this event's
 *  payload, so it is not passed off as one. */
async function readReplayBody(
  h: PollerHost,
  event: SettlementEvent,
): Promise<{ report: string | null; reason: string | null }> {
  if (event.payloadRef === undefined) return { report: null, reason: null };
  try {
    const read = await readReportDocument(h.client, event.pane);
    const value = read.kind === 'read' ? read.value : null;
    if (!value || value.taskId !== event.taskId || value.at !== event.at) return { report: null, reason: null };
    return {
      report: value.text,
      reason: value.text === null ? (value.stopReason ?? null) : null,
    };
  } catch {
    return { report: null, reason: null };
  }
}

/** Record a re-delivery: the row's accepted settlement and the cursor, in that order, for the reason
 *  `acceptSettlement` gives. A one-shot settlement is reclaimed here as well: the pane it names is
 *  spent, and a `send` cannot revive it. `epoch` is the file the replay read the event from: a ledger
 *  that was re-pointed while the batch went out records none of it. */
function acceptReplay(h: PollerHost, event: SettlementEvent, epoch: number): void {
  const row = h.tasks.get(event.taskId);
  // S15/S18: a replayed fact belongs to the generation named in it. A row that has moved on — a
  // revive since the fact was written — must not read as settled on an older generation's word, or
  // a restart would undo exactly what the generation swap clears.
  if (row && row.gen.paneId === event.pane) {
    // A pane that died after its settlement was consumed reports a death, not the task's result:
    // keep the accepted settlement and record only what ended.
    const postSettleDeath = event.kind === 'pane-gone' && row.gen.consumedAt !== null;
    if (!postSettleDeath) {
      row.gen.consumedAt = event.at;
      row.gen.outcome = event.kind === 'settled' ? 'settled' : 'failed';
      h.writeRecord(row);
      if (row.lifecycle === 'one-shot') {
        if (h.reclaim) h.reclaim(row);
        else void retirePane(h.terminal ?? terminalControlFromClient(h.client), row.gen.paneId);
      }
    }
  }
  h.ledger.markDelivered(event.seq, epoch);
}

/**
 * Deliver what the ledger holds and the master never read (E1): every settlement fact after the
 * cursor, minus the ones this session's records already carry as accepted. Called on `session_start`
 * and `session_tree`, after the records are restored — a `/reload`, a crash or a compaction is the
 * same case, because what was lost is exactly what the notice buffer kept in RAM.
 *
 * One delivery, not one per settlement: at a start the master is idle, so a notice injected per event
 * would go out alone with its own turn — N settlements for N turns, the fan-out the batch exists to
 * avoid. The replay therefore plans the same batch the live path plans (`planNoticeBatch`: a row per
 * settlement, bodies budgeted, one `reports` pointer) and hands it over once. A lone settlement is
 * still its own text, and the replay's own wording rides in the row's note, so a batch row still says
 * this is a first delivery and not a new settlement.
 *
 * Returns how many settlements were carried. A refused batch records nothing, so its seqs stay above
 * the cursor and the next start tries again: at-least-once, deduplicated by `(taskId, at)`.
 */
export async function replaySettlements(h: PollerHost): Promise<number> {
  const now = h.now ?? Date.now;
  const plan = planLedgerReplay({
    events: h.ledger.events(),
    deliveredSeq: h.ledger.deliveredSeq(),
    settledThroughAt: (taskId) => {
      const row = h.tasks.get(taskId);
      // A task this session never held has no accepted settlement to compare with: the ledger is the
      // only record left, which is what makes it worth keeping.
      if (!row) return -1;
      // A retired task is final: its history is not re-announced.
      if (isRetired(row)) return Number.POSITIVE_INFINITY;
      return row.gen.consumedAt ?? -1;
    },
  });
  /** Everything the one delivery will carry: the notice as a lone settlement would say it, the row a
   *  batch keeps of it, and the card only a batch of one renders. */
  const carried: Array<{
    event: SettlementEvent;
    content: string;
    row: NoticeRow;
    card: SettlementCard;
  }> = [];
  for (const event of plan) {
    const row = h.tasks.get(event.taskId);
    const { report, reason } = await readReplayBody(h, event);
    // Whether the pane id still addresses this task: after a retire and a reused id it addresses
    // the new one, and every read call the notice prints would return that task's work instead.
    const owner = h.panes.get(event.pane);
    const paneReused = owner !== undefined && owner !== event.taskId;
    const taskNote = `task ${event.taskId}`;
    const reuseNote = paneReused
      ? `; its pane ${event.pane} now belongs to another task, so the pointer above is not its report`
      : '';
    const content = formatReplayNotice({
      seq: event.seq,
      paneId: event.pane,
      taskId: event.taskId,
      description: row?.description ?? '',
      at: event.at,
      kind: event.kind,
      hasPayloadRef: event.payloadRef !== undefined,
      report,
      reason,
      paneReused,
      afterSettle: event.kind === 'pane-gone' && row?.gen.consumedAt != null,
    });
    const card = settlementCard({
      name: `${event.pane}${row?.description ? ` (${row.description})` : ''}`,
      ...(row ? { kind: row.kind, startedAt: row.createdAt } : {}),
      outcome: event.kind === 'settled' ? 'settled' : 'failed',
      now: now(),
    });
    const note = reason === null
      ? `re-delivered from the piher ledger (seq ${event.seq}, ${taskNote})${reuseNote}: this is its first delivery`
      : `re-delivered from the piher ledger (seq ${event.seq}, ${taskNote}) and it FAILED (${reason})`
        + `${reuseNote}: this is its first delivery`;
    const carriedRow: NoticeRow = {
      id: event.pane,
      description: row?.description ?? '',
      // The row says what the fact was, as the live delivery does: a pane that went is `closed`,
      // not a failure, and the budget's endings are failures of the wait, not of the task.
      outcome: event.kind === 'settled' ? 'settled' : event.kind === 'pane-gone' ? 'closed' : 'failed',
      body: report,
      note,
    };
    tagNoticeRowSeq(carriedRow, event.seq);
    carried.push({ event, content, card, row: carriedRow });
  }
  const batch = planNoticeBatch(carried.map(({ content, row }) => ({ content, row })));
  if (batch === null || batch.text === '') return 0;
  // A batch of one keeps the address and the card a lone settlement has always carried; a real batch
  // has no single card to draw.
  const lone = carried.length === 1 ? carried[0]! : null;
  // The file this batch was planned from. A `repoint` while it is being handed over (a session
  // checkpoint mid-await) makes these seqs another file's business.
  const epoch = h.ledger.epoch();
  try {
    await h.injectNotice(batch.text, lone?.event.pane, lone?.card, () => {
      // pi took the whole batch as one message, so the whole batch is recorded as one step: a crash
      // between two of these must not leave half of a message the master read above the cursor.
      const group = h.ledger.openBatch();
      try {
        for (const { event } of carried) acceptReplay(h, event, epoch);
      } finally {
        group.end();
      }
    });
  } catch {
    // The cursor stays below every seq this batch carried: the next start re-delivers instead of
    // dropping them.
    return 0;
  }
  return carried.length;
}
