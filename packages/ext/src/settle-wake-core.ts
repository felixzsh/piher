/**
 * Settled-wake decision (prevents wake storms): a settle wake that injects messages creates a
 * self-triggering loop (settle → notice → new run → settle → …) that even ESC cannot break, so an
 * aborted previous turn injects nothing and a running set is announced once, re-announced only after
 * D96_REPEAT_NOTICE_MS or when the set changes.
 */

export const ABORT_STOP_REASON = 'aborted';

/** pi/provider failure stop. pi auto-retries these, so the run has not settled for the user. */
export const ERROR_STOP_REASON = 'error';

/** D96: cooldown before repeating a notice for the same running set. */
export const D96_REPEAT_NOTICE_MS = 10 * 60_000;

export interface SettleWakeInput {
  /** stopReason of the last assistant turn (null = treated as natural completion). */
  lastStopReason: string | null;
  /**
   * pi ≥ 1.1 carries `aborted` on agent_settled itself: authoritative for runs cancelled without a
   * final assistant message (ESC mid-tool), where stopReason tracking sees a stale natural reason.
   */
  aborted?: boolean;
  running: ReadonlyArray<{ paneId: string }>;
  lastNoticeKey: string | null;
  lastNoticeAt: number;
  now: number;
}

export interface SettleWakePlan {
  /** false means this settlement stays silent and emits no wake-up message. */
  wake: boolean;
  notice: boolean;
  /** New set key; empty running set → null. */
  noticeKey: string | null;
  noticeAt: number;
}

export function planSettleWake(input: SettleWakeInput): SettleWakePlan {
  if (input.aborted === true || input.lastStopReason === ABORT_STOP_REASON) {
    return {
      wake: false,
      notice: false,
      noticeKey: input.lastNoticeKey,
      noticeAt: input.lastNoticeAt,
    };
  }
  const key = input.running.length === 0 ? null : input.running.map((s) => s.paneId).sort().join(',');
  if (key === null) {
    return { wake: true, notice: false, noticeKey: null, noticeAt: input.lastNoticeAt };
  }
  const newSet = key !== input.lastNoticeKey;
  const cooled = input.now - input.lastNoticeAt >= D96_REPEAT_NOTICE_MS;
  const notice = newSet || cooled;
  return { wake: true, notice, noticeKey: key, noticeAt: notice ? input.now : input.lastNoticeAt };
}

/** What one notice is, for the wake decision. `settled` is a plain successful report;
 *  `blocked` is a report that asks for a decision (`BLOCKED:`) or a worker waiting on one;
 *  `failed` produced no report at all; `warning` is every other notice (blind watch, spawn
 *  failure, a re-delivered fact). Only `settled` can ever be stored silently: the other three
 *  name a worker that is stopped, broken, or unseen, and silence about them is a stall. */
export type NoticeWakeKind = 'settled' | 'blocked' | 'failed' | 'warning';

export interface NoticeWakeInfo {
  kind: NoticeWakeKind;
  /** The spawner's own declaration for this task (`blocking: false` at spawn): its report is
   *  background, so it never holds the frontier. Absent means blocking — the safe default for
   *  every notice that predates the declaration. */
  blocking: boolean;
  /** Explicit wake decision for a notice whose own semantics fix it (a terminal exit wakes per
   *  `blocking`; a check-in never wakes). Absent lets the shared policy decide. */
  wake?: boolean;
}

export interface NoticeWakeInput {
  info: NoticeWakeInfo;
  /** Blocking tasks still running after this delivery's batch is set aside. */
  barrierPendingAfter: number;
  /** Every task still running after this delivery's batch is set aside. */
  totalPendingAfter: number;
}

/**
 * Whether one settlement delivery wakes the master (a new LLM turn) or is only stored in its
 * context for the next turn it already has (`wake: false`). Decided here, by counts the caller
 * measured, never by asking the model: a turn spent deciding is the turn this exists to save.
 * A plain settlement wakes only when it closes something — the last blocking task, or the last
 * task of any kind. Everything else waits: it rides the frontier wake, a blocked/failed wake,
 * or the person's own next prompt, whichever comes first. */
export function planNoticeWake(input: NoticeWakeInput): { wake: boolean } {
  if (input.info.wake !== undefined) return { wake: input.info.wake };
  if (input.info.kind !== 'settled') return { wake: true };
  if (input.info.blocking && input.barrierPendingAfter === 0) return { wake: true };
  if (input.totalPendingAfter === 0) return { wake: true };
  return { wake: false };
}

/**
 * Whether a just-settled run has anything to report at all. A user abort ('aborted') settles a run
 * that may re-run, and an 'error' stop is an upstream failure pi retries — reporting then says
 * "finished, nothing to say" over live work, and a one-shot would exit on it, so the real closing
 * message could never arrive.
 */
export function reportsSettlement(input: {
  /** pi ≥ 1.1 agent_settled.aborted: the run was cancelled — the closing message may still come after a re-run. */
  aborted?: boolean;
  lastStopReason: string | null;
}): boolean {
  return input.aborted !== true
    && input.lastStopReason !== ABORT_STOP_REASON
    && input.lastStopReason !== ERROR_STOP_REASON;
}
