/**
 * D92 settlement-notice buffer: `sendUserMessage(followUp)` only delivers when the agent has no
 * more tool calls, so a long master run would queue every settlement and flood at the end. Buffer
 * while busy; flush at turn_end (steer) / agent_settled (followUp).
 *
 * A flush is a batch, and a batch is not a sample of itself (E1): every settlement in it gets a row
 * carrying its pane, its description and the size of its report, however many arrived. Only report
 * TEXT is budgeted (E6) — a body travels verbatim while it fits, and a body that does not fit is
 * replaced by the exact call that reads it, never by an instruction to go looking.
 *
 * Two budgets, and the stricter one decides (E6): the per-delivery budget below, and what the session
 * has left of its own ceiling (`session-budget.ts`). The session ceiling is an ADDITIONAL limit — a
 * delivery's allowance is `min(per-delivery, session's remaining room)` — so nothing here can ever
 * make one delivery carry more than the per-delivery budget alone allowed. A delivery the session
 * ceiling shaped says so in its own text: a master is told why a report is a pointer, not left to
 * infer it.
 */

import type { SettlementCard } from './settlement-card.ts';
import type { OwedBody } from './settlement-ledger.ts';
import { integerOption } from './options.ts';
import { remainingReportBytes, sessionBudgetLine, type SessionReportBudget } from './session-budget.ts';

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
  /** The word the row prints for what happened: one settlement's own outcome, or the budget's
   *  non-settlement endings (`no-progress`, `no-report`), which are not task results. */
  outcome: 'settled' | 'failed' | 'closed' | 'no-progress' | 'no-report';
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
  /** Report bytes this delivery carried inline: the only number the session ceiling may spend. */
  inlineBytes: number;
  /** The last owed seq this delivery carried: the body cursor may advance to it, and no further. */
  bodiesThrough?: number;
  /** The session has no room left for the report text it owes — none at all, or not enough for a body
   *  that is owed — so nothing more can arrive in it. The debt is abandoned (the facts stay, and
   *  `output` still reads a single report): a debt that can never be paid would hold the cursor and
   *  its panes for good. */
  bodiesAbandoned?: true;
  /** What this delivery says about the report text it could not carry. The buffer passes the last one
   *  back in, so a delivery that repeats it adds no line. */
  withholding: WithholdingState;
}

/** What a delivery says about the report text it could not carry: the bodies a later delivery still
 *  owes, whether the session ceiling is why, and which bodies it has already declared abandoned. A
 *  delivery whose state is the previous delivery's has nothing to add, so it adds no line. */
export interface WithholdingState {
  /** Sorted ids a later delivery still owes — the promise line's content. An abandoned body is not
   *  promised, so it is not here: it is not waiting for anything. */
  promised: string[];
  /** True when the session ceiling, not the per-delivery budget, is why nothing travelled. */
  sessionShaped: boolean;
  /** Sorted ids already declared abandoned. Memory, not a line: a body's row named the read once, and
   *  the delivery that finally drops its fact must not name it again. */
  declared: string[];
}

/** A delivery that owes nothing and withholds nothing: what a lone settlement leaves behind. */
const NOTHING_HELD: WithholdingState = { promised: [], sessionShaped: false, declared: [] };

/** Whether two deliveries say the same thing about withheld text. `declared` is memory, not a line. */
function sameWithholding(a: WithholdingState, b: WithholdingState): boolean {
  return a.sessionShaped === b.sessionShaped
    && a.promised.length === b.promised.length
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
  return `${body.id} · report sent earlier\n${body.text}`;
}

/** One owed body this session can never pay for: its row went out long ago, so this names whose report
 *  it was and the one call that still reads it, and promises nothing — there is no delivery left. */
function formatAbandonedBody(body: OwedBody): string {
  return `${body.id} · report sent earlier, not delivered: this session has no room left for report`
    + ` text\n${reportPointer(body.id, '')}`;
}

/** How a batch describes one row: identity first, then what the delivery did with its report. A row
 *  that carries the fact's `seq` names it before the address, so a listed fact is addressable.
 *  Exported for `inbox`, which renders ledger facts with the very same row a batch would print. */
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
 *  of new settlements.
 *
 *  The room a session has left only shrinks, so a body bigger than it can never arrive: it is declared
 *  abandoned — its own row names the read — instead of being promised to a delivery that cannot come,
 *  and a debt the room cannot pay is dropped rather than held. `previous` is what the last delivery
 *  said about withheld text: a delivery that would only repeat it adds no line. */
export function planNoticeBatch(
  notices: readonly NoticeDelivery[],
  bodyBudget: number = NOTICE_BODY_BUDGET_BYTES,
  session?: SessionReportBudget | null,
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
    // The session ceiling is the one budget a lone report cannot outrun, and spending it on one report
    // would silence the rest of the session's settlements.
    if (row?.body != null && session != null && bytes > remainingReportBytes(session)) {
      withheld.push(row.id);
      // One body bigger than the whole room left can never arrive, so this is not a withheld body but
      // an abandoned one: the row keeps its identity, the read is named, and nothing is promised.
      const state: WithholdingState = { promised: [], sessionShaped: true, declared: [row.id] };
      const repeats = previous != null && sameWithholding(state, previous);
      const text = repeats
        ? [formatNoticeRow(row), reportPointer(row.id)].join('\n')
        : [formatNoticeRow(row), reportPointer(row.id), sessionBudgetLine(session)].join('\n');
      return { text, inline, withheld, inlineBytes: 0, withholding: state, bodiesAbandoned: true };
    }
    if (row?.body != null) inline.push(row.id);
    return { text: lone.content, inline, withheld, inlineBytes: bytes, withholding: NOTHING_HELD };
  }
  // The stricter of the two ceilings: a delivery never gets more than its own budget, and never more
  // than the session has left.
  const remaining = session == null ? Number.POSITIVE_INFINITY : remainingReportBytes(session);
  const allowance = Math.min(bodyBudget, remaining);
  /** The room a session has left only shrinks, so a body bigger than it can never arrive. */
  const unpayable = (bytes: number): boolean => bytes > remaining;
  /** A body bigger than one delivery can carry is only ever carried alone — never inline in a batch,
   *  which is the budget's own rule — so the debt drains one body per delivery instead of promising
   *  forever a fit that no batch can provide. */
  const cap = (): number => (blocks.length === 0 ? remaining : allowance);
  let spent = 0;
  /** Once a body fails to fit, every later body waits: the cursor is a prefix, not a set. */
  let sealed = false;
  let bodiesThrough: number | undefined;
  const owedBytes = owed.map((body) => Buffer.byteLength(body.text, 'utf8'));
  // A debt the room can never pay — none left at all, or not enough for a body that is owed — is the
  // same situation, and both end the debt instead of holding a delivery that can never come.
  const abandonedOwed = remaining <= 0 || owedBytes.some(unpayable);
  /** Bodies declared abandoned by this delivery: named with the one call that reads them, and never
   *  promised. `declared` is the memory that keeps a body's declaration to one. */
  const abandoned: string[] = [];
  const alreadyDeclared = new Set(previous?.declared ?? []);
  for (const [i, body] of owed.entries()) {
    if (abandonedOwed) break;
    const bytes = owedBytes[i] as number;
    // The first body of a delivery is measured against the session room alone: an oversize one leaves
    // whole and alone, because the alternative is a promise no later delivery could ever keep.
    if (spent + bytes > cap()) {
      sealed = true;
      break;
    }
    spent += bytes;
    blocks.push(formatOwedBody(body));
    bodiesThrough = body.seq;
  }
  if (abandonedOwed) {
    sealed = true;
    for (const body of owed) {
      // Its row already named the read: declaring it a second time is the noise, not the news.
      if (alreadyDeclared.has(body.id)) continue;
      blocks.push(formatAbandonedBody(body));
      abandoned.push(body.id);
    }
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
        // A body the room cannot pay for is not withheld, it is declared: its own row names the read,
        // and no later delivery is promised something this one already knows cannot come.
        if (abandonedOwed || unpayable(bytes)) {
          abandoned.push(row.id);
          lines.push(reportPointer(row.id));
        }
      }
    } else {
      // No body in this row: name the read that gets what the worker did, whatever the ending was.
      lines.push(reportPointer(row.id));
    }
    if (row.note !== undefined) lines.push(row.note);
    blocks.push(lines.join('\n'));
  }
  /** Only a body a later delivery can still pay for is promised, and the promise is the count. */
  const promised = withheld.filter((id) => !abandoned.includes(id)).sort();
  const state: WithholdingState = {
    promised,
    sessionShaped: session != null && allowance < bodyBudget,
    // An id is kept only while it can still come back as a debt; a batch body can, one still owed can.
    declared: [...new Set([
      ...abandoned,
      ...(previous?.declared ?? []).filter((id) => owed.some((body) => body.id === id)),
    ])].sort(),
  };
  // The same state twice is not news. A delivery that carries no report and says what the last one
  // said adds no withheld line and no budget line — the rows and the pointers are the whole message.
  const repeats = previous != null && sameWithholding(state, previous)
    && inline.length === 0 && bodiesThrough === undefined;
  if (promised.length > 0 && !repeats) blocks.push(pendingBodiesLine(promised));
  // E6: when the session ceiling — not the per-delivery budget — shaped this delivery, the delivery
  // says so with its own numbers. Under the ceiling the text is byte for byte what it always was.
  if (state.sessionShaped && !repeats) blocks.push(sessionBudgetLine(session as SessionReportBudget));
  return {
    text: blocks.join('\n\n'),
    inline,
    withheld,
    inlineBytes: spent,
    withholding: state,
    ...(bodiesThrough === undefined ? {} : { bodiesThrough }),
    ...(abandonedOwed ? { bodiesAbandoned: true as const } : {}),
  };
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
  ): Promise<void>;
  noticePending(): ReadonlySet<string>;
  flush(mode: NoticeSendMode): Promise<void>;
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
   *  means pi was not given the message (a host with no send method), so nothing may be recorded. */
  send: (content: string, mode: NoticeSendMode, card?: SettlementCard) => Promise<boolean | void>;
  /** Open one acceptance batch for a multi-notice delivery: the arguments are what the batch records
   *  on the acceptance side, and `end` closes it. A batch pi took as a single message must be one
   *  cursor step, or a crash between two handlers would re-deliver the rest of a message the master
   *  already read. Absent (a buffer with no ledger behind it) keeps one step per notice. */
  openBatch?: () => { end(): void } | null;
  /** E6: what this session has already carried — read at every delivery, so the ceiling shrinks as
   *  the session goes. A process reads the durable sidecar (`session-budget.ts`) here; a test passes
   *  a number. Absent or null means no session ceiling, which is a host that keeps no records. */
  sessionBudget?: () => SessionReportBudget | null;
  /** Record report bytes pi accepted. Called only after the send was taken, like `onAccepted`. */
  recordDeliveryBytes?: (bytes: number) => void;
  /** E14: the bodies still owed from earlier deliveries, oldest first. The buffer carries what fits
   *  and leaves the rest queued — a withheld body is delivered, never fetched by the master. */
  owedBodies?: () => Promise<readonly OwedBody[]>;
  /** After pi took the message: advance the body cursor to the last owed body that travelled. */
  onBodiesDelivered?: (seq: number) => void;
  /** E6/E14: the session ceiling ended report text, so the debt is abandoned rather than held. */
  onBodiesAbandoned?: () => void;
}): NoticeBuffer {
  const bodyBudget = opts.bodyBudgetBytes ?? noticeBodyBudgetBytes();
  const sessionOf = (): SessionReportBudget | null => opts.sessionBudget?.() ?? null;
  const recordBytes = (bytes: number): void => {
    if (bytes <= 0) return;
    try {
      opts.recordDeliveryBytes?.(bytes);
    } catch (err) {
      // A counter that cannot be written costs bytes, never a settlement: the delivery stands.
      console.error(`piher: session report counter failed: ${(err as Error)?.message ?? err}`);
    }
  };
  type PendingNotice = {
    content: string; paneId?: string; card?: SettlementCard; onAccepted?: () => void; row?: NoticeRow;
  };
  const pending: PendingNotice[] = [];
  const pendingPaneIds = new Set<string>();
  /** Panes whose report body is still owed: GC must not reap them before the body is delivered, or
   *  the debt could never be paid. Rebuilt from the ledger's owed list on every delivery. */
  const owedPaneIds = new Set<string>();
  /** Ask for the debt, then mark what this delivery settled. A missing reader (a test without a
   *  ledger) simply means nothing is owed. */
  const readOwed = async (): Promise<readonly OwedBody[]> => {
    try {
      return (await opts.owedBodies?.()) ?? [];
    } catch (err) {
      console.error(`piher: owed-body read failed: ${(err as Error)?.message ?? err}`);
      return [];
    }
  };
  /** What the last delivery said about the report text it could not carry. A delivery that would say
   *  the same thing again adds no line, so a session that spent its room once stops repeating itself. */
  let said: WithholdingState | null = null;
  const trackOwed = (owed: readonly OwedBody[], plan: NoticeBatchPlan | null): void => {
    owedPaneIds.clear();
    // Nothing is owed behind an abandoned debt: its panes are reaped with it.
    if (plan?.bodiesAbandoned) return;
    const through = plan?.bodiesThrough;
    for (const body of owed) if (through === undefined || body.seq > through) owedPaneIds.add(body.id);
    // A body this delivery withheld is owed from now on, whether or not the ledger already says so.
    for (const id of plan?.withheld ?? []) owedPaneIds.add(id);
  };
  const settleBodies = (plan: NoticeBatchPlan | null): void => {
    if (plan?.bodiesAbandoned) {
      try {
        opts.onBodiesAbandoned?.();
      } catch (err) {
        console.error(`piher: body cursor abandon failed: ${(err as Error)?.message ?? err}`);
      }
      owedPaneIds.clear();
      return;
    }
    if (plan?.bodiesThrough === undefined) return;
    try {
      opts.onBodiesDelivered?.(plan.bodiesThrough);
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
    async deliverNotice(content, paneId, card, onAccepted, row) {
      const notice: PendingNotice = {
        content,
        paneId,
        ...(card ? { card } : {}),
        ...(onAccepted ? { onAccepted } : {}),
        ...(row ? { row } : {}),
      };
      if (content !== '' && paneId !== undefined) pendingPaneIds.add(paneId);
      if (paused || opts.isBusy()) {
        pending.push(notice);
        return;
      }
      // Even a lone notice is planned: under the session ceiling it is byte for byte what it always
      // was, and over it the plan is the row and the pointer that say why (E6). A body owed from an
      // earlier delivery rides first, so a stream of settlements cannot starve it.
      const owed = await readOwed();
      const plan = planNoticeBatch([{ content, ...(row ? { row } : {}) }], bodyBudget, sessionOf(), owed, said);
      const text = plan?.text ?? content;
      const keepsCard = text === content && owed.length === 0 ? card ?? undefined : undefined;
      let accepted: boolean | void;
      try {
        accepted = await opts.send(text, 'followUp', keepsCard);
      } catch (err) {
        // pi drops prompts while the agent is mid-turn; holding the notice keeps it (and keeps its
        // pane GC-exempt) until a flush can deliver it, instead of losing the settlement here.
        requeue([notice]);
        return;
      }
      if (accepted === false) {
        // The host has no way to take a message: nothing was delivered, so nothing is recorded.
        requeue([notice]);
        return;
      }
      if (content !== '' && paneId !== undefined) pendingPaneIds.delete(paneId);
      acceptAll([notice]);
      settleBodies(plan);
      trackOwed(owed, plan);
      // Only a delivery pi took may be remembered: a notice still in RAM has said nothing yet.
      if (plan) said = plan.withholding;
      recordBytes(plan?.inlineBytes ?? 0);
    },
    noticePending: () => {
      // A pane whose body is owed must stay GC-exempt: reaping it would lose the report the next
      // delivery has promised.
      const all = new Set(pendingPaneIds);
      for (const id of owedPaneIds) all.add(id);
      return all;
    },
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
    },
    paused: () => paused,
    async flush(mode) {
      // A flush inside a compaction would put the batch into the prefix being summarized (E8).
      if (paused) return;
      // Take the batch synchronously, before any await: a notice that arrives while this send is in
      // flight belongs to the next delivery, not to the message already being built.
      const flushed = pending.splice(0);
      const owed = await readOwed();
      // A debt with nothing new behind it is still a delivery: otherwise the bodies withheld by the
      // last notice would wait for a settlement that may never come.
      if (flushed.length === 0 && owed.length === 0) return;
      const plan = planNoticeBatch(
        flushed.map((n) => ({ content: n.content, ...(n.row ? { row: n.row } : {}) })),
        bodyBudget,
        sessionOf(),
        owed,
        said,
      );
      if (plan && plan.text !== '') {
        let accepted: boolean | void;
        try {
          accepted = await opts.send(plan.text, mode, flushed.length === 1 ? flushed[0]!.card : undefined);
        } catch {
          requeue(flushed);
          return;
        }
        if (accepted === false) {
          requeue(flushed);
          return;
        }
      }
      // Release only this batch's panes, and only once it is delivered: a notice buffered during the
      // send await, or a batch a refused send put back, is still undelivered and its pane must stay.
      for (const { paneId } of flushed) {
        if (paneId !== undefined && !pending.some((n) => n.paneId === paneId)) pendingPaneIds.delete(paneId);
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
          trackOwed(owed, plan);
        } finally {
          batch?.end();
        }
        // E6: what pi took is what the session has carried. Recorded after acceptance, like the
        // cursor, so a refused send or a notice still in RAM adds nothing.
        recordBytes(plan.inlineBytes);
        said = plan.withholding;
      } else {
        // Nothing was sent, so every body that was owed is still owed — but a debt this plan abandons
        // is dropped from the ledger here: it needs no message to end, and holding it would keep a
        // cursor and its panes for a delivery that never comes.
        settleBodies(plan);
        trackOwed(owed, null);
      }    },
  };
}
