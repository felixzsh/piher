/**
 * D92 settlement-notice buffer: `sendUserMessage(followUp)` only delivers when the agent has no
 * more tool calls, so a long master run would queue every settlement and flood at the end. Buffer
 * while busy; flush at turn_end (steer) / agent_settled (followUp).
 *
 * A flush is a batch, and a batch is not a sample of itself (E1): every settlement in it gets a row
 * carrying its pane, its description and the size of its report, however many arrived. Only report
 * TEXT is budgeted — a body travels verbatim while it fits, and a body that does not fit is owed
 * to the next delivery, which brings it whole, alone if it must be (S28).
 *
 * There is deliberately no session-lifetime ceiling on top of the per-delivery rate: the rate is
 * what bounds one turn, report economy bounds each report at its source (S31), and compaction
 * bounds the context itself. A lifetime quota only degraded long orchestrator sessions to
 * pointers forever (retired E6, 2026-12-10) without reclaiming anything already delivered.
 */

import type { SettlementCard } from './settlement-card.ts';
import type { OwedBody } from './settlement-ledger.ts';
import { integerOption } from './options.ts';
import { planNoticeWake, type NoticeWakeInfo } from './settle-wake-core.ts';

export type { NoticeWakeInfo } from './settle-wake-core.ts';

/** Running counts after a delivery's batch is set aside: how many blocking tasks are still out,
 *  and how many tasks of any kind. The wake planner reads only these two numbers. */
export interface NoticePendingCounts {
  barrierPending: number;
  totalPending: number;
}

export type NoticeSendMode = 'steer' | 'followUp';

/** Report bytes one batch carries inline by default; `PIHER_NOTICE_BODY_BUDGET_BYTES` overrides it.
 *  4 KB is the measured trade (plan L10): ten median reports (374 B) travel whole, and no p90 report
 *  (8,108 B) does — the fan-out case either way, with every settlement still named. */
export const NOTICE_BODY_BUDGET_BYTES = 4096;

/** The delivery budget a process reads: the registry default, or the environment's value. */
export function noticeBodyBudgetBytes(env: NodeJS.ProcessEnv = process.env): number {
  return integerOption('PIHER_NOTICE_BODY_BUDGET_BYTES', env);
}

/** The parts of a settlement a batch row needs, and the only ones a byte budget may touch. `id`,
 *  `description` and `outcome` are identity: they are printed for every settlement in the batch.
 *  `body` is the worker's own text, and it is what the budget buys. */
export interface NoticeRow {
  /** The ledger fact this row answers for, when the row is not a live settlement: `inbox` prints it
   *  so a fact can be named by seq. Absent for the live delivery, whose text is unchanged without
   *  it. */
  seq?: number;
  /** Pane / agent id — also the address its report document is named after. */
  id: string;
  /** What the worker was asked to do, in the words `list` prints. */
  description: string;
  /** The word the row prints for what happened: one settlement's own outcome, the budget's
   *  non-settlement endings (`no-progress`, `no-report`), or a terminal notice's ending. */
  outcome: 'settled' | 'failed' | 'closed' | 'no-progress' | 'no-report' | 'exited' | 'blocked' | 'check-in';
  /** Which mechanism produced the row (S18); absent reads as settlement for older facts. */
  source?: 'settlement' | 'terminal';
  /** The shared ledger seq of the notice this row belongs to: lets an inline body advance the
   *  body cursor without printing the seq in the row. */
  bodySeq?: number;
  /** The report text, or null when this row carries none (see `note`). */
  body: string | null;
  /** One line for a row with no body: why there is none. Never withheld — it is a diagnosis, not
   *  report text. */
  note?: string;
}

/** One pending notice as a batch sees it. */
export interface NoticeDelivery {
  /** The notice as a lone settlement delivers it: the exact text of a batch of one. */
  content: string;
  row?: NoticeRow;
}

/** What one delivery decided: the text, and which reports travelled (`inline`) against which are now
 *  owed to the next delivery (`withheld`) — the tests assert completeness through these, not by
 *  parsing the text. */
export interface NoticeBatchPlan {
  text: string;
  inline: string[];
  withheld: string[];
  /** Report bytes this delivery carried inline. */
  inlineBytes: number;
  /** The last owed seq this delivery carried: an upper bound for the body cursor, never a claim
   *  that earlier bodies were paid. */
  bodiesThrough?: number;
  /** Every notice seq whose body obligation this delivery settled (in arrival order). */
  bodySeqs: number[];
  /** What this delivery says about the report text it could not carry. The buffer passes the last one
   *  back in, so a delivery that repeats it adds no line. */
  withholding: WithholdingState;
}

/** What a delivery says about the report text it could not carry: the bodies a later delivery still
 *  owes. A delivery whose state is the previous delivery's has nothing to add, so it adds no line. */
export interface WithholdingState {
  /** Sorted ids a later delivery still owes — the promise line's content. */
  promised: string[];
}

/** A delivery that owes nothing and withholds nothing: what a lone settlement leaves behind. */
const NOTHING_HELD: WithholdingState = { promised: [] };

/** Whether two deliveries say the same thing about withheld text. */
function sameWithholding(a: WithholdingState, b: WithholdingState): boolean {
  return a.promised.length === b.promised.length
    && a.promised.every((id, i) => id === b.promised[i]);
}

/** One call that reads a report whose body is not in the delivery. The address is the pane id, so
 *  the call needs no search: the same `output` path a lone settlement already uses (G10). */
export function reportPointer(id: string, indent = '  '): string {
  return `${indent}full report: subagent(action:"output", agentId:"${id}")`;
}

/** A body that owes the master: `seq` is its ledger fact, and the order it arrives in is `seq` order. */
export type { OwedBody };

/** How a delivery that could not carry every body answers for them. It names no call, because there
 *  is nothing to call: the next delivery brings them (S27/S28). The count is the promise — so it is
 *  only said of a body a later delivery can still pay for. */
export function pendingBodiesLine(withheld: readonly string[]): string {
  const n = withheld.length;
  return `${n} report${n === 1 ? ' body' : ' bodies'} withheld above: the next delivery brings`
    + `${n === 1 ? ' it' : ' them'} in arrival order.`;
}

/** One owed body as its own block: the row already went out, so this only has to say whose text it is. */
function formatOwedBody(body: OwedBody): string {
  const label = body.kind === 'terminal' ? 'terminal output sent earlier' : 'report sent earlier';
  return `${body.id} · ${label}\n${body.text}`;
}

/** How a batch describes one row: identity first, then what the delivery did with its report. A row
 *  that carries the fact's `seq` names it before the address, so a listed fact is addressable.
 *  Exported for `inbox`, which renders ledger facts with the very same row a batch would print. */
/** Remember the ledger seq behind a row without adding a visible field to the row a test
 *  (or an older consumer) compares. */
export function tagNoticeRowSeq(row: NoticeRow, seq: number): void {
  if (row.bodySeq === seq) return;
  Object.defineProperty(row, 'bodySeq', { value: seq, enumerable: false, configurable: true, writable: true });
}

export function formatNoticeRow(row: NoticeRow): string {
  const description = row.description === '' ? '(no description)' : row.description;
  const report = row.body === null ? 'no report' : `${Buffer.byteLength(row.body, 'utf8')} B`;
  const seq = row.seq === undefined ? '' : `#${row.seq} · `;
  return `${seq}${row.id} · ${description} · ${row.outcome} · ${report}`;
}

/** Plan one delivery: empty → null (nothing to send); a batch of one → its own text, byte for byte.
 *
 *  Bodies travel as a **strict prefix** in arrival order: once one does not fit, none behind it does.
 *  First-fit would fill the remaining space with a smaller later body, and then the body cursor could
 *  not be a prefix — an earlier body would still be owed below a later one already delivered. Bodies
 *  owed from earlier deliveries go first, because they are older and must not be starved by a stream
 *  of new settlements. A body bigger than the per-delivery budget leaves **alone and whole** as the
 *  first body of a delivery (S28), so every withheld body is payable by some later delivery and the
 *  promise line can always be kept. `previous` is what the last delivery said about withheld text:
 *  a delivery that would only repeat it adds no line. */
export function planNoticeBatch(
  notices: readonly NoticeDelivery[],
  bodyBudget: number = NOTICE_BODY_BUDGET_BYTES,
  owed: readonly OwedBody[] = [],
  previous?: WithholdingState | null,
): NoticeBatchPlan | null {
  if (notices.length === 0 && owed.length === 0) return null;
  const inline: string[] = [];
  const withheld: string[] = [];
  const blocks: string[] = [];
  // A lone settlement is not a batch: it keeps the text (and the card) it has always had, and the
  // per-delivery budget does not cut it. With bodies owed from before it is no longer lone.
  const lone = notices.length === 1 && owed.length === 0 ? notices[0] : undefined;
  if (lone !== undefined) {
    const row = lone.row;
    const bytes = row?.body == null ? 0 : Buffer.byteLength(row.body, 'utf8');
    if (row?.body != null) inline.push(row.id);
    return {
      text: lone.content,
      inline,
      withheld,
      inlineBytes: bytes,
      bodySeqs: row?.bodySeq !== undefined ? [row.bodySeq] : [],
      withholding: NOTHING_HELD,
    };
  }
  const allowance = bodyBudget;
  /** A body bigger than one delivery can carry is only ever carried alone — never inline in a batch,
   *  which is the budget's own rule — so the debt drains one body per delivery instead of promising
   *  forever a fit that no batch can provide. The first body of a delivery is therefore measured
   *  against no cap at all: it leaves whole or not at all. */
  const cap = (): number => (blocks.length === 0 ? Number.POSITIVE_INFINITY : allowance);
  let spent = 0;
  /** Once a body fails to fit, every later body waits: the cursor is a prefix, not a set. */
  let sealed = false;
  let bodiesThrough: number | undefined;
  const bodySeqs: number[] = [];
  const owedBytes = owed.map((body) => Buffer.byteLength(body.text, 'utf8'));
  for (const [i, body] of owed.entries()) {
    const bytes = owedBytes[i] as number;
    if (spent + bytes > cap()) {
      sealed = true;
      break;
    }
    spent += bytes;
    blocks.push(formatOwedBody(body));
    bodiesThrough = body.seq;
    bodySeqs.push(body.seq);
  }
  for (const notice of notices) {
    const row = notice.row;
    // A notice with no row (a pane-closed or blind-watch warning) is one line of identity already.
    if (!row) {
      blocks.push(notice.content);
      continue;
    }
    const lines = [formatNoticeRow(row)];
    if (row.body !== null) {
      const bytes = Buffer.byteLength(row.body, 'utf8');
      if (!sealed && spent + bytes <= allowance) {
        spent += bytes;
        inline.push(row.id);
        lines.push(row.body);
      } else {
        sealed = true;
        withheld.push(row.id);
      }
    } else {
      // No body in this row: name the read that gets what the worker did, whatever the ending was.
      lines.push(reportPointer(row.id));
    }
    if (row.note !== undefined) lines.push(row.note);
    blocks.push(lines.join('\n'));
  }
  // Bodies that travelled inline (or rows that had none) pay their ledger seq in order; a withheld
  // body seals the prefix so the debt below it is never skipped. Only rows carrying a seq move the
  // cursor, so hand-built notices in tests stay exactly as they were.
  let prefixOpen = true;
  for (const notice of notices) {
    const row = notice.row;
    if (!row || row.bodySeq === undefined) continue;
    if (row.body !== null && !inline.includes(row.id)) { prefixOpen = false; continue; }
    if (!prefixOpen) break;
    if (bodiesThrough === undefined || row.bodySeq > bodiesThrough) bodiesThrough = row.bodySeq;
    bodySeqs.push(row.bodySeq);
  }
  /** Every withheld body is promised: a later delivery can always carry it, alone if need be. */
  const promised = [...withheld].sort();
  const state: WithholdingState = { promised };
  // The same state twice is not news. A delivery that carries no report and says what the last one
  // said adds no withheld line — the rows and the pointers are the whole message.
  const repeats = previous != null && sameWithholding(state, previous)
    && inline.length === 0 && bodiesThrough === undefined;
  if (promised.length > 0 && !repeats) blocks.push(pendingBodiesLine(promised));
  return {
    text: blocks.join('\n\n'),
    inline,
    withheld,
    inlineBytes: spent,
    bodySeqs,
    withholding: state,
    ...(bodiesThrough === undefined ? {} : { bodiesThrough }),
  };
}

export type NoticeSource = 'settlement' | 'terminal';

/** What a single notice delivery needs to keep its own channel (terminal card details vs the
 *  settlement card). Absent means a settlement notice. */
export interface NoticeDeliveryMeta {
  kind: NoticeSource;
  details?: unknown;
  /** Terminal ownership identity, so a kill/removal can drop its buffered notice. */
  terminalId?: string;
  startedAt?: number;
}

export interface NoticeBatchMeta {
  kind: 'batch';
  allTerminal: boolean;
  announcements: ReadonlyArray<NoticeDeliveryMeta>;
}

export type NoticeSendMeta = NoticeDeliveryMeta | NoticeBatchMeta;

export interface NoticeFlushOptions {
  /** Flush only notices and owed bodies of these sources, leaving the rest queued. */
  sources?: readonly NoticeSource[];
}

export interface NoticeBuffer {
  /** Hand one notice over. Resolving means the buffer has it — buffered while busy, or handed to pi.
   *  `row` is what a batch needs to keep this settlement legible once the batch is a list of rows.
   *  `onAccepted` fires only when pi actually took the message, which is the only moment a delivery
   *  may be recorded (a buffered notice is RAM, and RAM does not survive a `/reload`). */
  deliverNotice(
    content: string,
    paneId?: string,
    card?: SettlementCard | null,
    onAccepted?: () => void,
    row?: NoticeRow,
    wake?: NoticeWakeInfo,
    meta?: NoticeDeliveryMeta,
  ): Promise<void>;
  flush(mode: NoticeSendMode, options?: NoticeFlushOptions): Promise<void>;
  /** Drop buffered notices that have not been delivered yet (a terminal killed or removed). */
  dropPending(predicate: (entry: { paneId?: string; meta?: NoticeDeliveryMeta }) => boolean): void;
  /** E8: hold everything, including a flush, until the compaction's cut is done. A settlement that
   *  arrives in the window is RAM for a moment and a ledger fact forever; it is delivered after the
   *  cut instead of being summarized away with the prefix. */
  pause(): void;
  resume(): void;
  paused(): boolean;
}

export function createNoticeBuffer(opts: {
  /** True while the agent is in a turn, or after an abort that must not wake a new run. */
  isBusy: () => boolean;
  /** The batch's report-text budget; a process reads `PIHER_NOTICE_BODY_BUDGET_BYTES` here, and a
   *  test passes the number it asserts on. */
  bodyBudgetBytes?: number;
  /** One collapsed body; the card describes a single settlement and is omitted for a batch. False
   *  means pi was not given the message (a host with no send method), so nothing may be recorded.
   *  `wake` false stores the message in the master's context without starting a turn. */
  send: (
    content: string,
    mode: NoticeSendMode,
    card?: SettlementCard,
    wake?: boolean,
    meta?: NoticeSendMeta,
  ) => Promise<boolean | void>;
  /** Running counts with the given panes set aside (the batch being delivered). Absent means no
   *  ledger is mounted, so nothing is pending and every delivery wakes, as before. */
  pendingCounts?: (excludePanes: ReadonlySet<string>) => NoticePendingCounts;
  /** Open one acceptance batch for a multi-notice delivery: the arguments are what the batch records
   *  on the acceptance side, and `end` closes it. A batch pi took as a single message must be one
   *  cursor step, or a crash between two handlers would re-deliver the rest of a message the master
   *  already read. Absent (a buffer with no ledger behind it) keeps one step per notice. */
  openBatch?: () => { end(): void } | null;
  /** E14: the bodies still owed from earlier deliveries, oldest first. The buffer carries what fits
   *  and leaves the rest queued — a withheld body is delivered, never fetched by the master. */
  owedBodies?: () => Promise<readonly OwedBody[]>;
  /** After pi took the message: advance the body cursor to the last owed body that travelled, and
   *  record the individual facts whose body obligation this delivery settled. */
  onBodiesDelivered?: (seq: number, bodySeqs?: readonly number[]) => void;
}): NoticeBuffer {
  const bodyBudget = opts.bodyBudgetBytes ?? noticeBodyBudgetBytes();
  type PendingNotice = {
    content: string; paneId?: string; card?: SettlementCard; onAccepted?: () => void; row?: NoticeRow;
    wake?: NoticeWakeInfo; meta?: NoticeDeliveryMeta;
  };
  /** The wake verdict for one delivery, and the counts it was read from. Measured at send time
   *  with the batch's own panes set aside: a row buffered beside its siblings is already settled
   *  whatever its `consumedAt` still says, so counting it would keep the frontier open forever.
   *  A notice with no classification is a warning, and warnings always wake. */
  const verdictFor = (
    notices: readonly PendingNotice[],
  ): { wake: boolean; counts: NoticePendingCounts } => {
    const exclude = new Set<string>();
    for (const n of notices) if (n.paneId !== undefined) exclude.add(n.paneId);
    const counts = opts.pendingCounts?.(exclude) ?? { barrierPending: 0, totalPending: 0 };
    const wake = notices.some((n) => planNoticeWake({
      info: n.wake ?? { kind: 'warning', blocking: true },
      barrierPendingAfter: counts.barrierPending,
      totalPendingAfter: counts.totalPending,
    }).wake);
    return { wake, counts };
  };
  /** What a delivery says about what is still out, when anything is. Appended only to a text pi
   *  actually takes, and only with measured counts: a stored settlement must not read as final,
   *  and a frontier wake must not hide the background work still running behind it. */
  const rosterLine = (verdict: { wake: boolean; counts: NoticePendingCounts }): string => {
    const { barrierPending, totalPending } = verdict.counts;
    if (totalPending === 0) return '';
    const background = totalPending - barrierPending;
    const head = `Still running: ${barrierPending} blocking, ${background} background.`;
    if (verdict.wake) return ` ${head}`;
    return ` ${head} Stored without waking you; it rides your next turn.`;
  };
  const pending: PendingNotice[] = [];
  /** Ask for the debt, then mark what this delivery settled. A missing reader (a test without a
   *  ledger) simply means nothing is owed. Facts being announced in this delivery are excluded:
   *  their bodies ride (or are withheld) here, not as an older debt. */
  const readOwed = async (currentSeqs: ReadonlySet<number>): Promise<readonly OwedBody[]> => {
    try {
      const owed = (await opts.owedBodies?.()) ?? [];
      return owed.filter((body) => !currentSeqs.has(body.seq));
    } catch (err) {
      console.error(`piher: owed-body read failed: ${(err as Error)?.message ?? err}`);
      return [];
    }
  };
  /** What the last delivery said about the report text it could not carry. A delivery that would say
   *  the same thing again adds no line, so a delivery that only repeats the last one stays quiet. */
  let said: WithholdingState | null = null;
  const settleBodies = (plan: NoticeBatchPlan | null): void => {
    if (!plan) return;
    let seq = plan.bodiesThrough;
    if (seq === undefined) {
      for (const bodySeq of plan.bodySeqs) {
        if (seq === undefined || bodySeq > seq) seq = bodySeq;
      }
    }
    if (seq === undefined) return;
    try {
      opts.onBodiesDelivered?.(seq, plan.bodySeqs);
    } catch (err) {
      console.error(`piher: body cursor advance failed: ${(err as Error)?.message ?? err}`);
    }
  };
  /** E8: while a compaction is cutting its prefix, nothing is handed to pi. */
  let paused = false;
  /** A refused send is not a delivered settlement: keep the batch and its panes for the next flush. */
  const requeue = (notices: readonly PendingNotice[]): void => {
    pending.unshift(...notices);
  };
  /** Record the deliveries pi accepted. A callback that throws must not cost the rest of the batch. */
  const acceptAll = (notices: readonly PendingNotice[]): void => {
    for (const notice of notices) {
      try {
        notice.onAccepted?.();
      } catch (err) {
        console.error(`piher: settlement acceptance handler failed: ${(err as Error)?.message ?? err}`);
      }
    }
  };
  return {
    async deliverNotice(content, paneId, card, onAccepted, row, wake, meta) {
      const notice: PendingNotice = {
        content,
        paneId,
        ...(card ? { card } : {}),
        ...(onAccepted ? { onAccepted } : {}),
        ...(row ? { row } : {}),
        ...(wake ? { wake } : {}),
        ...(meta ? { meta } : {}),
      };
      if (paused || opts.isBusy()) {
        if (notice.row?.bodySeq === undefined || !pending.some((entry) => entry.row?.bodySeq === notice.row?.bodySeq)) {
          pending.push(notice);
        }
        return;
      }
      // Even a lone notice is planned: under the per-delivery budget it is byte for byte what it
      // always was. A body owed from an earlier delivery rides first, so a stream of settlements
      // cannot starve it.
      const currentSeqs = new Set<number>(row?.bodySeq !== undefined ? [row.bodySeq] : []);
      const owed = await readOwed(currentSeqs);
      const plan = planNoticeBatch([{ content, ...(row ? { row } : {}) }], bodyBudget, owed, said);
      const verdict = verdictFor([notice]);
      const text = (plan?.text ?? content) + rosterLine(verdict);
      const keepsCard = text === content && owed.length === 0 ? card ?? undefined : undefined;
      let accepted: boolean | void;
      try {
        accepted = await opts.send(text, 'followUp', keepsCard, verdict.wake, notice.meta ?? { kind: 'settlement' });
      } catch (err) {
        // pi drops prompts while the agent is mid-turn; holding the notice keeps it until a flush
        // can deliver it, instead of losing the settlement here.
        requeue([notice]);
        return;
      }
      if (accepted === false) {
        // The host has no way to take a message: nothing was delivered, so nothing is recorded.
        requeue([notice]);
        return;
      }
      acceptAll([notice]);
      settleBodies(plan);
      // Only a delivery pi took may be remembered: a notice still in RAM has said nothing yet.
      if (plan) said = plan.withholding;
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
    },
    paused: () => paused,
    dropPending(predicate) {
      for (let i = pending.length - 1; i >= 0; i -= 1) {
        const entry = pending[i]!;
        if (predicate({ ...(entry.paneId !== undefined ? { paneId: entry.paneId } : {}), ...(entry.meta ? { meta: entry.meta } : {}) })) {
          pending.splice(i, 1);
        }
      }
    },
    async flush(mode, options) {
      // A flush inside a compaction would put the batch into the prefix being summarized (E8).
      if (paused) return;
      // Take the batch synchronously, before any await: a notice that arrives while this send is in
      // flight belongs to the next delivery, not to the message already being built.
      const scoped = options?.sources;
      const sourceOf = (entry: PendingNotice): NoticeSource =>
        (entry.meta?.kind === 'terminal' ? 'terminal' : 'settlement');
      let flushed: PendingNotice[];
      if (scoped === undefined) {
        flushed = pending.splice(0);
      } else {
        flushed = [];
        const kept: PendingNotice[] = [];
        for (const entry of pending) {
          if (scoped.includes(sourceOf(entry))) flushed.push(entry);
          else kept.push(entry);
        }
        pending.length = 0;
        pending.push(...kept);
      }
      const currentSeqs = new Set<number>();
      for (const notice of flushed) if (notice.row?.bodySeq !== undefined) currentSeqs.add(notice.row.bodySeq);
      const allOwed = await readOwed(currentSeqs);
      const owed = scoped === undefined
        ? allOwed
        : allOwed.filter((body) => scoped.includes(body.kind ?? 'settlement'));
      // A debt with nothing new behind it is still a delivery: otherwise the bodies withheld by the
      // last notice would wait for a settlement that may never come.
      if (flushed.length === 0 && owed.length === 0) return;
      const plan = planNoticeBatch(
        flushed.map((n) => ({ content: n.content, ...(n.row ? { row: n.row } : {}) })),
        bodyBudget,
        owed,
        said,
      );
      // A debt-only flush (no new notices) always wakes: it is the only way withheld bodies ever
      // reach a master nobody else will wake. A batch flushes silent only when every notice in
      // it stored — the frontier, a blocked report, or a failure anywhere in it wakes the batch.
      const verdict = flushed.length === 0
        ? { wake: true, counts: { barrierPending: 0, totalPending: 0 } }
        : verdictFor(flushed);
      if (plan && plan.text !== '') {
        let accepted: boolean | void;
        try {
          const meta: NoticeSendMeta = flushed.length === 1
            ? flushed[0]!.meta ?? { kind: 'settlement' }
            : {
              kind: 'batch',
              allTerminal: flushed.length > 0 && flushed.every((n) => n.meta?.kind === 'terminal'),
              announcements: flushed.map((n) => n.meta ?? { kind: 'settlement' }),
            };
          accepted = await opts.send(
            plan.text + rosterLine(verdict),
            mode,
            flushed.length === 1 ? flushed[0]!.card : undefined,
            verdict.wake,
            meta,
          );
        } catch {
          requeue(flushed);
          return;
        }
        if (accepted === false) {
          requeue(flushed);
          return;
        }
      }
      // One collapsed message carries every notice in the batch: pi accepted them together, so they
      // are recorded together — one cursor step for the batch, not one per handler. An empty batch
      // carried nothing, so nobody's delivery is recorded.
      if (plan && plan.text !== '') {
        const batch = opts.openBatch?.() ?? null;
        try {
          acceptAll(flushed);
          // Both cursors move inside the same step, and only for what pi took: a crash between them
          // would otherwise re-deliver a row whose body was already paid for (or the reverse).
          settleBodies(plan);
        } finally {
          batch?.end();
        }
        said = plan.withholding;
      }
    },
  };
}
