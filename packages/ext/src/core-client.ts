/**
 * Minimal herdr-core (`hc`) client used inside the pi extension.
 *
 * Written against hc 0.1.22 (protocol generation 1); the request shapes piher builds are pinned to the
 * OpenRPC snapshot in test/fixtures/hc-contract.json (`hc schema`). After a core upgrade, regenerate
 * the fixture and re-run the contract test. An older core keeps working: everything added since is an
 * optional field, and a core that does not know it ignores it (`docs` on `events.subscribe`, 0.1.22).
 *  - Transport is JSON-RPC 2.0, one message per line, plain mode; one connection per request.
 *  - Errors carry a stable `data.kind` (not_found, blocked, status_mismatch, finished, unavailable…);
 *    `CoreError.kind` exposes it so callers branch on kind, never on message text.
 *  - Status is whatever the program reports through OSC 7501; piher never writes status through the API.
  *  - Metadata lives in terminal labels under `piher.*`; an empty value removes a label.
 *
 * Terminal addresses (`t7`) take the place of herdr TUI pane ids; the Herdr app shows a terminal that
 * carries `herdr.space`/`herdr.tab` labels as a pane of that tab, so callers keep calling them panes.
 */
import * as net from 'node:net';

/** Core release the request shapes were written and contract-tested against. That is the pin, not the
 *  minimum: piher still runs on 0.1.16, where the optional fields it sends since are ignored. */
export const CORE_VERSION_PINNED = '0.1.22';

/* ── Types ──────────────────────────────────────────────────────────── */

/** OSC 7501 words as core reports them; `unknown` = the program never reported (or its record was cleared). */
export type CoreStatus = 'idle' | 'working' | 'blocked' | 'done' | 'error' | 'unknown';

export interface CoreEnv {
  socketPath: string;
  /** This process's own terminal address (`HC_TERMINAL_ID`). */
  terminalId: string;
}

export interface TerminalForeground {
  pid: number;
  name: string;
  argv: string[];
  cwd: string;
}

export interface TerminalInfo {
  id: string;
  name: string | null;
  state: 'live' | 'finished';
  status: CoreStatus;
  /** permission | question | auth while blocked, when the program said. */
  statusKind: string | null;
  statusMsg: string | null;
  statusApp: string | null;
  labels: Record<string, string>;
  parent: string | null;
  cwd: string;
  foreground: TerminalForeground | null;
  exitCode: number | null;
  reason: string | null;
  turn: number;
  title: string;
}

export interface RunOptions {
  /** Program and arguments; omit both argv and line for the machine's shell. */
  argv?: readonly string[];
  /** A shell line run by the machine's shell (`sh -c`). */
  line?: string;
  cwd?: string;
  /** Set on top of the CORE's environment (not the caller's): pass everything the program needs. */
  env?: Record<string, string>;
  labels?: Record<string, string>;
  name?: string;
  /** Run it on another machine (see `hc machine ls`); its address is `machine/t7`. */
  on?: string;
  /** Default: this terminal is the parent; `null` = no parent. */
  parent?: string | null;
  /** Keep core's `<hc from=…>` notes out of the parent's PTY (D45: PTY input is for humans). */
  noNotify?: boolean;
  /** Recover the terminal in place after a core crash/restart; labels survive. */
  keep?: boolean;
  /** Remove the pane right after it exits; the log path stays permanent. */
  rm?: boolean;
}

export interface MachineExecOptions {
  on: string;
  argv: readonly string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Seconds before it and everything it started are ended (core default 60, at most 600). */
  timeout?: number;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: number | null;
  truncated: boolean;
  timedOut: boolean;
  ms: number;
}

export interface FileReadOptions {
  on: string;
  path: string;
  cwd?: string;
  offset?: number;
  limit?: number;
}

export interface FileReadResult {
  text: string;
  first: number;
  last: number;
  lines: number;
}

export interface FileWriteOptions {
  on: string;
  path: string;
  cwd?: string;
  data: string;
}

export interface FileEditOptions {
  on: string;
  path: string;
  cwd?: string;
  edits: ReadonlyArray<{ old: string; new: string }>;
}

export interface FileResult {
  path: string;
  bytes: number;
}

export interface PutResult {
  path: string;
  bytes: number;
}

export interface ReadBuffer {
  text: string;
  /** False when part of what was asked for may be missing (a full-screen app read while working). */
  complete: boolean;
  /** How the text was obtained: screen, history or stitched (read by scrolling a full-screen app). */
  how?: string | null;
  /** Why only the screen (working, blocked or error): a full-screen app is not scrolled then. */
  why?: string | null;
}

/** `terminal.wait`'s answer for one terminal, children included. */
export interface WaitOutcome {
  terminal: string | null;
  /** False on a check-in timeout: the terminal is still running. */
  ended: boolean;
  reason: string;
  status: string | null;
  exitCode: number | null;
  turn: number;
  from: string | null;
  children: WaitOutcome[];
  /** Set when the core could not answer the wait (refusal or transport error). */
  unavailable?: true;
  /** The core's error detail when the wait was unavailable, so a caller can report it. */
  error?: string;
}

export interface WaitRequest {
  terminal?: string;
  children?: 'any' | 'all';
  output?: string;
  timeoutMs: number;
}

/** `terminal.send`'s own verdict: the core pastes the text and then says whether the program went
 *  `working` because of it. `started: null` means nobody reported status, so nothing is proven
 *  (spec S22) — a caller must not read a paste as a delivered task. */
export interface SendResult {
  started: boolean | null;
  /** The program's status word when the text went in (null: it never said). */
  status: string | null;
  /** The turn when the text went in. */
  turn: number;
}

export type InterruptOutcome = 'stopped' | 'exited' | 'still_working' | 'unknown';

export class CoreError extends Error {
  readonly kind: string;
  readonly hint: string | null;
  constructor(method: string, kind: string, message: string, hint: string | null) {
    super(`${kind}: ${message}${hint ? ` (${hint})` : ''}`);
    this.name = 'CoreError';
    this.kind = kind;
    this.hint = hint;
    void method;
  }
}

export function isCoreErrorKind(err: unknown, kind: string): boolean {
  return err instanceof CoreError && err.kind === kind;
}

/* ── Environment ─────────────────────────────────────────────────────── */

export function detectCoreEnv(env: NodeJS.ProcessEnv = process.env): CoreEnv | null {
  const socketPath = env.HC_TERMINAL_SOCKET;
  const terminalId = env.HC_TERMINAL_ID;
  if (!socketPath || !terminalId) return null;
  return { socketPath, terminalId };
}

/** Environment a child terminal should start with: core sets env on top of ITS OWN environment, so
 *  the caller's (provider keys, PATH from the user's shell, TERM identity) must be passed explicitly.
 *  Core's per-terminal identity (`HC_*`) is never forwarded — the child gets its own.
 *
 *  The child inherits everything else this process carries, which is why an override of `undefined`
 *  REMOVES a key: a fact that must not travel (a parent's right to delegate) cannot be expressed by
 *  leaving it out of this map, only by deleting it from the result. */
export function childEnvironment(
  base: NodeJS.ProcessEnv,
  overrides: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || k.startsWith('HC_')) continue;
    out[k] = v;
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}

/** Tool-result sentence when there is no core terminal: what is missing, and the one command that
 *  fixes it. The install hint lives here so a missing `hc` never reads as a piher bug. */
export const CORE_REQUIRED =
  'no herdr-core terminal (HC_TERMINAL_SOCKET/HC_TERMINAL_ID) — install herdr-core: ' +
  'curl -fsSL https://releases.herdr.dev/core/install.sh | sh';

/** Transport failure (core stopped, stale socket) → one sentence the model can act on; null otherwise. */
export function coreUnavailableHint(err: unknown): string | null {
  if (err instanceof CoreError) return null;
  const msg = String((err as { message?: unknown })?.message ?? err);
  if (!/ENOENT|ECONNREFUSED|ECONNRESET|EPIPE|ENOTCONN|not connected|socket|connect |timeout|connection closed/i.test(msg)) {
    return null;
  }
  return `herdr-core unreachable (${msg}) — check that the core is running (\`hc server status\`) and HC_TERMINAL_SOCKET matches its socket`;
}

/* ── Interface ───────────────────────────────────────────────────────── */

export interface CoreClientLike {
  readonly available: boolean;
  /** This process's own terminal address, when it runs inside one: the join that finds the caller's
   *  space even when its terminal carries no placement label. */
  readonly selfId?: string;
  /** Set (non-empty) or remove (null/empty) labels on a terminal (default this one). Resolves
   *  true when applied (or the terminal is already gone), false when it could not be applied. */
  setLabels(labels: Record<string, string | null>, terminal?: string): Promise<boolean | void>;
  /** `herdr.space`/`herdr.tab` of this terminal, so children land in the same tab of the app. */
  placementLabels(): Promise<Record<string, string>>;
  getTerminal(id: string): Promise<TerminalInfo | null>;
  listTerminals(opts?: { labels?: Record<string, string>; all?: boolean }): Promise<TerminalInfo[]>;
  run(opts: RunOptions): Promise<TerminalInfo>;
  /** Paste text and press Enter (core waits for ~3 s of human quiet) and report whether a turn
   *  started (`SendResult`): the paste alone is not delivery. `if` makes the paste conditional on the
   *  program's status AT THE MOMENT IT TYPES, so readiness and the paste are one request: a program
   *  that stopped being ready in the gap is refused with `status_mismatch` and nothing is typed. */
  send(id: string, text: string, opts?: { force?: boolean; if?: 'idle' | 'working' }): Promise<SendResult>;
  keys(id: string, keys: readonly string[]): Promise<void>;
  interrupt(id: string): Promise<InterruptOutcome>;
  read(id: string, opts?: { lines?: number }): Promise<ReadBuffer>;
  /** This terminal's children (workers, shells it started), kept live by one event subscription. */
  watchChildren(): WorkerWatch;
  /** S17: every terminal below `paneId`, deepest first, from ONE `terminal.list` — every
   *  terminal it returns carries its `parent`, so the subtree is a walk over those edges rather
   *  than a request per level (`hc ls --json` drops the field, the core's `terminal.list` does
   *  not). Live terminals only: a finished one needs no reaping. */
  descendants(paneId: string): Promise<TerminalInfo[]>;
  /** `doc` notifications for the documents named here (`piher.cmd.t7`, or a prefix ending in `*`).
   *  It is a second subscription because `events.subscribe` takes over the connection it is sent on
   *  (spec S23, S24), and naming only documents hears only documents. An empty list hears every one:
   *  so does a core older than 0.1.22, which ignores the field, so callers keep their own name check. */
  watchDocuments(docs: readonly string[], onDoc: (name: string | null) => void): DocWatch;
  /** One `terminal.wait`: exit, idle/status, output pattern or children news; a timeout is a check-in. */
  waitTerminal(req: WaitRequest): Promise<WaitOutcome>;
  kill(id: string): Promise<void>;
  /** Remove a finished terminal; a missing one is not an error. */
  remove(id: string): Promise<void>;
  /** Run one program with no terminal on a machine; returns its output and exit code. */
  machineExec(opts: MachineExecOptions): Promise<ExecResult>;
  fileRead(opts: FileReadOptions): Promise<FileReadResult>;
  fileWrite(opts: FileWriteOptions): Promise<FileResult>;
  fileEdit(opts: FileEditOptions): Promise<FileResult>;
  /** Send a local file's bytes beside a terminal (on its machine); returns where it landed. */
  putFile(terminal: string, name: string, data: Buffer): Promise<PutResult>;
  /** Read a core-global JSON document and its version (version 0 = never written). Null when there
   *  is no core to read from. */
  docGet(name: string): Promise<{ value: unknown; version: number } | null>;
  /** Write a document guarded by its version (compare-and-swap): stale versions fail with a
   *  `conflict` CoreError — answer with `docGet` and a retry, never an overwrite. Resolves the
   *  new version. */
  docSet(name: string, value: unknown, version: number): Promise<number>;
  serverVersion(): Promise<string | null>;
}

/**
 * Live view of this terminal's children: one `events.subscribe {children_of}` connection, a snapshot
 * patched by events, and a per-terminal change counter consumers wait on instead of polling.
 * Opens lazily on first use, reconnects with backoff, and re-snapshots after `missed` or a reconnect;
 * a snapshot rebuild or a disconnect counts as a change for every terminal so waiters re-evaluate.
 * While disconnected the snapshot is stale: callers must check `connected` before trusting it.
 */
export interface WorkerWatch {
  readonly connected: boolean;
  /** First snapshot in → true; the first connection attempt failed → false (retries continue). */
  ready(): Promise<boolean>;
  get(id: string): TerminalInfo | undefined;
  list(): TerminalInfo[];
  /** Change counter for one terminal; compare with `changed`. */
  version(id: string): number;
  /** Resolves true once `version(id)` passes `since`, false after `timeoutMs` (or on close). */
  changed(id: string, since: number, timeoutMs: number): Promise<boolean>;
  close(): void;
}

/**
 * A live `doc` subscription (spec S23, S24). `onDoc` receives the document name of every `doc`
 * notification, and `null` once per (re)subscription — the notification carries no value, and while
 * disconnected the caller may have missed one, so `null` means "read what you care about now".
 */
export interface DocWatch {
  readonly connected: boolean;
  close(): void;
}

/* ── Decoding ────────────────────────────────────────────────────────── */

const STATUS_WORDS: Record<string, true> = { idle: true, working: true, blocked: true, done: true, error: true };

function asStatus(word: unknown): CoreStatus {
  return typeof word === 'string' && STATUS_WORDS[word] ? (word as CoreStatus) : 'unknown';
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/**
 * S17: everything below one terminal, from one snapshot of the core's own parent edges, deepest
 * first.
 *
 * The core has no subtree query and its `close` cascades without saying when the cascade finished
 * (the plan's U1, resolved by recon), so piher owns the enumeration: breadth-first over `parent`,
 * reversed so a caller killing in order never kills a parent before the child that would be
 * orphaned under it. Finished terminals are skipped — nothing is running there to reap.
 */
export function subtreeOf(terminals: readonly TerminalInfo[], paneId: string): TerminalInfo[] {
  const children = new Map<string, TerminalInfo[]>();
  for (const t of terminals) {
    if (!t.parent || t.id === '') continue;
    const siblings = children.get(t.parent) ?? [];
    siblings.push(t);
    children.set(t.parent, siblings);
  }
  const levels: TerminalInfo[][] = [];
  const seen = new Set<string>([paneId]);
  let level = [paneId];
  while (level.length > 0) {
    const next: string[] = [];
    const here: TerminalInfo[] = [];
    for (const id of level) {
      for (const child of children.get(id) ?? []) {
        // A cycle the core should never report still cannot make this walk run forever.
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        next.push(child.id);
        if (child.state === 'live') here.push(child);
      }
    }
    if (here.length > 0) levels.push(here);
    level = next;
  }
  // Reversed by LEVEL, not by element: the deepest level first and each level's own order kept, so
  // a caller's log reads like the tree it walked.
  return levels.reverse().flat();
}

export function decodeTerminal(raw: unknown): TerminalInfo {
  const t = (raw ?? {}) as Record<string, unknown>;
  const status = (t.status ?? null) as Record<string, unknown> | null;
  const fg = (t.foreground ?? null) as Record<string, unknown> | null;
  const labels: Record<string, string> = {};
  for (const [k, v] of Object.entries((t.labels ?? {}) as Record<string, unknown>)) {
    if (typeof v === 'string') labels[k] = v;
  }
  return {
    id: String(t.address ?? ''),
    name: str(t.name),
    state: t.state === 'finished' ? 'finished' : 'live',
    status: asStatus(status?.state),
    statusKind: str(status?.kind),
    statusMsg: str(status?.msg),
    statusApp: str(status?.app),
    labels,
    parent: str(t.parent),
    cwd: String(t.cwd ?? ''),
    foreground: fg && typeof fg === 'object'
      ? {
        pid: Number(fg.pid) || 0,
        name: String(fg.name ?? ''),
        argv: Array.isArray(fg.argv) ? fg.argv.map(String) : [],
        cwd: String(fg.cwd ?? ''),
      }
      : null,
    exitCode: typeof t.exit_code === 'number' ? t.exit_code : null,
    reason: str(t.reason),
    turn: typeof t.turn === 'number' ? t.turn : 0,
    title: String(t.title ?? ''),
  };
}

/** A `SendResult` frame; anything the core did not say stays explicit (null / 0), never a guess. */
export function decodeSendResult(raw: unknown): SendResult {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    started: typeof r.started === 'boolean' ? r.started : null,
    status: str(r.status),
    turn: typeof r.turn === 'number' ? r.turn : 0,
  };
}

/** Decode one `WaitResult` and its child results; anything missing stays explicit, never a guess. */
export function decodeWaitOutcome(raw: unknown): WaitOutcome {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    terminal: str(r.terminal),
    ended: r.ended === true,
    reason: str(r.reason) ?? 'unknown',
    status: str(r.status),
    exitCode: typeof r.exit_code === 'number' ? r.exit_code : null,
    turn: typeof r.turn === 'number' ? r.turn : 0,
    from: str(r.from),
    children: Array.isArray(r.children) ? r.children.map(decodeWaitOutcome) : [],
  };
}

/* ── Noop ────────────────────────────────────────────────────────────── */

/** Stand-in outside an hc terminal: queries answer empty, creation throws, labels are a no-op. */
export class NoopCoreClient implements CoreClientLike {
  readonly available = false;
  async setLabels(): Promise<void> {}
  async placementLabels(): Promise<Record<string, string>> { return {}; }
  async getTerminal(): Promise<null> { return null; }
  async listTerminals(): Promise<TerminalInfo[]> { return []; }
  async descendants(): Promise<TerminalInfo[]> { return []; }
  async run(): Promise<TerminalInfo> { throw new Error(`subagents and terminals: ${CORE_REQUIRED}`); }
  async send(): Promise<SendResult> { return { started: null, status: null, turn: 0 }; }
  async keys(): Promise<void> {}
  async interrupt(): Promise<InterruptOutcome> { return 'unknown'; }
  async read(): Promise<ReadBuffer> { return { text: '', complete: false }; }
  watchChildren(): WorkerWatch { return NOOP_WATCH; }
  watchDocuments(): DocWatch { return NOOP_DOC_WATCH; }
  async waitTerminal(): Promise<WaitOutcome> {
    return { terminal: null, ended: false, reason: 'unavailable', status: null, exitCode: null, turn: 0, from: null, children: [], unavailable: true, error: CORE_REQUIRED };
  }
  async kill(): Promise<void> {}
  async remove(): Promise<void> {}
  async machineExec(): Promise<ExecResult> { throw new Error(`exec on a machine: ${CORE_REQUIRED}`); }
  async fileRead(): Promise<FileReadResult> { throw new Error(`file on a machine: ${CORE_REQUIRED}`); }
  async fileWrite(): Promise<FileResult> { throw new Error(`file on a machine: ${CORE_REQUIRED}`); }
  async fileEdit(): Promise<FileResult> { throw new Error(`file on a machine: ${CORE_REQUIRED}`); }
  async putFile(): Promise<PutResult> { throw new Error(`put on a machine: ${CORE_REQUIRED}`); }
  async docGet(): Promise<null> { return null; }
  async docSet(): Promise<number> { throw new Error(`subagents and terminals: ${CORE_REQUIRED}`); }
  async serverVersion(): Promise<null> { return null; }
}

const NOOP_WATCH: WorkerWatch = {
  connected: false,
  ready: async () => false,
  get: () => undefined,
  list: () => [],
  version: () => 0,
  changed: (_id, _since, timeoutMs) => {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    setTimeout(() => resolve(false), timeoutMs).unref?.();
    return promise;
  },
  close: () => {},
};

const NOOP_DOC_WATCH: DocWatch = { connected: false, close: () => {} };

/** core heartbeats an idle subscription every 15 s; three missed beats means the line is dead. */
const WATCH_IDLE_MS = 45_000;
const WATCH_BACKOFF_MS = [500, 1_000, 2_000, 5_000, 10_000] as const;

/** Patch one snapshot record with an event (schema/README.md "Events"); null drops it. */
export function applyTerminalEvent(rec: TerminalInfo | undefined, type: string, data: unknown): TerminalInfo | null | undefined {
  const d = (data ?? {}) as Record<string, unknown>;
  if (type === 'created' || type === 'restarted') return decodeTerminal(data);
  if (type === 'removed') return null;
  if (!rec) return undefined;
  switch (type) {
    case 'status': {
      const s = (d.status ?? null) as Record<string, unknown> | null;
      return { ...rec, status: asStatus(s?.state), statusKind: str(s?.kind), statusMsg: str(s?.msg), statusApp: str(s?.app) };
    }
    case 'turn':
      return { ...rec, turn: typeof d.turn === 'number' ? d.turn : rec.turn };
    case 'finished':
      return { ...rec, state: 'finished', exitCode: typeof d.exit_code === 'number' ? d.exit_code : null, reason: str(d.reason), foreground: null };
    case 'lost':
      return { ...rec, exitCode: typeof d.exit_code === 'number' ? d.exit_code : null, reason: str(d.reason), foreground: null };
    case 'title':
      return { ...rec, title: String(d.title ?? '') };
    case 'labels': {
      if (d.record) return decodeTerminal(d.record);
      return { ...rec, labels: decodeTerminal({ labels: d.labels }).labels };
    }
    case 'foreground':
      return { ...rec, foreground: data ? decodeTerminal({ foreground: data }).foreground : null };
    default:
      return rec;
  }
}

export class CoreWatch implements WorkerWatch {
  connected = false;
  private readonly socketPath: string;
  private readonly parent: string;
  private sock: net.Socket | null = null;
  private started = false;
  private closed = false;
  private attempt = 0;
  private seq = 0;
  private terminals = new Map<string, TerminalInfo>();
  private tick = 0;
  private epochAt = 0;
  private touchedAt = new Map<string, number>();
  private waiters = new Set<{ id: string; since: number; resolve: (v: boolean) => void; timer: NodeJS.Timeout }>();
  private idleTimer: NodeJS.Timeout | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  private readonly firstReady = Promise.withResolvers<boolean>();
  private readySettled = false;

  constructor(env: CoreEnv) {
    this.socketPath = env.socketPath;
    this.parent = env.terminalId;
  }

  ready(): Promise<boolean> {
    this.start();
    return this.firstReady.promise;
  }

  get(id: string): TerminalInfo | undefined {
    this.start();
    return this.terminals.get(id);
  }

  list(): TerminalInfo[] {
    this.start();
    return [...this.terminals.values()];
  }

  version(id: string): number {
    this.start();
    return Math.max(this.touchedAt.get(id) ?? 0, this.epochAt);
  }

  changed(id: string, since: number, timeoutMs: number): Promise<boolean> {
    if (this.version(id) > since) return Promise.resolve(true);
    if (this.closed) return Promise.resolve(false);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const waiter = {
      id,
      since,
      resolve,
      timer: setTimeout(() => {
        this.waiters.delete(waiter);
        resolve(false);
      }, Math.max(0, timeoutMs)),
    };
    waiter.timer.unref?.();
    this.waiters.add(waiter);
    return promise;
  }

  close(): void {
    this.closed = true;
    this.connected = false;
    clearTimeout(this.idleTimer);
    clearTimeout(this.retryTimer);
    this.sock?.destroy();
    this.sock = null;
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      w.resolve(false);
    }
    this.waiters.clear();
    this.settleReady(false);
  }

  private start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.connect();
  }

  private settleReady(ok: boolean): void {
    if (this.readySettled) return;
    this.readySettled = true;
    this.firstReady.resolve(ok);
  }

  private wake(): void {
    for (const w of this.waiters) {
      if (this.version(w.id) <= w.since) continue;
      this.waiters.delete(w);
      clearTimeout(w.timer);
      w.resolve(true);
    }
  }

  private touch(id: string): void {
    this.touchedAt.set(id, ++this.tick);
    this.wake();
  }

  private touchAll(): void {
    this.epochAt = ++this.tick;
    this.wake();
  }

  private snapshot(raw: unknown, seq: unknown): void {
    this.terminals = new Map((Array.isArray(raw) ? raw : []).map((t) => {
      const rec = decodeTerminal(t);
      return [rec.id, rec] as const;
    }));
    this.seq = typeof seq === 'number' ? seq : 0;
    this.touchAll();
  }

  private armIdle(sock: net.Socket): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => sock.destroy(new Error('hc events: heartbeat lost')), WATCH_IDLE_MS);
    this.idleTimer.unref?.();
  }

  private connect(): void {
    if (this.closed) return;
    const sock = net.createConnection(this.socketPath);
    this.sock = sock;
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('connect', () => {
      this.armIdle(sock);
      sock.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events.subscribe', params: { children_of: this.parent } }) + '\n');
    });
    sock.on('data', (chunk) => {
      this.armIdle(sock);
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) this.handle(sock, line);
      }
    });
    const drop = (): void => {
      if (this.sock !== sock) return;
      this.sock = null;
      clearTimeout(this.idleTimer);
      const wasConnected = this.connected;
      this.connected = false;
      this.settleReady(false);
      if (wasConnected) this.touchAll();
      if (this.closed) return;
      const delay = WATCH_BACKOFF_MS[Math.min(this.attempt, WATCH_BACKOFF_MS.length - 1)];
      this.attempt += 1;
      this.retryTimer = setTimeout(() => this.connect(), delay);
      this.retryTimer.unref?.();
    };
    sock.on('error', drop);
    sock.on('close', drop);
  }

  private handle(sock: net.Socket, line: string): void {
    let msg: { id?: unknown; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: unknown };
    try {
      msg = JSON.parse(line);
    } catch {
      sock.destroy();
      return;
    }
    if (msg.id === 1) {
      if (msg.error || !msg.result) {
        sock.destroy();
        return;
      }
      this.connected = true;
      this.attempt = 0;
      this.snapshot(msg.result.terminals, msg.result.seq);
      this.settleReady(true);
      return;
    }
    const p = msg.params ?? {};
    if (msg.method === 'missed') {
      this.snapshot(p.terminals, p.seq);
      return;
    }
    if (msg.method !== 'event') return;
    if (typeof p.seq === 'number') {
      if (p.seq <= this.seq) return; // already covered by the snapshot
      this.seq = p.seq;
    }
    const id = typeof p.terminal === 'string' ? p.terminal : null;
    if (!id || typeof p.type !== 'string') return;
    const next = applyTerminalEvent(this.terminals.get(id), p.type, p.data);
    if (next === undefined) return;
    if (next === null) this.terminals.delete(id);
    else this.terminals.set(id, next);
    this.touch(id);
  }
}

/* ── Implementation ──────────────────────────────────────────────────── */

/**
 * The `doc` half of `events.subscribe` (spec S23, S24): the documents named here, and no others.
 * It owns a connection of its own — the subscription carries only notifications — and it may not be
 * scoped by `children_of`, `labels` or `terminal` either, since a document concerns no terminal and
 * such a filter receives no `doc` event at all (measured). It re-reads after every (re)subscription,
 * because a command written during a disconnect is still in the core and would otherwise be lost.
 *
 * `docs` arrived in hc 0.1.22 (herdr-core#273). An older core ignores the field and delivers every
 * document — what this watch asked for before — so nothing here has to know the core's version, and
 * the caller's name check stays the thing that keeps a foreign document out.
 */
export class CoreDocWatch implements DocWatch {
  connected = false;
  private readonly socketPath: string;
  private readonly docs: string[];
  private readonly onDoc: (name: string | null) => void;
  private sock: net.Socket | null = null;
  private closed = false;
  private attempt = 0;
  private idleTimer: NodeJS.Timeout | undefined;
  private retryTimer: NodeJS.Timeout | undefined;

  constructor(env: CoreEnv, docs: readonly string[], onDoc: (name: string | null) => void) {
    this.socketPath = env.socketPath;
    // A copy: a caller's array must not change under a live subscription.
    this.docs = [...docs];
    this.onDoc = onDoc;
    this.connect();
  }

  /** The subscribe params. Naming nothing is the old request: every document the core can deliver. */
  private params(): Record<string, unknown> {
    return this.docs.length ? { docs: this.docs } : {};
  }

  close(): void {
    this.closed = true;
    this.connected = false;
    clearTimeout(this.idleTimer);
    clearTimeout(this.retryTimer);
    this.sock?.destroy();
    this.sock = null;
  }

  private armIdle(sock: net.Socket): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => sock.destroy(new Error('hc events: heartbeat lost')), WATCH_IDLE_MS);
    this.idleTimer.unref?.();
  }

  private connect(): void {
    if (this.closed) return;
    const sock = net.createConnection(this.socketPath);
    this.sock = sock;
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('connect', () => {
      this.armIdle(sock);
      sock.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events.subscribe', params: this.params() }) + '\n');
    });
    sock.on('data', (chunk) => {
      this.armIdle(sock);
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) this.handle(sock, line);
      }
    });
    const drop = (): void => {
      if (this.sock !== sock) return;
      this.sock = null;
      this.connected = false;
      clearTimeout(this.idleTimer);
      if (this.closed) return;
      const delay = WATCH_BACKOFF_MS[Math.min(this.attempt, WATCH_BACKOFF_MS.length - 1)];
      this.attempt += 1;
      this.retryTimer = setTimeout(() => this.connect(), delay);
      this.retryTimer.unref?.();
    };
    sock.on('error', drop);
    sock.on('close', drop);
  }

  private handle(sock: net.Socket, line: string): void {
    let msg: { id?: unknown; method?: string; params?: Record<string, unknown>; error?: unknown };
    try {
      msg = JSON.parse(line);
    } catch {
      sock.destroy();
      return;
    }
    if (msg.id === 1) {
      if (msg.error) {
        sock.destroy();
        return;
      }
      this.connected = true;
      this.attempt = 0;
      // What happened while we were away is still in the core: read it now.
      this.onDoc(null);
      return;
    }
    // `missed` means this subscriber fell behind and lost notifications; its snapshot is about
    // terminals, so for documents the honest answer is the same re-read a reconnect does.
    if (msg.method === 'missed') {
      this.onDoc(null);
      return;
    }
    if (msg.method !== 'event') return;
    const p = msg.params ?? {};
    if (p.type !== 'doc') return;
    const data = (p.data ?? null) as Record<string, unknown> | null;
    const name = data !== null && typeof data.name === 'string' ? data.name : null;
    if (name !== null) this.onDoc(name);
  }
}

/** Slack over a server-side wait before the client gives up on the socket. */
const WAIT_SLACK_MS = 10_000;

export class CoreClient implements CoreClientLike {
  readonly available = true;
  private readonly env: CoreEnv;
  private placement: Promise<Record<string, string>> | null = null;
  private nextId = 1;
  private watch: CoreWatch | null = null;

  constructor(env: CoreEnv) {
    this.env = env;
  }

  get selfId(): string {
    return this.env.terminalId;
  }

  /** One connection per request: write one line, read the first reply line, close. */
  request(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<unknown> {
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const sock = net.createConnection(this.env.socketPath);
    sock.setEncoding('utf8');
    let buf = '';
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      settle();
    };
    const timer = setTimeout(() => finish(() => reject(new Error(`hc ${method}: timeout`))), timeoutMs);
    sock.on('connect', () => {
      sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', (err) => {
        if (err) finish(() => reject(err));
      });
    });
    sock.on('data', (chunk) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg: { id?: unknown; result?: unknown; error?: { message?: string; data?: { kind?: string; hint?: string } } };
        try {
          msg = JSON.parse(line);
        } catch {
          finish(() => reject(new Error(`hc ${method}: bad frame`)));
          return;
        }
        if (msg.id !== id) continue;
        const error = msg.error;
        if (error) {
          finish(() => reject(new CoreError(method, error.data?.kind ?? 'error', error.message ?? '', error.data?.hint ?? null)));
        } else {
          finish(() => resolve(msg.result));
        }
        return;
      }
    });
    sock.on('error', (err) => finish(() => reject(err)));
    sock.on('close', () => finish(() => reject(new Error(`hc ${method}: connection closed`))));
    return promise;
  }

  async setLabels(labels: Record<string, string | null>, terminal?: string): Promise<boolean> {
    const wire: Record<string, string> = {};
    for (const [k, v] of Object.entries(labels)) wire[k] = v ?? '';
    if (Object.keys(wire).length === 0) return true;
    try {
      await this.request('terminal.label', { terminal: terminal ?? this.env.terminalId, labels: wire });
      return true;
    } catch (err) {
      // A gone terminal has no labels left to adopt; any other failure must be reported to
      // the caller that needs the labels gone (a killed/removed terminal).
      return isCoreErrorKind(err, 'not_found');
    }
  }

  placementLabels(): Promise<Record<string, string>> {
    this.placement ??= this.getTerminal(this.env.terminalId)
      .then((self) => {
        const out: Record<string, string> = {};
        for (const key of ['herdr.space', 'herdr.tab']) {
          const v = self?.labels[key];
          if (v) out[key] = v;
        }
        return out;
      })
      .catch(() => {
        this.placement = null;
        return {};
      });
    return this.placement;
  }

  async getTerminal(id: string): Promise<TerminalInfo | null> {
    try {
      return decodeTerminal(await this.request('terminal.get', { terminal: id, caller: this.env.terminalId }));
    } catch (err) {
      if (isCoreErrorKind(err, 'not_found')) return null;
      throw err;
    }
  }

  async listTerminals(opts: { labels?: Record<string, string>; all?: boolean } = {}): Promise<TerminalInfo[]> {
    const result = (await this.request('terminal.list', {
      ...(opts.all ? { all: true } : {}),
      ...(opts.labels ? { labels: opts.labels } : {}),
    })) as { terminals?: unknown[] } | null;
    return (result?.terminals ?? []).map(decodeTerminal);
  }

  /** S17: the subtree below one terminal, from one listing's parent edges (see `subtreeOf`). */
  async descendants(paneId: string): Promise<TerminalInfo[]> {
    return subtreeOf(await this.listTerminals(), paneId);
  }

  async run(opts: RunOptions): Promise<TerminalInfo> {
    const params: Record<string, unknown> = {
      caller: this.env.terminalId,
      ...(opts.argv ? { argv: [...opts.argv] } : {}),
      ...(opts.line ? { line: opts.line } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.labels ? { labels: opts.labels } : {}),
      ...(opts.name ? { name: opts.name } : {}),
      ...(opts.on ? { on: opts.on } : {}),
      ...(opts.noNotify ? { no_notify: true } : {}),
      ...(opts.keep ? { keep: true } : {}),
      ...(opts.rm ? { rm: true } : {}),
    };
    if (opts.parent === null) params.no_parent = true;
    else if (opts.parent !== undefined) params.parent = opts.parent;
    else if (!opts.on) params.parent = this.env.terminalId;
    return decodeTerminal(await this.request('terminal.run', params));
  }

  async send(id: string, text: string, opts: { force?: boolean; if?: 'idle' | 'working' } = {}): Promise<SendResult> {
    return decodeSendResult(await this.request('terminal.send', {
      terminal: id,
      text,
      caller: this.env.terminalId,
      ...(opts.force ? { force: true } : {}),
      ...(opts.if ? { if: opts.if } : {}),
    }, 30_000));
  }

  async keys(id: string, keys: readonly string[]): Promise<void> {
    await this.request('terminal.keys', { terminal: id, keys: [...keys], caller: this.env.terminalId }, 30_000);
  }

  async interrupt(id: string): Promise<InterruptOutcome> {
    const result = (await this.request('terminal.interrupt', { terminal: id }, 30_000)) as { outcome?: string } | null;
    const o = result?.outcome;
    return o === 'stopped' || o === 'exited' || o === 'still_working' ? o : 'unknown';
  }

  async read(id: string, opts: { lines?: number } = {}): Promise<ReadBuffer> {
    const result = (await this.request('terminal.read', {
      terminal: id,
      caller: this.env.terminalId,
      lines: Math.max(0, Math.floor(opts.lines ?? 0)),
    })) as { text?: unknown; complete?: unknown; how?: unknown; why?: unknown } | null;
    return {
      text: typeof result?.text === 'string' ? result.text : '',
      complete: result?.complete !== false,
      how: str(result?.how),
      why: str(result?.why),
    };
  }

  watchChildren(): WorkerWatch {
    this.watch ??= new CoreWatch(this.env);
    return this.watch;
  }

  watchDocuments(docs: readonly string[], onDoc: (name: string | null) => void): DocWatch {
    return new CoreDocWatch(this.env, docs, onDoc);
  }

  async waitTerminal(req: WaitRequest): Promise<WaitOutcome> {
    try {
      const result = await this.request('terminal.wait', {
        ...(req.terminal !== undefined ? { terminal: req.terminal } : {}),
        ...(req.children !== undefined ? { children: req.children } : {}),
        ...(req.output !== undefined ? { output: req.output } : {}),
        caller: this.env.terminalId,
        timeout: Math.max(1, req.timeoutMs) / 1000,
      }, req.timeoutMs + WAIT_SLACK_MS);
      return decodeWaitOutcome(result);
    } catch (err) {
      if (err instanceof CoreError) {
        return {
          terminal: req.terminal ?? null,
          ended: false,
          reason: 'unavailable',
          status: null,
          exitCode: null,
          turn: 0,
          from: null,
          children: [],
          unavailable: true,
          error: err.message,
        };
      }
      throw err;
    }
  }

  async kill(id: string): Promise<void> {
    try {
      await this.request('terminal.kill', { terminal: id, caller: this.env.terminalId }, 30_000);
    } catch (err) {
      if (isCoreErrorKind(err, 'not_found') || isCoreErrorKind(err, 'finished')) return;
      throw err;
    }
  }

  async remove(id: string): Promise<void> {
    try {
      await this.request('terminal.rm', { terminal: id, caller: this.env.terminalId });
    } catch (err) {
      if (isCoreErrorKind(err, 'not_found')) return;
      throw err;
    }
  }

  async machineExec(opts: MachineExecOptions): Promise<ExecResult> {
    const timeoutMs = Math.max(15_000, (opts.timeout ?? 60) * 1000 + WAIT_SLACK_MS);
    const result = (await this.request('machine.exec', {
      on: opts.on,
      argv: [...opts.argv],
      ...(opts.cwd !== undefined && opts.cwd !== '' ? { cwd: opts.cwd } : {}),
      ...(opts.env !== undefined && Object.keys(opts.env).length > 0 ? { env: opts.env } : {}),
      ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
    }, timeoutMs)) as Record<string, unknown> | null;
    return {
      stdout: Buffer.from(typeof result?.stdout === 'string' ? result.stdout : '', 'base64').toString('utf8'),
      stderr: Buffer.from(typeof result?.stderr === 'string' ? result.stderr : '', 'base64').toString('utf8'),
      code: typeof result?.code === 'number' ? result.code : null,
      signal: typeof result?.signal === 'number' ? result.signal : null,
      truncated: result?.truncated === true,
      timedOut: result?.timed_out === true,
      ms: typeof result?.ms === 'number' ? result.ms : 0,
    };
  }

  async fileRead(opts: FileReadOptions): Promise<FileReadResult> {
    const result = (await this.request('file.read', {
      on: opts.on,
      path: opts.path,
      ...(opts.cwd !== undefined && opts.cwd !== '' ? { cwd: opts.cwd } : {}),
      ...(opts.offset !== undefined ? { offset: opts.offset } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    })) as Record<string, unknown> | null;
    return {
      text: typeof result?.text === 'string' ? result.text : '',
      first: typeof result?.first === 'number' ? result.first : 0,
      last: typeof result?.last === 'number' ? result.last : 0,
      lines: typeof result?.lines === 'number' ? result.lines : 0,
    };
  }

  async fileWrite(opts: FileWriteOptions): Promise<FileResult> {
    const result = (await this.request('file.write', {
      on: opts.on,
      path: opts.path,
      ...(opts.cwd !== undefined && opts.cwd !== '' ? { cwd: opts.cwd } : {}),
      data: Buffer.from(opts.data, 'utf8').toString('base64'),
    })) as Record<string, unknown> | null;
    return {
      path: typeof result?.path === 'string' ? result.path : '',
      bytes: typeof result?.bytes === 'number' ? result.bytes : 0,
    };
  }

  async fileEdit(opts: FileEditOptions): Promise<FileResult> {
    const result = (await this.request('file.edit', {
      on: opts.on,
      path: opts.path,
      ...(opts.cwd !== undefined && opts.cwd !== '' ? { cwd: opts.cwd } : {}),
      edits: opts.edits.map((edit) => ({ old: edit.old, new: edit.new })),
    })) as Record<string, unknown> | null;
    return {
      path: typeof result?.path === 'string' ? result.path : '',
      bytes: typeof result?.bytes === 'number' ? result.bytes : 0,
    };
  }

  async putFile(terminal: string, name: string, data: Buffer): Promise<PutResult> {
    const result = (await this.request('terminal.put', {
      terminal,
      name,
      data: Buffer.from(data).toString('base64'),
    }, 30_000)) as Record<string, unknown> | null;
    return {
      path: typeof result?.path === 'string' ? result.path : '',
      bytes: typeof result?.bytes === 'number' ? result.bytes : 0,
    };
  }

  async docGet(name: string): Promise<{ value: unknown; version: number } | null> {
    const result = (await this.request('doc.get', { name })) as { value?: unknown; version?: unknown } | null;
    // A frame without a version is not "version 0": every later write would compare against a
    // number the core never reported and conflict forever. Refuse it instead.
    if (typeof result?.version !== 'number') throw new CoreError('doc.get', 'internal', `no version for ${name}`, null);
    return { value: result.value ?? null, version: result.version };
  }

  async docSet(name: string, value: unknown, version: number): Promise<number> {
    const result = (await this.request('doc.set', { name, value, version })) as { version?: unknown } | null;
    if (typeof result?.version !== 'number') throw new Error(`hc doc.set: bad version frame for ${name}`);
    return result.version;
  }

  async serverVersion(): Promise<string | null> {
    try {
      const result = (await this.request('server.status', {})) as { version?: unknown } | null;
      return typeof result?.version === 'string' ? result.version : null;
    } catch {
      return null;
    }
  }
}

export function createCoreClient(
  env: NodeJS.ProcessEnv = process.env,
): { client: CoreClientLike; env: CoreEnv | null } {
  const detected = detectCoreEnv(env);
  if (!detected) return { client: new NoopCoreClient(), env: null };
  return { client: new CoreClient(detected), env: detected };
}
