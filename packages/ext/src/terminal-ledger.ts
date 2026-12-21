/**
 * The terminal notice ledger: the durable seam under the terminal notice channel (spec S13). One
 * append-only file per session beside the settlement ledger, holding one line per terminal notice
 * fact (exit, blocked or check-in). The core labels keep the terminal's identity and state, the log
 * file keeps its output, and this ledger keeps which notices pi accepted.
 *
 * Two rules make delivery lossless, the same ones the settlement ledger holds: the fact is appended
 * before it is announced, and `deliveredSeq` is written only after pi accepted the message. A
 * reload, a compaction or a crash re-delivers what was never accepted, once; a retry of a refused
 * notice finds its own line by `key` instead of forking one notice into two facts.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { swallow } from './swallow.ts';
import { repoTasksDir } from './task-store.ts';
import type { NoticeRow } from './index-notices.ts';

export const TERMINAL_NOTICE_KINDS = ['exit', 'blocked', 'checkin'] as const;
export type TerminalNoticeKind = (typeof TERMINAL_NOTICE_KINDS)[number];

export interface TerminalNoticeFact {
  /** Monotonic across the file, starting at 1; the cursor is a seq, never a time. */
  seq: number;
  at: number;
  /** Stable identity of one notice: `exit:<id>:<startedAt>`, or the blocked episode's key. */
  key: string;
  /** The terminal the notice is about (the pane id / remote address). */
  terminalId: string;
  kind: TerminalNoticeKind;
  /** The exact model-facing notice text. */
  content: string;
  /** The renderer details carried with the notice. */
  details: Record<string, unknown>;
  /** False stores the notice silently (rides the next turn) instead of waking the master. */
  wake: boolean;
  /** The row a batch prints for this notice; absent on a fact written before rows were unified. */
  row?: NoticeRow;
}

function isKind(value: unknown): value is TerminalNoticeKind {
  return typeof value === 'string' && (TERMINAL_NOTICE_KINDS as readonly string[]).includes(value);
}

export function formatTerminalNoticeFact(fact: TerminalNoticeFact): string {
  return JSON.stringify({
    seq: fact.seq,
    at: fact.at,
    key: fact.key,
    terminalId: fact.terminalId,
    kind: fact.kind,
    content: fact.content,
    details: fact.details,
    wake: fact.wake,
    ...(fact.row === undefined ? {} : { row: fact.row }),
  });
}

/** One line out of an unknown value; a line that is not a complete fact is not a fact, never throws. */
export function parseTerminalNoticeFact(value: unknown): TerminalNoticeFact | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.seq !== 'number' || !Number.isInteger(rec.seq) || rec.seq < 1) return null;
  if (typeof rec.at !== 'number' || !Number.isFinite(rec.at)) return null;
  if (typeof rec.key !== 'string' || rec.key === '') return null;
  if (typeof rec.terminalId !== 'string' || rec.terminalId === '') return null;
  if (!isKind(rec.kind)) return null;
  if (typeof rec.content !== 'string') return null;
  if (rec.details === null || typeof rec.details !== 'object' || Array.isArray(rec.details)) return null;
  if (typeof rec.wake !== 'boolean') return null;
  const row = rec.row === null || typeof rec.row !== 'object' || Array.isArray(rec.row)
    ? undefined
    : rec.row as NoticeRow;
  return {
    seq: rec.seq,
    at: rec.at,
    key: rec.key,
    terminalId: rec.terminalId,
    kind: rec.kind,
    content: rec.content,
    details: rec.details as Record<string, unknown>,
    wake: rec.wake,
    ...(row === undefined ? {} : { row }),
  };
}

export interface TerminalLedgerParse {
  events: TerminalNoticeFact[];
  /** Highest seq a whole line carried: the next append is one past it. */
  lastSeq: number;
  /** The file ended mid-line: the fragment was dropped and every earlier fact survived. */
  torn: boolean;
}

export function parseTerminalNoticeLedger(text: string): TerminalLedgerParse {
  const torn = text !== '' && !text.endsWith('\n');
  const lines = text.split('\n');
  if (torn) lines.pop();
  const events: TerminalNoticeFact[] = [];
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
    const fact = parseTerminalNoticeFact(value);
    if (!fact || fact.seq <= lastSeq) continue;
    lastSeq = fact.seq;
    events.push(fact);
  }
  return { events, lastSeq, torn };
}

/** The cursor document: `{version: 1, deliveredSeq: n}`; absent, torn or foreign reads as 0. */
export function parseTerminalNoticeCursor(text: string): number {
  return parseTerminalNoticeCursorFile(text).deliveredSeq;
}

/** The whole cursor file: the delivered prefix, suppressed notice facts, and terminal identities
 *  cancelled by a kill/removal so they are never adopted or notified again. */
export function parseTerminalNoticeCursorFile(text: string): {
  deliveredSeq: number;
  cancelled: number[];
  cancelledTerminals: string[];
} {
  const none = { deliveredSeq: 0, cancelled: [] as number[], cancelledTerminals: [] as string[] };
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return none;
    const rec = parsed as Record<string, unknown>;
    if (rec.version !== 1) return none;
    const deliveredSeq = typeof rec.deliveredSeq === 'number' && Number.isInteger(rec.deliveredSeq) && rec.deliveredSeq > 0
      ? rec.deliveredSeq
      : 0;
    const cancelled = Array.isArray(rec.cancelled)
      ? rec.cancelled.filter((value): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0)
      : [];
    const cancelledTerminals = Array.isArray(rec.cancelledTerminals)
      ? rec.cancelledTerminals.filter((value): value is string =>
        typeof value === 'string' && value !== '')
      : [];
    return { deliveredSeq, cancelled, cancelledTerminals };
  } catch {
    return none;
  }
}

/** `<workspace>/tasks/terminal-<sessionId>.jsonl`; null when the session has no id to name one. */
export function terminalNoticeLedgerPath(cwd: string, sessionId: string): string | null {
  const id = sessionId.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64);
  if (id === '') return null;
  return join(repoTasksDir(cwd), `terminal-${id}.jsonl`);
}

export interface TerminalNoticeLedger {
  /** The backing file, or null when the session has no id: everything stays in memory. */
  readonly file: string | null;
  events(): readonly TerminalNoticeFact[];
  lastSeq(): number;
  deliveredSeq(): number;
  /** Whether pi accepted this notice, or a kill/removal suppressed it before it was sent. */
  isDelivered(seq: number): boolean;
  /** Record one fact. Idempotent by `key`: a retry finds its own line instead of a second fact. */
  append(input: Omit<TerminalNoticeFact, 'seq'>): TerminalNoticeFact;
  /** Record one accepted seq and move the cursor over the contiguous prefix now whole. Call only
   *  after pi accepted the message — never before. */
  markDelivered(seq: number): void;
  /** Suppress a fact permanently (a killed or removed terminal never notifies), even above a gap. */
  cancel(seq: number): void;
  /** Suppress a terminal identity across reloads: even if its labels survive a partial failure or
   *  crash, it is neither adopted nor notified. */
  cancelTerminal(terminalId: string, startedAt: number): void;
  isTerminalCancelled(terminalId: string, startedAt: number): boolean;
  /** Whether a stored notice fact belongs to a cancelled terminal identity. */
  isFactCancelled(fact: TerminalNoticeFact): boolean;
  /** Point the ledger at another file and re-read it (a session's checkout can move). */
  repoint(file: string | null): void;
}

/** tmp + rename: a crash mid-write leaves the previous cursor intact. */
function writeCursor(
  file: string,
  value: number,
  cancelled: readonly number[],
  cancelledTerminals: readonly string[],
): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    const doc: Record<string, unknown> = { version: 1, deliveredSeq: value };
    if (cancelled.length > 0) doc.cancelled = cancelled;
    if (cancelledTerminals.length > 0) doc.cancelledTerminals = cancelledTerminals;
    writeFileSync(tmp, `${JSON.stringify(doc)}\n`);
    renameSync(tmp, file);
  } catch (err) {
    console.error(`[piher] terminal notice cursor write failed: ${file}: ${(err as Error).message}`);
  }
}

function terminalIdentity(terminalId: string, startedAt: number): string {
  return `${terminalId}:${startedAt}`;
}

export function openTerminalNoticeLedger(opts: { file: string | null }): TerminalNoticeLedger {
  let file: string | null = null;
  let cursorFile: string | null = null;
  let events: TerminalNoticeFact[] = [];
  let lastSeq = 0;
  let needsSeparator = false;
  let delivered = 0;
  const byKey = new Map<string, TerminalNoticeFact>();
  const accepted = new Set<number>();
  const cancelled = new Set<number>();
  const cancelledTerminals = new Set<string>();

  function load(next: string | null): void {
    file = next;
    cursorFile = next === null ? null : `${next}.seq`;
    let text = '';
    if (file !== null) {
      try {
        text = readFileSync(file, 'utf8');
      } catch (err) {
        swallow('terminal-ledger.read', err);
      }
    }
    const parsed = parseTerminalNoticeLedger(text);
    events = parsed.events;
    lastSeq = parsed.lastSeq;
    needsSeparator = parsed.torn;
    delivered = 0;
    cancelled.clear();
    cancelledTerminals.clear();
    if (cursorFile !== null) {
      try {
        const cursor = parseTerminalNoticeCursorFile(readFileSync(cursorFile, 'utf8'));
        delivered = cursor.deliveredSeq;
        for (const seq of cursor.cancelled) cancelled.add(seq);
        for (const identity of cursor.cancelledTerminals) cancelledTerminals.add(identity);
      } catch (err) {
        swallow('terminal-ledger.read-cursor', err);
      }
    }
    delivered = Math.min(delivered, lastSeq);
    for (const seq of [...cancelled]) if (seq <= delivered || seq > lastSeq) cancelled.delete(seq);
    accepted.clear();
    byKey.clear();
    for (const fact of events) byKey.set(fact.key, fact);
  }

  function persist(): void {
    if (cursorFile === null) return;
    const list = [...cancelled].filter((seq) => seq > delivered).sort((a, b) => a - b);
    const terminals = [...cancelledTerminals].sort();
    writeCursor(cursorFile, delivered, list, terminals);
  }

  load(opts.file);

  return {
    get file() {
      return file;
    },
    events: () => events,
    lastSeq: () => lastSeq,
    deliveredSeq: () => delivered,
    isDelivered: (seq) => seq <= delivered || cancelled.has(seq),
    append(input) {
      const seen = byKey.get(input.key);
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
          // Still in memory for this process; only a crash before the next append could lose it.
          console.error(`[piher] terminal notice ledger append failed: ${target}: ${(err as Error).message}`);
        }
      }
      events.push(fact);
      byKey.set(fact.key, fact);
      return fact;
    },
    markDelivered(seq) {
      if (!Number.isInteger(seq) || seq < 1) return;
      accepted.add(seq);
      let next = delivered;
      for (const fact of events) {
        if (fact.seq <= next) continue;
        if (!accepted.has(fact.seq) && !cancelled.has(fact.seq)) break;
        next = fact.seq;
      }
      if (next <= delivered) return;
      delivered = next;
      for (const seq of [...cancelled]) if (seq <= delivered) cancelled.delete(seq);
      persist();
    },
    cancel(seq) {
      if (!Number.isInteger(seq) || seq < 1 || seq <= delivered || cancelled.has(seq)) return;
      cancelled.add(seq);
      persist();
    },
    cancelTerminal(terminalId, startedAt) {
      if (terminalId === '' || !Number.isFinite(startedAt)) return;
      const identity = terminalIdentity(terminalId, startedAt);
      if (cancelledTerminals.has(identity)) return;
      cancelledTerminals.add(identity);
      persist();
    },
    isTerminalCancelled: (terminalId, startedAt) =>
      cancelledTerminals.has(terminalIdentity(terminalId, startedAt)),
    isFactCancelled(fact) {
      const prefix = `${fact.kind}:${fact.terminalId}:`;
      if (!fact.key.startsWith(prefix)) return false;
      const rest = fact.key.slice(prefix.length);
      const sep = rest.indexOf(':');
      const startedAt = Number(sep >= 0 ? rest.slice(0, sep) : rest);
      if (!Number.isFinite(startedAt)) return false;
      return cancelledTerminals.has(terminalIdentity(fact.terminalId, startedAt));
    },
    repoint(next) {
      if (next === file) return;
      load(next);
    },
  };
}
