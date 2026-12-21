/**
 * The session notice ledger (S13/S18): one append-only file per session holds both settlement
 * facts and terminal notice facts, each with its source and dedupe key. Core keeps terminal
 * identity/state, the log file keeps output, and this ledger keeps which notices pi accepted.
 *
 * Two rules make delivery lossless: the fact is appended before it is announced, and
 * `deliveredSeq` is written only after pi accepted the message. A reload, a compaction or a crash
 * re-delivers what was never accepted, once; a retry of a refused notice finds its own line by
 * its dedupe key instead of forking one notice into two facts.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { swallow } from './swallow.ts';
import {
  formatSettlementEvent,
  isSettlementFact,
  parseSettlementEvent,
  settlementKey,
  settlementLedgerPath,
  type SettlementEvent,
  type SettlementLedger,
} from './settlement-ledger.ts';
import {
  formatTerminalNoticeFact,
  parseTerminalNoticeFact,
  type TerminalNoticeFact,
  type TerminalNoticeKind,
} from './terminal-ledger.ts';

export { settlementLedgerPath as noticeLedgerPath };

export interface NoticeLedgerParse {
  settlements: SettlementEvent[];
  terminals: TerminalNoticeFact[];
  /** Highest seq a whole line carried: the next append is one past it. */
  lastSeq: number;
  /** The file ended mid-line: the fragment was dropped and every earlier fact survived. */
  torn: boolean;
}

/** Read both fact kinds from one file. A line that is not a complete fact of either kind is skipped. */
export function parseNoticeLedger(text: string): NoticeLedgerParse {
  const torn = text !== '' && !text.endsWith('\n');
  const lines = text.split('\n');
  if (torn) lines.pop();
  const settlements: SettlementEvent[] = [];
  const terminals: TerminalNoticeFact[] = [];
  let lastSeq = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const settlement = parseSettlementEvent(value);
    if (settlement) {
      if (settlement.seq <= lastSeq) continue;
      lastSeq = settlement.seq;
      settlements.push(settlement);
      continue;
    }
    const terminal = parseTerminalNoticeFact(value);
    if (!terminal || terminal.seq <= lastSeq) continue;
    lastSeq = terminal.seq;
    terminals.push(terminal);
  }
  return { settlements, terminals, lastSeq, torn };
}

export interface NoticeCursorFile {
  deliveredSeq: number;
  bodySeq: number;
  cancelled: number[];
  cancelledTerminals: string[];
  /** Individual facts accepted above the contiguous prefix (out-of-order acceptance). */
  accepted: number[];
  /** Individual facts whose body obligation was settled above the body cursor. */
  bodiesPaid: number[];
}

export function parseNoticeCursor(text: string): NoticeCursorFile {
  const none: NoticeCursorFile = {
    deliveredSeq: 0, bodySeq: 0, cancelled: [], cancelledTerminals: [], accepted: [], bodiesPaid: [],
  };
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return none;
    const rec = parsed as Record<string, unknown>;
    if (rec.version !== 1) return none;
    const seq = (value: unknown): number =>
      typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0;
    const deliveredSeq = seq(rec.deliveredSeq);
    const bodySeq = seq(rec.bodySeq);
    const cancelled = Array.isArray(rec.cancelled)
      ? rec.cancelled.filter((value): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0)
      : [];
    const cancelledTerminals = Array.isArray(rec.cancelledTerminals)
      ? rec.cancelledTerminals.filter((value): value is string => typeof value === 'string' && value !== '')
      : [];
    const seqs = (value: unknown): number[] => Array.isArray(value)
      ? value.filter((entry): entry is number => typeof entry === 'number' && Number.isInteger(entry) && entry > 0)
      : [];
    return {
      deliveredSeq, bodySeq, cancelled, cancelledTerminals,
      accepted: seqs(rec.accepted),
      bodiesPaid: seqs(rec.bodiesPaid),
    };
  } catch {
    return none;
  }
}

function terminalIdentity(terminalId: string, startedAt: number): string {
  return `${terminalId}:${startedAt}`;
}

export interface NoticeLedger extends SettlementLedger {
  /** Terminal notice facts in file order (settlement facts ride {@link events}). */
  terminalEvents(): readonly TerminalNoticeFact[];
  /** Record one terminal notice fact, idempotent by its dedupe `key`. */
  appendTerminal(input: Omit<TerminalNoticeFact, 'seq'>): TerminalNoticeFact;
  /** Whether a seq (of either source) is delivered or cancelled, including a fact accepted above
   *  an earlier unread fact. */
  isDelivered(seq: number): boolean;
  /** Whether a seq was explicitly cancelled (a killed or removed terminal never notifies). */
  isCancelled(seq: number): boolean;
  /** Whether a fact's body obligation is settled, whether by the prefix or out-of-order. */
  isBodyDelivered(seq: number): boolean;
  /** Mark the prefix and/or individual facts whose body obligation a delivery settled. */
  markBodiesDelivered(seq: number, bodySeqs?: readonly number[]): void;
  /** Suppress a fact permanently (a killed or removed terminal never notifies), even above a gap. */
  cancel(seq: number): void;
  /** Suppress a terminal identity across reloads: never adopted and never notified again. */
  cancelTerminal(terminalId: string, startedAt: number): void;
  isTerminalCancelled(terminalId: string, startedAt: number): boolean;
  /** Whether a stored terminal fact belongs to a cancelled terminal identity. */
  isFactCancelled(fact: TerminalNoticeFact): boolean;
}

function writeCursor(file: string, value: NoticeCursorFile): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    const doc: Record<string, unknown> = { version: 1, deliveredSeq: value.deliveredSeq, bodySeq: value.bodySeq };
    const cancelled = [...value.cancelled].filter((seq) => seq > value.deliveredSeq).sort((a, b) => a - b);
    if (cancelled.length > 0) doc.cancelled = cancelled;
    if (value.cancelledTerminals.length > 0) doc.cancelledTerminals = [...value.cancelledTerminals].sort();
    const accepted = [...value.accepted]
      .filter((seq) => seq > value.deliveredSeq && !cancelled.includes(seq))
      .sort((a, b) => a - b);
    if (accepted.length > 0) doc.accepted = accepted;
    const bodiesPaid = [...value.bodiesPaid].filter((seq) => seq > value.bodySeq).sort((a, b) => a - b);
    if (bodiesPaid.length > 0) doc.bodiesPaid = bodiesPaid;
    writeFileSync(tmp, `${JSON.stringify(doc)}\n`);
    renameSync(tmp, file);
  } catch (err) {
    console.error(`[piher] notice cursor write failed: ${file}: ${(err as Error).message}`);
  }
}

type FactRef =
  | { source: 'settlement'; seq: number; kind: SettlementEvent['kind']; owesBody: boolean }
  | {
    source: 'terminal'; seq: number; kind: TerminalNoticeKind; owesBody: boolean;
    fact: TerminalNoticeFact;
  };

export function openNoticeLedger(opts: { file: string | null }): NoticeLedger {
  let file: string | null = null;
  let cursorFile: string | null = null;
  let settlements: SettlementEvent[] = [];
  let terminals: TerminalNoticeFact[] = [];
  let facts: FactRef[] = [];
  let lastSeq = 0;
  let needsSeparator = false;
  let loadedBytes = 0;
  let loadedTorn = false;
  let delivered = 0;
  let bodies = 0;
  const accepted = new Set<number>();
  const cancelled = new Set<number>();
  const cancelledTerminals = new Set<string>();
  const bodiesPaid = new Set<number>();
  const settlementByKey = new Map<string, SettlementEvent>();
  const terminalByKey = new Map<string, TerminalNoticeFact>();
  let epochValue = 0;
  let batches = 0;
  let cursorDirty = false;

  function cursorValue(): NoticeCursorFile {
    return {
      deliveredSeq: delivered,
      bodySeq: bodies,
      cancelled: [...cancelled].filter((seq) => seq > delivered),
      cancelledTerminals: [...cancelledTerminals],
      accepted: [...accepted].filter((seq) => seq > delivered),
      bodiesPaid: [...bodiesPaid].filter((seq) => seq > bodies),
    };
  }

  function flushCursor(): void {
    if (batches > 0 || !cursorDirty || cursorFile === null) return;
    cursorDirty = false;
    writeCursor(cursorFile, cursorValue());
  }

  function load(next: string | null): void {
    epochValue += 1;
    file = next;
    cursorFile = next === null ? null : `${next}.seq`;
    let text = '';
    if (file !== null) {
      try {
        text = readFileSync(file, 'utf8');
      } catch (err) {
        swallow('notice-ledger.read', err);
      }
    }
    loadedBytes = Buffer.byteLength(text, 'utf8');
    const parsed = parseNoticeLedger(text);
    settlements = parsed.settlements;
    terminals = parsed.terminals;
    lastSeq = parsed.lastSeq;
    loadedTorn = parsed.torn;
    needsSeparator = parsed.torn;
    facts = [
      ...settlements.map((event) => ({
        source: 'settlement' as const,
        seq: event.seq,
        kind: event.kind,
        owesBody: isSettlementFact(event.kind) && event.payloadRef !== undefined,
      })),
      ...terminals.map((fact) => ({
        source: 'terminal' as const,
        seq: fact.seq,
        kind: fact.kind,
        owesBody: fact.row?.body != null,
        fact,
      })),
    ].sort((a, b) => a.seq - b.seq);
    delivered = 0;
    bodies = 0;
    cancelled.clear();
    cancelledTerminals.clear();
    accepted.clear();
    bodiesPaid.clear();
    if (cursorFile !== null) {
      try {
        const cursor = parseNoticeCursor(readFileSync(cursorFile, 'utf8'));
        delivered = cursor.deliveredSeq;
        // No bodySeq means the cursor predates deferred delivery; those bodies went out inline.
        bodies = cursor.bodySeq > 0 ? cursor.bodySeq : delivered;
        for (const seq of cursor.cancelled) cancelled.add(seq);
        for (const identity of cursor.cancelledTerminals) cancelledTerminals.add(identity);
        for (const seq of cursor.accepted) accepted.add(seq);
        for (const seq of cursor.bodiesPaid) bodiesPaid.add(seq);
      } catch (err) {
        swallow('notice-ledger.read-cursor', err);
      }
    }
    delivered = Math.min(delivered, lastSeq);
    bodies = Math.min(bodies, delivered);
    cursorDirty = false;
    for (const seq of [...cancelled]) if (seq <= delivered || seq > lastSeq) cancelled.delete(seq);
    for (const seq of [...accepted]) {
      if (seq <= delivered || seq > lastSeq || cancelled.has(seq)) accepted.delete(seq);
    }
    for (const seq of [...bodiesPaid]) {
      if (seq <= bodies || seq > lastSeq || cancelled.has(seq)) bodiesPaid.delete(seq);
    }
    settlementByKey.clear();
    terminalByKey.clear();
    for (const event of settlements) {
      if (isSettlementFact(event.kind)) settlementByKey.set(settlementKey(event.taskId, event.at), event);
    }
    for (const fact of terminals) terminalByKey.set(fact.key, fact);
  }

  function isTerminalFactCancelled(fact: TerminalNoticeFact): boolean {
    const prefix = `${fact.kind}:${fact.terminalId}:`;
    if (!fact.key.startsWith(prefix)) return false;
    const rest = fact.key.slice(prefix.length);
    const sep = rest.indexOf(':');
    const startedAt = Number(sep >= 0 ? rest.slice(0, sep) : rest);
    if (!Number.isFinite(startedAt)) return false;
    return cancelledTerminals.has(terminalIdentity(fact.terminalId, startedAt));
  }

  load(opts.file);

  function appendSettlement(input: Omit<SettlementEvent, 'seq'>): SettlementEvent {
    if (isSettlementFact(input.kind)) {
      const seen = settlementByKey.get(settlementKey(input.taskId, input.at));
      if (seen) return seen;
    }
    const seq = lastSeq + 1;
    const event: SettlementEvent = { seq, ...input };
    lastSeq = seq;
    const target = file;
    if (target !== null) {
      try {
        mkdirSync(dirname(target), { recursive: true });
        appendFileSync(target, `${needsSeparator ? '\n' : ''}${formatSettlementEvent(event)}\n`);
        needsSeparator = false;
      } catch (err) {
        console.error(`[piher] settlement ledger append failed: ${target}: ${(err as Error).message}`);
      }
    }
    settlements.push(event);
    facts.push({
      source: 'settlement',
      seq,
      kind: event.kind,
      owesBody: isSettlementFact(event.kind) && event.payloadRef !== undefined,
    });
    if (isSettlementFact(event.kind)) settlementByKey.set(settlementKey(event.taskId, event.at), event);
    return event;
  }

  function appendTerminal(input: Omit<TerminalNoticeFact, 'seq'>): TerminalNoticeFact {
    const seen = terminalByKey.get(input.key);
    if (seen) return seen;
    const seq = lastSeq + 1;
    const fact: TerminalNoticeFact = { seq, ...input };
    lastSeq = seq;
    const target = file;
    if (target !== null) {
      try {
        mkdirSync(dirname(target), { recursive: true });
        appendFileSync(target, `${needsSeparator ? '\n' : ''}${formatTerminalNoticeFact(fact)}\n`);
        needsSeparator = false;
      } catch (err) {
        console.error(`[piher] terminal notice ledger append failed: ${target}: ${(err as Error).message}`);
      }
    }
    terminals.push(fact);
    facts.push({
      source: 'terminal',
      seq,
      kind: fact.kind,
      owesBody: fact.row?.body != null,
      fact,
    });
    terminalByKey.set(fact.key, fact);
    return fact;
  }

  function persistNow(): void {
    if (cursorFile === null) return;
    writeCursor(cursorFile, cursorValue());
  }

  return {
    get file() {
      return file;
    },
    events: () => settlements,
    terminalEvents: () => terminals,
    lastSeq: () => lastSeq,
    sourceBytes: () => loadedBytes,
    torn: () => loadedTorn,
    deliveredSeq: () => delivered,
    isDelivered: (seq) => seq <= delivered || accepted.has(seq) || cancelled.has(seq),
    isCancelled: (seq) => cancelled.has(seq),
    isBodyDelivered: (seq) => seq <= bodies || bodiesPaid.has(seq),
    append: appendSettlement,
    appendTerminal,
    markDelivered(seq, epoch) {
      if (!Number.isInteger(seq) || seq < 1) return;
      if (epoch !== undefined && epoch !== epochValue) return;
      accepted.add(seq);
      // Walk the file forward: any delivery fact still waiting ends the prefix. Non-delivery
      // settlement facts (spawned, steered, …) never hold a notice back.
      let next = delivered;
      for (const fact of facts) {
        if (fact.seq <= next) continue;
        const delivery = fact.source === 'terminal' || isSettlementFact(fact.kind);
        if (delivery && !accepted.has(fact.seq) && !cancelled.has(fact.seq)) break;
        next = fact.seq;
      }
      if (next > delivered) {
        delivered = next;
        for (const seq of [...cancelled]) if (seq <= delivered) cancelled.delete(seq);
        for (const seq of [...accepted]) if (seq <= delivered) accepted.delete(seq);
      }
      if (batches > 0) cursorDirty = true;
      else persistNow();
    },
    bodiesDeliveredSeq: () => bodies,
    markBodiesDelivered(seq, bodySeqs) {
      if (!Number.isInteger(seq) || seq < 1) return;
      let changed = false;
      if (bodySeqs !== undefined) {
        for (const bodySeq of bodySeqs) {
          if (!Number.isInteger(bodySeq) || bodySeq < 1) continue;
          if (bodySeq <= bodies || bodiesPaid.has(bodySeq)) continue;
          bodiesPaid.add(bodySeq);
          changed = true;
        }
      }
      // Exact body seqs walk the prefix forward only until the first fact whose body is still
      // unpaid; a bare legacy seq is an assertion that everything through it was paid.
      const limit = bodySeqs === undefined
        ? Math.min(Math.max(bodies, seq), delivered)
        : delivered;
      let next = bodies;
      for (const fact of facts) {
        if (fact.seq <= next) continue;
        if (fact.seq > limit) break;
        const cancelledFact = cancelled.has(fact.seq)
          || (fact.source === 'terminal' && isTerminalFactCancelled(fact.fact));
        if (!fact.owesBody || cancelledFact) {
          next = fact.seq;
          continue;
        }
        if (bodiesPaid.has(fact.seq) || bodySeqs === undefined) {
          next = fact.seq;
          continue;
        }
        break;
      }
      if (next > bodies) {
        bodies = next;
        for (const paid of [...bodiesPaid]) if (paid <= bodies) bodiesPaid.delete(paid);
        changed = true;
      }
      if (!changed) return;
      if (batches > 0) cursorDirty = true;
      else persistNow();
    },
    epoch: () => epochValue,
    openBatch() {
      batches += 1;
      let ended = false;
      return {
        end() {
          if (ended) return;
          ended = true;
          batches -= 1;
          flushCursor();
        },
      };
    },
    cancel(seq) {
      if (!Number.isInteger(seq) || seq < 1 || seq <= delivered || cancelled.has(seq)) return;
      cancelled.add(seq);
      accepted.delete(seq);
      bodiesPaid.delete(seq);
      persistNow();
    },
    cancelTerminal(terminalId, startedAt) {
      if (terminalId === '' || !Number.isFinite(startedAt)) return;
      const identity = terminalIdentity(terminalId, startedAt);
      if (cancelledTerminals.has(identity)) return;
      cancelledTerminals.add(identity);
      persistNow();
    },
    isTerminalCancelled: (terminalId, startedAt) =>
      cancelledTerminals.has(terminalIdentity(terminalId, startedAt)),
    isFactCancelled: (fact) => isTerminalFactCancelled(fact),
    repoint(next) {
      if (next === file) return;
      load(next);
    },
  };
}
