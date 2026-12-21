/**
 * The settlement ledger: the durable seam under the notice channel (E1). One append-only file per
 * session, sitting beside the task records it describes (the workspace's `tasks/` directory
 * under the agent dir), holding one line
 * per fact piher knows about a worker.
 *
 * Why a file and not the core: the core's documents are key/value with compare-and-swap, so
 * "append" would be read-modify-write of an unbounded array — a lost update per writer instead of a
 * fact. One writer (the master's extension process) appending lines needs no CAS at all.
 *
 * Why beside the records and not in the session state root: the ledger and the row it explains
 * answer the same question together — the row is the task's current state, the ledger is what
 * happened to it — so they move, get backed up and get swept as one directory. The file is named per
 * session (`settlement-<sessionId>.jsonl`) because the delivery cursor is per session: a session
 * replays its own settlements, and two sessions never write the same file.
 *
 * Two rules make delivery lossless. **`deliveredSeq` is written only after pi accepted the message**:
 * the notice buffer holds RAM, so anything it was given and did not hand to pi is not delivered — no
 * matter what the row says. Writing the fact here first and the cursor last means a crash, a
 * `/reload` or a compaction re-delivers what was never read (at least once, idempotent by
 * `(taskId, at)`), instead of losing it for good. And the cursor is a **prefix, never a high-water
 * mark**: acceptances arrive out of order (a refused notice is requeued while a later fact goes
 * out), so a cursor that jumped to the highest accepted seq would skip the gap below it forever.
 *
 * The duplicate bound is "at most one duplicate each", and it only holds because **one delivery is
 * one step**: a batch pi took as a single message is recorded with a single cursor write
 * (`openBatch`), so a crash can never record part of it and re-deliver the rest on the next start.
 * Recording a batch notice by notice would leave the unrecorded tail to be re-delivered although pi
 * already read it, and the documented bound would be false.
 *
 * File format — one JSON object per line, terminated by `\n`, fields in this order:
 * `{seq, at, taskId, pane, turn, kind, group?, payloadRef?}`. Line-delimited rather than one JSON
 * document because the file only ever grows from its end: an append is one `write`, a torn tail
 * costs the last line and nothing else, and no reader ever rewrites what an earlier process wrote.
 * No migration and no compatibility window: a row with no ledger line is legacy and is not replayed.
 *
 * What the poller writes today are the three kinds the master acts on — `settled`, `failed`,
 * `pane-gone`; `spawned`, `booted`, `steered` and `retired` are in the format because they are the
 * same kind of fact, and the phases after this one record them. The file is never pruned by age or
 * count (S8): one line per settlement is the price of a settlement nobody can lose.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { swallow } from './swallow.ts';
import { repoTasksDir } from './task-store.ts';

/** Every fact kind the ledger understands. `settled | failed | pane-gone` are the ones the master
 *  acts on (a settlement notice); the rest are recorded facts with no delivery of their own yet. */
export const SETTLEMENT_EVENT_KINDS = [
  'spawned', 'booted', 'failed', 'settled', 'steered', 'retired', 'pane-gone',
] as const;

export type SettlementEventKind = (typeof SETTLEMENT_EVENT_KINDS)[number];

/** Kinds whose delivery the master acts on: these are what a restart re-delivers. */
const SETTLEMENT_FACT_KINDS: ReadonlySet<SettlementEventKind> = new Set<SettlementEventKind>([
  'settled', 'failed', 'pane-gone',
]);

export function isSettlementFact(kind: SettlementEventKind): boolean {
  return SETTLEMENT_FACT_KINDS.has(kind);
}

export interface SettlementEvent {
  /** Monotonic across the file, starting at 1. The cursor is a seq, never a time. */
  seq: number;
  /** When the fact happened: the settlement's own `at` for a report document, the observation's
   *  clock for a pane that went. Half of the delivery key `(taskId, at)`, alongside `taskId`. */
  at: number;
  taskId: string;
  /** The worker address the fact is about (its terminal id). */
  pane: string;
  /** The core's turn counter, or null when the observer could not read one. */
  turn: number | null;
  kind: SettlementEventKind;
  /** Reserved for E1's aggregate delivery (a phase's settlements in one group). Not emitted yet. */
  group?: string;
  /** Where the fact's payload lives (`piher.rep.<pane>` for a report document), so a re-delivery
   *  reads the body instead of trusting a copy of it. */
  payloadRef?: string;
}

/** The delivery key: one settlement, one identity, across restarts. */
export function settlementKey(taskId: string, at: number): string {  return `${taskId}:${at}`;
}

/** One ledger line. Field order is fixed so the file stays readable and diffable. */
export function formatSettlementEvent(event: SettlementEvent): string {
  return JSON.stringify({
    seq: event.seq,
    at: event.at,
    taskId: event.taskId,
    pane: event.pane,
    turn: event.turn,
    kind: event.kind,
    ...(event.group === undefined ? {} : { group: event.group }),
    ...(event.payloadRef === undefined ? {} : { payloadRef: event.payloadRef }),
  });
}

function isKind(value: unknown): value is SettlementEventKind {
  return typeof value === 'string' && (SETTLEMENT_EVENT_KINDS as readonly string[]).includes(value);
}

/** One line out of an unknown value. A line that is not a complete fact is not a fact: never throws. */
export function parseSettlementEvent(value: unknown): SettlementEvent | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.seq !== 'number' || !Number.isInteger(rec.seq) || rec.seq < 1) return null;
  if (typeof rec.at !== 'number' || !Number.isFinite(rec.at)) return null;
  if (typeof rec.taskId !== 'string' || rec.taskId === '') return null;
  if (typeof rec.pane !== 'string') return null;
  const turn = rec.turn === null || rec.turn === undefined
    ? null
    : (typeof rec.turn === 'number' && Number.isInteger(rec.turn) ? rec.turn : null);
  if (!isKind(rec.kind)) return null;
  return {
    seq: rec.seq,
    at: rec.at,
    taskId: rec.taskId,
    pane: rec.pane,
    turn,
    kind: rec.kind,
    ...(typeof rec.group === 'string' ? { group: rec.group } : {}),
    ...(typeof rec.payloadRef === 'string' ? { payloadRef: rec.payloadRef } : {}),
  };
}

export interface LedgerParse {
  events: SettlementEvent[];
  /** The highest seq a whole line carried: the next append is one past it. */
  lastSeq: number;
  /** The file ended mid-line: the fragment was dropped and every earlier event survived. */
  torn: boolean;
}

/**
 * Read the ledger tolerantly. Three things a crash can leave behind, and none of them costs an
 * earlier event: a last line with no terminator (the write never finished), a line that does not
 * parse at all (a fragment glued to the next append), and a repeated or backwards seq (only one
 * writer exists, so a repeat is not a fact). Monotonic acceptance is also what makes the parse
 * stable across a repaired tail.
 */
export function parseSettlementLedger(text: string): LedgerParse {
  const torn = text !== '' && !text.endsWith('\n');
  const lines = text.split('\n');
  if (torn) lines.pop();
  const events: SettlementEvent[] = [];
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
    const event = parseSettlementEvent(value);
    if (!event || event.seq <= lastSeq) continue;
    lastSeq = event.seq;
    events.push(event);
  }
  return { events, lastSeq, torn };
}

/** The cursor document: `{version: 1, deliveredSeq: n}`. Absent, torn or foreign reads as 0 — a
 *  lost cursor re-delivers the facts above it instead of dropping a settlement, and a whole batch
 *  that was accepted but never recorded comes back at most once each, because a batch is one
 *  cursor step and not a run of them. */
export function parseSettlementCursor(text: string): number {
  return parseSettlementCursorFile(text).deliveredSeq;
}

/** The whole cursor file: the rows' cursor, and the bodies' when the build that wrote it had one
 *  (absent means every body it owed went out inline, so it starts level with `deliveredSeq`). */
export function parseSettlementCursorFile(text: string): { deliveredSeq: number; bodySeq?: number } {
  const none = { deliveredSeq: 0 };
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return none;
    const rec = parsed as Record<string, unknown>;
    if (rec.version !== 1) return none;
    const seq = (value: unknown): number =>
      typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0;
    const deliveredSeq = seq(rec.deliveredSeq);
    if (deliveredSeq === 0) return none;
    const bodySeq = seq(rec.bodySeq);
    return bodySeq === 0 ? { deliveredSeq } : { deliveredSeq, bodySeq };
  } catch {
    return none;
  }
}

/**
 * What a restart must re-deliver: every settlement fact after the cursor that this session does not
 * already hold. `settledThroughAt` is the per-task half of the rule — the record's `consumedAt`, now
 * written only when pi accepted — so the one event a crash can leave straddling "accepted, cursor
 * not yet written" is recognised and skipped instead of shown twice.
 */
export function planLedgerReplay(input: {
  events: readonly SettlementEvent[];
  deliveredSeq: number;
  /** The settlement time this session already holds for the task: `-1` when it holds none (deliver),
   *  and `Number.POSITIVE_INFINITY` when the task is final, so nothing of its history is re-delivered. */
  settledThroughAt: (taskId: string) => number;
}): SettlementEvent[] {
  const out: SettlementEvent[] = [];
  for (const event of input.events) {
    if (event.seq <= input.deliveredSeq) continue;
    if (!isSettlementFact(event.kind)) continue;
    if (event.at <= input.settledThroughAt(event.taskId)) continue;
    out.push(event);
  }
  return out;
}

/** `<workspace>/tasks/settlement-<sessionId>.jsonl`; null when the session has no id. The name
 *  stays out of `listTaskRecords`, which reads `.json`. */
export function settlementLedgerPath(cwd: string, sessionId: string): string | null {
  const id = sessionId.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 64);
  if (id === '') return null;
  return join(repoTasksDir(cwd), `settlement-${id}.jsonl`);
}

export interface SettlementLedger {
  /** The backing file, or null when the session has no id to name one. Then every method still
   *  works, in memory only — the session behaves exactly as it did before. */
  readonly file: string | null;
  events(): readonly SettlementEvent[];
  lastSeq(): number;
  /** Bytes the last {@link SettlementLedger} load read off disk: a file that holds text and not one
   *  fact is somebody else's ledger (or an overwritten one), and a reader that answers to a person
   *  has to say that instead of ``nothing new``. */
  sourceBytes(): number;
  /** The last line of the file had no terminator when it was read: the write never finished, so the
   *  newest fact may be the one that is missing. */
  torn(): boolean;
  /** Every seq at or below this one was accepted, and the one above it was not: the cursor is the
   *  contiguous prefix of accepted facts, so an out-of-order acceptance cannot hide a pending one
   *  below it. Everything above the prefix is re-delivered on the next start. */
  deliveredSeq(): number;
  /** Record one fact. Idempotent by `(taskId, at)` for settlement facts: a refused notice is
   *  retried with the same identity, so a retry never forks one settlement into two ledger lines. */
  append(input: Omit<SettlementEvent, 'seq'>): SettlementEvent;
  /** Record one accepted seq and move the cursor over the prefix that is now whole. Call it only
   *  after pi accepted the message — never before. `epoch` is the {@link epoch} the acceptance was
   *  judged under: a seq minted for a previous file is not a fact about this one (the pane id, and
   *  the seq with it, may already belong to another task), so a stale acceptance is ignored. */
  markDelivered(seq: number, epoch?: number): void;
  /** Every report body up to this seq has reached the master, inline or in a later delivery: the
   *  half of the truth the rows do not carry. A cursor from a build that predates it reads as
   *  `deliveredSeq`, because every body it owes was delivered inline by construction. */
  bodiesDeliveredSeq(): number;
  /** Move the body cursor to `seq`, the last seq this delivery finished with (whether or not it had a
   *  body). Call it after pi accepted, in the same `finally` as {@link markDelivered}. Declared apart
   *  from the row cursor because a delivery can be complete in rows and incomplete in bodies. */
  markBodiesDelivered(seq: number): void;
  /** Which file this object currently reads and writes: it changes on every {@link repoint}. An
   *  acceptance captures it when the fact is announced and hands it back to `markDelivered`, so a
   *  notice buffered against the previous file cannot mark a seq of the new one delivered. */
  epoch(): number;
  /** Advance the cursor for a whole delivery in one step: every acceptance until `end` is recorded
   *  with a single cursor write, so a crash between two of them cannot leave half a batch that pi
   *  read as one message recorded and re-deliver the rest. `end` is idempotent and must be called
   *  in a `finally`, or the cursor would never reach the disk. */
  openBatch(): { end(): void };
  /** Point this same ledger at another file and re-read it. One object serves the whole process, so
   *  the poller that captured it at mount keeps writing to whatever the session's checkout became. */
  repoint(file: string | null): void;
}

/** tmp + rename: a crash mid-write leaves the previous cursor intact, like the task documents. */
function writeCursor(file: string, value: number, bodyValue: number): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, deliveredSeq: value, bodySeq: bodyValue })}\n`);
    renameSync(tmp, file);
  } catch (err) {
    // A cursor left behind only costs a duplicate on the next start; it never drops a settlement.
    console.error(`[piher] settlement cursor write failed: ${file}: ${(err as Error).message}`);
  }
}

/**
 * A body that owes the master: its ledger fact, whose report it is, and the text read from the core.
 * The delivery carries what fits and the rest stays owed, so this is the unit of the debt.
 */
export interface OwedBody {
  seq: number;
  /** The pane / agent id whose report this is. */
  id: string;
  text: string;
  /** The notice source; absent/`settlement` print the report wording, `terminal` the tail wording. */
  kind?: 'settlement' | 'terminal';
}

/**
 * The facts whose report body still owes the master, in the order they must arrive: settlement facts
 * above the body cursor that name a payload. Bodies are delivered in `seq` order, so the cursor is a
 * prefix like `deliveredSeq` is, and a body is never reordered to fill a gap in a delivery.
 */
export function planOwedBodies(input: {
  events: readonly SettlementEvent[];
  bodySeq: number;
}): SettlementEvent[] {
  const out: SettlementEvent[] = [];
  for (const event of input.events) {
    if (event.seq <= input.bodySeq) continue;
    if (!isSettlementFact(event.kind)) continue;
    if (event.payloadRef === undefined) continue;
    out.push(event);
  }
  return out;
}

/**
 * Open (or create) the ledger for a session. `file: null` keeps everything in memory, which is what
 * a session with no id to name a file gets.
 */
export function openSettlementLedger(opts: { file: string | null }): SettlementLedger {
  let file: string | null = null;
  let cursorFile: string | null = null;
  let events: SettlementEvent[] = [];
  let lastSeq = 0;
  /** A torn tail left no terminator, so the next append must start a fresh line before its own. */
  let needsSeparator = false;
  let delivered = 0;
  /** Bodies: the prefix of facts whose report already reached the master. Same discipline as
   *  `delivered`, one cursor further back in the pipeline. */
  let bodies = 0;
  /** What the last `load` read: the file's size, and whether its last line was unfinished. */
  let loadedBytes = 0;
  let loadedTorn = false;
  /** Facts already appended, by `(taskId, at)`: the retry of a refused notice finds its own line. */
  const facts = new Map<string, SettlementEvent>();
  /** Seqs pi accepted in this process, including ones above a gap that is still open. The cursor
   *  crosses them only once every fact below is accepted too — and it never has to remember them
   *  across a restart, because what it wrote was already a prefix. */
  const accepted = new Set<number>();
  /** Which file the state above describes. Bumped by every load, so an acceptance captured before a
   *  `repoint` can be recognised as belonging to a file this ledger no longer answers for. */
  let epochValue = 0;
  /** Open delivery batches: while one is open the cursor write waits, so a batch's acceptances land
   *  in one step instead of one write each. */
  let batches = 0;
  /** The in-memory cursor is ahead of the file (an acceptance inside a batch): `end` writes it. */
  let cursorDirty = false;

  function flushCursor(): void {
    if (batches > 0 || !cursorDirty || cursorFile === null) return;
    cursorDirty = false;
    writeCursor(cursorFile, delivered, bodies);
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
        swallow('settlement-ledger.read', err);
      }
    }
    loadedBytes = Buffer.byteLength(text, 'utf8');
    const parsed = parseSettlementLedger(text);
    events = parsed.events;
    lastSeq = parsed.lastSeq;
    loadedTorn = parsed.torn;
    needsSeparator = parsed.torn;
    delivered = 0;
    bodies = 0;
    if (cursorFile !== null) {
      try {
        const raw = parseSettlementCursorFile(readFileSync(cursorFile, 'utf8'));
        delivered = raw.deliveredSeq;
        // No `bodySeq` means the cursor predates deferred delivery, and in that build every body was
        // delivered inline or pointed at: starting at `delivered` re-sends nothing already read.
        bodies = raw.bodySeq ?? raw.deliveredSeq;
      } catch (err) {
        swallow('settlement-ledger.read-cursor', err);
      }
    }
    // A cursor ahead of the file is not a fact about the file: the ledger was truncated or replaced,
    // so trust the events that are actually there.
    delivered = Math.min(delivered, lastSeq);
    bodies = Math.min(bodies, delivered);
    accepted.clear();
    cursorDirty = false;
    facts.clear();
    for (const event of events) {
      if (isSettlementFact(event.kind)) facts.set(settlementKey(event.taskId, event.at), event);
    }
  }

  load(opts.file);

  return {
    get file() {
      return file;
    },
    events: () => events,
    lastSeq: () => lastSeq,
    sourceBytes: () => loadedBytes,
    torn: () => loadedTorn,
    deliveredSeq: () => delivered,
    append(input) {
      if (isSettlementFact(input.kind)) {
        const seen = facts.get(settlementKey(input.taskId, input.at));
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
          // The fact is still in memory and this process still delivers it; only a crash before the
          // next successful append could lose it, which is where the ledger already was.
          console.error(`[piher] settlement ledger append failed: ${target}: ${(err as Error).message}`);
        }
      }
      events.push(event);
      if (isSettlementFact(event.kind)) facts.set(settlementKey(event.taskId, event.at), event);
      return event;
    },
    markDelivered(seq, epoch) {
      if (!Number.isInteger(seq) || seq < 1) return;
      if (epoch !== undefined && epoch !== epochValue) return;
      accepted.add(seq);
      // Walk the file forward: a fact kind still waiting ends the prefix. A seq with no line behind
      // it (a torn tail that lost one) is skipped, not waited for — nothing can ever deliver it.
      let next = delivered;
      for (const event of events) {
        if (event.seq <= next) continue;
        if (isSettlementFact(event.kind) && !accepted.has(event.seq)) break;
        next = event.seq;
      }
      if (next <= delivered) return;
      delivered = next;
      if (batches > 0) cursorDirty = true;
      else if (cursorFile !== null) writeCursor(cursorFile, next, bodies);
    },
    bodiesDeliveredSeq: () => bodies,
    markBodiesDelivered(seq) {
      if (!Number.isInteger(seq) || seq < 1) return;
      // Bodies drain in order and in one run, so no gap can open under this cursor: a max is the
      // whole rule. It never passes the row cursor — a body is not owed before its row is delivered.
      const next = Math.min(Math.max(bodies, seq), delivered);
      if (next <= bodies) return;
      bodies = next;
      if (batches > 0) cursorDirty = true;
      else if (cursorFile !== null) writeCursor(cursorFile, delivered, next);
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
    repoint(next) {
      if (next === file) return;
      load(next);
    },
  };
}
