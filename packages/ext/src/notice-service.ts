/**
 * One notice service (S2/S18): owns the session ledger, the buffer, the wake policy and the body
 * budget for every notice either tool produces. Settlements and terminal notices are facts in the
 * same ledger; a batch holding both prints one row per notice, identity is never budgeted, and
 * withheld bodies (reports or terminal tails) are paid by the next delivery.
 */
import type { CoreClientLike } from './core-client.ts';
import {
  createNoticeBuffer,
  tagNoticeRowSeq,
  type NoticeBuffer,
  type NoticeDeliveryMeta,
  type NoticePendingCounts,
  type NoticeRow,
  type NoticeSendMeta,
  type NoticeSendMode,
  type NoticeWakeInfo,
} from './index-notices.ts';
import {
  openNoticeLedger,
  noticeLedgerPath,
  type NoticeLedger,
} from './notice-ledger.ts';
import { planOwedBodies, type OwedBody } from './settlement-ledger.ts';
import { readReportDocument } from './report-documents.ts';
import { sendSettlementNotice, type SettlementCard } from './settlement-card.ts';
import { TERMINAL_NOTICE_CUSTOM_TYPE } from './terminal-core.ts';
import type { TerminalNoticeFact, TerminalNoticeKind } from './terminal-ledger.ts';

export type NoticePiDeliverMode = 'steer' | 'followUp';

export interface NoticeServicePi {
  sendMessage?: (
    message: { customType: string; content: string; display: boolean; details?: unknown },
    opts?: { deliverAs?: NoticePiDeliverMode; triggerTurn?: boolean },
  ) => void;
  sendUserMessage?: (content: string, opts?: { deliverAs?: NoticePiDeliverMode; triggerTurn?: boolean }) => void;
}

export interface TerminalNoticeInput {
  kind: TerminalNoticeKind;
  terminalId: string;
  startedAt: number;
  key: string;
  content: string;
  details: Record<string, unknown>;
  wake: boolean;
  row?: NoticeRow;
}

export interface NoticeServiceDeps {
  pi: NoticeServicePi;
  client: CoreClientLike;
  getSessionId: () => string;
  getCwd?: () => string;
  isBusy: () => boolean;
  /** The settlement card renderer exists on this host. */
  cardsRendered?: boolean;
  bodyBudgetBytes?: number;
  pendingCounts?: (exclude: ReadonlySet<string>) => NoticePendingCounts;
  /** Mounts without a settlement card channel (isolated subagent seam) deliver plain user messages. */
  plainSettlement?: boolean;
}

export interface NoticeService {
  readonly ledger: NoticeLedger;
  readonly buffer: NoticeBuffer;
  /** Settlement notice delivery (the existing `deliverNotice` contract). */
  deliverNotice(
    content: string,
    paneId?: string,
    card?: SettlementCard | null,
    onAccepted?: () => void,
    row?: NoticeRow,
    wake?: NoticeWakeInfo,
    meta?: NoticeDeliveryMeta,
  ): Promise<void>;
  /** Append and queue one terminal notice fact. Returns the durable fact. */
  publishTerminal(input: TerminalNoticeInput): ReturnType<NoticeLedger['appendTerminal']>;
  /** Re-queue terminal facts the master never accepted. */
  replayUnreadTerminal(): Promise<void>;
  /** A killed or removed terminal never notifies again, including a fact already waiting. */
  cancelTerminal(record: { id: string; startedAt: number }): void;
  isTerminalCancelled(terminalId: string, startedAt: number): boolean;
  repoint(cwd?: string): void;
  flush(mode: NoticeSendMode): Promise<void>;
  pause(): void;
  resume(): void;
  paused(): boolean;
}

function sendTerminalMessage(
  pi: NoticeServicePi,
  content: string,
  details: Record<string, unknown> | undefined,
  mode: NoticeSendMode,
  triggerTurn: boolean,
): boolean {
  if (typeof pi.sendMessage === 'function') {
    try {
      pi.sendMessage(
        { customType: TERMINAL_NOTICE_CUSTOM_TYPE, content, display: true, ...(details !== undefined ? { details } : {}) },
        { deliverAs: mode, triggerTurn },
      );
      return true;
    } catch {
      /* A host that refuses custom messages may still take a plain one. */
    }
  }
  if (typeof pi.sendUserMessage !== 'function') return false;
  try {
    pi.sendUserMessage(content, { deliverAs: mode, triggerTurn: true });
    return true;
  } catch {
    return false;
  }
}

export function createNoticeService(opts: NoticeServiceDeps): NoticeService {
  const getCwd = (): string => opts.getCwd?.() ?? process.cwd();
  const ledger = openNoticeLedger({ file: noticeLedgerPath(getCwd(), opts.getSessionId()) });
  const cardsRendered = opts.cardsRendered ?? false;

  async function owedBodies(): Promise<readonly OwedBody[]> {
    const bodySeq = ledger.bodiesDeliveredSeq();
    const owed: OwedBody[] = [];
    for (const event of planOwedBodies({ events: ledger.events(), bodySeq })) {
      if (ledger.isBodyDelivered(event.seq)) continue;
      const read = await readReportDocument(opts.client, event.pane);
      owed.push({
        seq: event.seq,
        id: event.pane,
        text: read.kind === 'read'
          ? read.value.text ?? `${event.pane} · its report carried no text`
          : `${event.pane} · its report is no longer in the core (${read.kind})`,
        kind: 'settlement',
      });
    }
    for (const fact of ledger.terminalEvents()) {
      if (fact.seq <= bodySeq) continue;
      if (ledger.isCancelled(fact.seq) || ledger.isFactCancelled(fact) || ledger.isBodyDelivered(fact.seq)) continue;
      const body = fact.row?.body;
      if (body == null) continue;
      owed.push({
        seq: fact.seq,
        id: fact.row?.id ?? fact.terminalId,
        text: body,
        kind: 'terminal',
      });
    }
    return owed.sort((a, b) => a.seq - b.seq);
  }

  async function send(
    content: string,
    mode: NoticeSendMode,
    card?: SettlementCard,
    wake?: boolean,
    meta?: NoticeSendMeta,
  ): Promise<boolean> {
    const triggerTurn = wake !== false;
    if (meta?.kind === 'terminal') {
      return sendTerminalMessage(
        opts.pi,
        content,
        meta.details !== null && typeof meta.details === 'object' && !Array.isArray(meta.details)
          ? meta.details as Record<string, unknown>
          : undefined,
        mode,
        triggerTurn,
      );
    }
    if (meta?.kind === 'batch') {
      if (meta.allTerminal) {
        if (sendTerminalMessage(opts.pi, content, { batch: true }, mode, triggerTurn)) return true;
      }
      if (opts.plainSettlement) {
        if (typeof opts.pi.sendUserMessage !== 'function') return false;
        opts.pi.sendUserMessage(content, { deliverAs: mode, ...(triggerTurn ? { triggerTurn: true } : {}) });
        return true;
      }
      return sendSettlementNotice(opts.pi, {
        content,
        mode,
        ...(card ? { card } : {}),
        cardsRendered,
        triggerTurn,
      });
    }
    if (opts.plainSettlement) {
      if (typeof opts.pi.sendUserMessage !== 'function') return false;
      opts.pi.sendUserMessage(content, { deliverAs: mode, ...(triggerTurn ? { triggerTurn: true } : {}) });
      return true;
    }
    return sendSettlementNotice(opts.pi, {
      content,
      mode,
      ...(card ? { card } : {}),
      cardsRendered,
      triggerTurn,
    });
  }

  const buffer = createNoticeBuffer({
    isBusy: opts.isBusy,
    ...(opts.bodyBudgetBytes !== undefined ? { bodyBudgetBytes: opts.bodyBudgetBytes } : {}),
    send,
    ...(opts.pendingCounts ? { pendingCounts: opts.pendingCounts } : {}),
    openBatch: () => ledger.openBatch(),
    owedBodies,
    onBodiesDelivered: (seq, bodySeqs) => ledger.markBodiesDelivered(seq, bodySeqs),
  });
  /** Terminal facts already handed to the buffer (queued or in flight): one fact is one notice. */
  const queuedTerminals = new Set<number>();

  function wakeInfoFor(wake: boolean, kind: TerminalNoticeKind): NoticeWakeInfo {
    return {
      kind: kind === 'blocked' ? 'blocked' : wake ? 'warning' : 'settled',
      blocking: true,
      wake,
    };
  }

  function terminalMeta(input: { terminalId: string; startedAt: number; details: Record<string, unknown> }): NoticeDeliveryMeta {
    return {
      kind: 'terminal',
      details: input.details,
      terminalId: input.terminalId,
      startedAt: input.startedAt,
    };
  }

  async function enqueueTerminalFact(fact: TerminalNoticeFact, startedAt: number): Promise<boolean> {
    if (ledger.isDelivered(fact.seq) || ledger.isFactCancelled(fact) || queuedTerminals.has(fact.seq)) return false;
    queuedTerminals.add(fact.seq);
    if (fact.row) {
      fact.row = { ...fact.row, source: 'terminal' };
      tagNoticeRowSeq(fact.row, fact.seq);
    }
    const epoch = ledger.epoch();
    await buffer.deliverNotice(
      fact.content,
      fact.terminalId,
      null,
      () => ledger.markDelivered(fact.seq, epoch),
      fact.row,
      wakeInfoFor(fact.wake, fact.kind),
      terminalMeta({ terminalId: fact.terminalId, startedAt, details: fact.details }),
    );
    return true;
  }

  const service: NoticeService = {
    ledger,
    buffer,
    async deliverNotice(content, paneId, card, onAccepted, row, wake, meta) {
      await buffer.deliverNotice(
        content,
        paneId,
        card,
        onAccepted,
        row,
        wake,
        meta ?? { kind: 'settlement' },
      );
    },
    publishTerminal(input) {
      const fact = ledger.appendTerminal({
        at: Date.now(),
        key: input.key,
        terminalId: input.terminalId,
        kind: input.kind,
        content: input.content,
        details: input.details,
        wake: input.wake,
        ...(input.row ? { row: input.row } : {}),
      });
      if (ledger.isTerminalCancelled(input.terminalId, input.startedAt)) return fact;
      if (ledger.isDelivered(fact.seq) || ledger.isFactCancelled(fact)) return fact;
      void enqueueTerminalFact(fact, input.startedAt).catch((err: unknown) => {
        console.error(`piher: terminal notice delivery failed: ${(err as Error)?.message ?? err}`);
      });
      return fact;
    },
    async replayUnreadTerminal() {
      const wasPaused = buffer.paused();
      if (!wasPaused) buffer.pause();
      let queued = 0;
      for (const fact of ledger.terminalEvents()) {
        if (ledger.isDelivered(fact.seq) || ledger.isFactCancelled(fact)) continue;
        if (await enqueueTerminalFact(fact, 0)) queued += 1;
      }
      if (!wasPaused) buffer.resume();
      if (queued > 0 && !opts.isBusy() && !buffer.paused()) {
        await buffer.flush('followUp', { sources: ['terminal'] });
      }
    },
    cancelTerminal(record) {
      ledger.cancelTerminal(record.id, record.startedAt);
      buffer.dropPending((entry) => entry.meta?.kind === 'terminal' && entry.meta.terminalId === record.id);
      for (const fact of ledger.terminalEvents()) {
        if (fact.terminalId !== record.id) continue;
        queuedTerminals.delete(fact.seq);
        if (ledger.isDelivered(fact.seq)) continue;
        ledger.cancel(fact.seq);
      }
    },
    isTerminalCancelled: (terminalId, startedAt) => ledger.isTerminalCancelled(terminalId, startedAt),
    repoint(cwd) {
      ledger.repoint(noticeLedgerPath(cwd ?? getCwd(), opts.getSessionId()));
      queuedTerminals.clear();
      buffer.dropPending((entry) => entry.meta?.kind === 'terminal');
    },
    flush: (mode) => buffer.flush(mode),
    pause: () => buffer.pause(),
    resume: () => buffer.resume(),
    paused: () => buffer.paused(),
  };
  return service;
}
