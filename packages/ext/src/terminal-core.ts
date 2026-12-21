/**
 * Terminals (pure logic): handles, argv planning, bounded log slices, adoption metadata and the
 * notices a background terminal produces. No I/O lives here, so the policy stays testable without a
 * core socket.
 */
import { stripAnsi } from './ansi-text.ts';

/** Transcript card for the one exit notice a terminal gets (exit, check-in). */
export const TERMINAL_NOTICE_CUSTOM_TYPE = 'piher.terminal-exit';
/** Marker label every piher-owned terminal pane carries, so reload can recognize it. */
export const TERMINAL_LABEL_KEY = 'piher.terminal';
/** A subagent worker's task label: owned by the subagent surface, never listed by `terminal`. */
export const TERMINAL_WORKER_LABEL = 'piher.task';
/** How `list all` marks a terminal another session owns; read-only, never adopted or notified. */
export const FOREIGN_SESSION_PREFIX = '[otra sesión] ';
/** Metadata label beside the marker: what the plugin's memory would have held across a reload. */
export const TERMINAL_META_LABEL = 'piher.terminal.meta';
/** Command characters kept in the label; enough to name the terminal in a notice, never the script. */
export const META_COMMAND_MAX = 120;

/** A check-in is a glance, not a failure: the terminal keeps running when it fires. */
export const DEFAULT_TIMEOUT_S = 300;
/** Seconds one `wait` may block before reporting a check-in and leaving the terminal running. */
export const DEFAULT_WAIT_S = 180;
export const MIN_TIMEOUT_S = 5;
export const MAX_TIMEOUT_S = 3600;
/** Lines handed to the model in a notice; the rest stays in the log. */
export const NOTICE_TAIL_LINES = 20;
/** Lines one `read` action may return, and the cap per line (progress bars print one endless line). */
export const MAX_LOG_LINES = 400;
export const MAX_LINE_CHARS = 2000;
/** Bytes read from either end of a log: a multi-GB build log must never be read whole. */
export const LOG_READ_BYTES = 1024 * 1024;
export type TerminalStatus = 'running' | 'finished' | 'stopped' | 'failed';

export interface TerminalRecord {
  /** Core terminal address (`t7`, or `machine/t7` on another machine); the pane id. */
  id: string;
  /** Display handle `<name-slug>@<id>`, returned at run and accepted by every action. */
  handle: string;
  name: string;
  command: string;
  cwd: string;
  /** Target machine (`rohan`), or null when the terminal runs locally. */
  machine: string | null;
  logPath: string;
  startedAt: number;
  status: TerminalStatus;
  exitCode: number | null;
  endedAt: number | null;
  /** One check-in per terminal: a second one for the same silence adds nothing. */
  checkInSent: boolean;
  /** The notice reached pi; the terminal stays listed until killed/removed. */
  delivered: boolean;
  blocking: boolean;
  /** False: fire-and-forget — no ledger fact and no notice or wake. */
  notify: boolean;
  timeoutS: number;
  error?: string;
}

/** Core-safe handle fragment: lowercase slug, never empty. */
export function terminalSlug(name: string): string {
  const slug = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'terminal';
}

/** The handle a caller uses for one terminal: `tests@t42`. */
export function terminalHandle(name: string, id: string): string {
  return `${terminalSlug(name)}@${id}`;
}

/** The machine of a remote address (`rohan/t7` → `rohan`), or null for a local terminal. */
export function machineFromAddress(address: string): string | null {
  const slash = address.indexOf('/');
  if (slash <= 0) return null;
  return address.slice(0, slash);
}

/** The refusal for an unknown machine target: core owns the list, `hc machine ls` shows it. */
export function unknownMachineMessage(machine: string): string {
  return `unknown machine "${machine}" (see \`hc machine ls\`)`;
}

/** A name when the caller omitted it: the command's first token or the program's basename. */
export function defaultTerminalName(input: { command?: string; argv?: readonly string[] }): string {
  const command = typeof input.command === 'string' ? input.command.trim() : '';
  if (command !== '') {
    const first = command.split(/\s+/)[0] ?? '';
    if (first !== '') return first;
  }
  const program = input.argv?.[0] ?? '';
  const base = program.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? '';
  return base || 'terminal';
}

/**
 * Core terminal name: 1-32 of `a-z 0-9 - _`, unique among live terminals. The slug leads, while the
 * sequence and per-mount tag at the tail keep a reload from colliding with a live sibling.
 */
export function terminalCoreName(name: string, sequence: number, tag = ''): string {
  const slug = terminalSlug(name);
  const suffix = `${sequence}${tag ? `x${tag}` : ''}`;
  const maxSlug = Math.max(1, 32 - suffix.length - 1);
  const cut = slug.slice(0, maxSlug).replace(/-+$/g, '') || 't';
  return `${cut}-${suffix}`.slice(0, 32);
}

/** POSIX single-quote: the only character that cannot appear literally inside single quotes. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The argv core launches. A shell line runs under `bash -o pipefail` in a brace group so the exit
 * code is the pipeline's and `;` lists / trailing comments cannot escape the tee. An argv program is
 * passed verbatim as positional arguments (`"$@"`), never through shell parsing, and still tees.
 */
export function planTerminalArgv(
  input: { command?: string; argv?: readonly string[] },
  logPath: string,
  opts: { homeRelative?: boolean } = {},
): readonly string[] {
  if (input.argv !== undefined) {
    const script = opts.homeRelative
      ? 'log=$1; shift; case "$log" in /*) ;; *) log="$HOME/$log" ;; esac; '
        + 'mkdir -p "${log%/*}" && "$@" 2>&1 | tee -a "$log"'
      : 'log=$1; shift; "$@" 2>&1 | tee -a "$log"';
    return [
      'bash', '-o', 'pipefail', '-c',
      script,
      'piher-terminal', logPath, ...input.argv,
    ];
  }
  const body = (input.command ?? '').replace(/\s+$/, '');
  const pipeline = `{\n${body}\n} 2>&1 | tee -a ${shellQuote(logPath)}`;
  if (!opts.homeRelative) return ['bash', '-o', 'pipefail', '-c', pipeline];
  const script = `log=${shellQuote(logPath)}; case "$log" in /*) ;; *) log="$HOME/$log" ;; esac; `
    + `mkdir -p "\${log%/*}" && {\n${body}\n} 2>&1 | tee -a "$log"`;
  return ['bash', '-o', 'pipefail', '-c', script];
}

/** A check-in seconds value: clamped, never zero unless a test policy allows it. */
export function clampTimeoutS(
  value: unknown,
  fallback: number = DEFAULT_TIMEOUT_S,
  bounds: { min?: number; max?: number } = {},
): number {
  const min = bounds.min ?? MIN_TIMEOUT_S;
  const max = bounds.max ?? MAX_TIMEOUT_S;
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

/** Terminal text as a log line: no ANSI, no carriage-return progress artifacts. */
export function stripOutput(text: string): string {
  return stripAnsi(text).replace(/\r/g, '');
}

/** Last `max` lines, one bounded line each: enough to judge, never a whole log in the context. */
export function tailLines(text: string, max: number): string {
  const lines = stripOutput(text).split('\n').map((line) => clipLine(line));
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-Math.max(1, max)).join('\n');
}

function clipLine(line: string): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  return `…${line.slice(-MAX_LINE_CHARS)}`;
}

/**
 * What the notice shows: the log when it has content, the pane otherwise. A command that dies before
 * `tee` starts leaves no log, and its output is only on the pane.
 */
export function chooseTail(logText: string | null, paneText: string, max: number): string {
  if (logText !== null && logText.trim() !== '') return tailLines(logText, max);
  if (paneText.trim() === '') return '';
  return tailLines(paneText, max);
}

/** The facts of a terminal that outlive its plugin instance. Short keys keep the label compact. */
export interface TerminalMeta {
  name: string;
  log: string;
  started: number;
  timeout: number;
  command: string;
  blocking: boolean;
  /** False: fire-and-forget; absent means true (labels written before notify existed). */
  notify?: boolean;
  /** The session that started it; absent on a label written before ownership was recorded. */
  owner?: string;
}

export function encodeTerminalMeta(meta: TerminalMeta): string {
  const command = meta.command.length > META_COMMAND_MAX
    ? `${meta.command.slice(0, META_COMMAND_MAX - 1)}…`
    : meta.command;
  return JSON.stringify({
    n: meta.name,
    l: meta.log,
    s: meta.started,
    t: meta.timeout,
    c: command,
    b: meta.blocking,
    ...(meta.notify === false ? { f: false } : {}),
    ...(typeof meta.owner === 'string' && meta.owner !== '' ? { o: meta.owner } : {}),
  });
}

/** Tolerant on purpose: a label written by another build degrades, never throws. */
export function decodeTerminalMeta(raw: unknown): TerminalMeta | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const log = typeof rec.l === 'string' ? rec.l : '';
  const started = typeof rec.s === 'number' && Number.isFinite(rec.s) ? rec.s : 0;
  const timeout = typeof rec.t === 'number' && Number.isFinite(rec.t) ? rec.t : 0;
  const command = typeof rec.c === 'string' ? rec.c : '';
  const name = typeof rec.n === 'string' ? rec.n : '';
  const blocking = rec.b === false ? false : true;
  const notify = rec.f === false ? false : true;
  const owner = typeof rec.o === 'string' && rec.o !== '' ? rec.o : undefined;
  return {
    name,
    log,
    started,
    timeout,
    command,
    blocking,
    notify,
    ...(owner === undefined ? {} : { owner }),
  };
}

/** What adoption needs from a terminal: the plugin reads nothing else. */
export interface AdoptableTerminal {
  id: string;
  /** The terminal that started it: core's lineage, the only boundary that is not a guess. */
  parent?: string | null;
  cwd: string;
  labels: Readonly<Record<string, string>>;
  state: 'live' | 'finished';
  exitCode: number | null;
}

export interface AdoptPlan {
  terminal: TerminalRecord;
  /** The child already exited while no watcher was listening: report it now. */
  finished: boolean;
  /** Milliseconds left before the check-in, 0 when it is already due. */
  remainingMs: number;
}

/** Who this session is: its pane and its session id; either can be unknown in a bare mount. */
export interface TerminalOwner {
  parent?: string | null;
  sessionId?: string;
}

/** A subagent worker terminal belongs to the subagent surface, not to `terminal`. */
export function isWorkerTerminal(labels: Readonly<Record<string, string>>): boolean {
  const task = labels[TERMINAL_WORKER_LABEL];
  return typeof task === 'string' && task !== '';
}

/** Whether this session owns a terminal: the owner label when the pane carries one, else core's
 *  parent lineage (the only boundary that is not a guess on a label written before ownership). */
export function ownsTerminal(
  terminal: Pick<AdoptableTerminal, 'parent' | 'labels'>,
  opts: TerminalOwner = {},
): boolean {
  if (isWorkerTerminal(terminal.labels)) return false;
  const meta = decodeTerminalMeta(terminal.labels[TERMINAL_META_LABEL]);
  if (meta?.owner !== undefined) {
    return typeof opts.sessionId === 'string' && opts.sessionId !== '' && meta.owner === opts.sessionId;
  }
  if (opts.parent !== undefined) return (terminal.parent ?? null) === opts.parent;
  return true;
}

function recordFromTerminal(terminal: AdoptableTerminal, now: number): TerminalRecord {
  const meta = decodeTerminalMeta(terminal.labels[TERMINAL_META_LABEL]);
  const started = meta !== null && meta.started > 0 ? meta.started : now;
  const timeout = meta !== null && meta.timeout > 0 ? meta.timeout : DEFAULT_TIMEOUT_S;
  const elapsed = Math.max(0, now - started);
  const name = meta !== null && meta.name.trim() !== '' ? meta.name : 'terminal';
  return {
    id: terminal.id,
    handle: terminalHandle(name, terminal.id),
    name,
    command: meta !== null && meta.command !== '' ? meta.command : '(started before this reload — command unknown)',
    cwd: terminal.cwd,
    machine: machineFromAddress(terminal.id),
    logPath: meta?.log ?? '',
    startedAt: started,
    status: 'running',
    exitCode: terminal.state === 'finished' ? terminal.exitCode : null,
    endedAt: null,
    checkInSent: elapsed >= timeout * 1000,
    delivered: false,
    blocking: meta?.blocking ?? true,
    notify: meta?.notify !== false,
    timeoutS: timeout,
  };
}

/**
 * Terminals a fresh mount should pick up: panes still carrying piher's terminal marker that this
 * session owns, minus the ones already tracked. Old labels are never read (spec N1).
 */
export function planAdoption(
  terminals: readonly AdoptableTerminal[],
  known: ReadonlySet<string>,
  now: number,
  opts: TerminalOwner = {},
): AdoptPlan[] {
  const plans: AdoptPlan[] = [];
  const seen = new Set(known);
  for (const terminal of terminals) {
    const marker = terminal.labels[TERMINAL_LABEL_KEY];
    if (typeof marker !== 'string' || marker === '') continue;
    if (seen.has(terminal.id)) continue;
    if (!ownsTerminal(terminal, opts)) continue;
    seen.add(terminal.id);
    const terminalRecord = recordFromTerminal(terminal, now);
    const elapsed = Math.max(0, now - terminalRecord.startedAt);
    plans.push({
      terminal: terminalRecord,
      finished: terminal.state === 'finished',
      remainingMs: Math.max(0, terminalRecord.timeoutS * 1000 - elapsed),
    });
  }
  return plans;
}

/**
 * Other sessions' live terminals for `list all`: piher terminals carrying the marker that this
 * session does not own, never stored in the service's records so they are never adopted, notified
 * or acted on. Worker terminals stay subagent's listing surface.
 */
export function planForeignTerminals(
  terminals: readonly AdoptableTerminal[],
  ownIds: ReadonlySet<string>,
  opts: TerminalOwner = {},
  now: number = Date.now(),
): TerminalRecord[] {
  const out: TerminalRecord[] = [];
  for (const terminal of terminals) {
    if (terminal.state !== 'live') continue;
    if (ownIds.has(terminal.id)) continue;
    const marker = terminal.labels[TERMINAL_LABEL_KEY];
    if (typeof marker !== 'string' || marker === '') continue;
    if (isWorkerTerminal(terminal.labels)) continue;
    if (ownsTerminal(terminal, opts)) continue;
    out.push(recordFromTerminal(terminal, now));
  }
  return out;
}

export type LogSliceResult =
  | { ok: true; text: string; total: number; shown: number }
  | { ok: false; error: string };

/**
 * A bounded fragment of a log: `head` or `tail`, an optional regular-expression filter, and the
 * count of matching lines so the model knows how much it is not seeing.
 */
export function readLogSlice(
  text: string,
  opts: { mode?: 'head' | 'tail'; lines?: unknown; grep?: string } = {},
): LogSliceResult {
  const requested = typeof opts.lines === 'number' && Number.isFinite(opts.lines) ? Math.floor(opts.lines) : 100;
  const want = Math.min(MAX_LOG_LINES, Math.max(1, requested));
  let filter: RegExp | null = null;
  if (typeof opts.grep === 'string' && opts.grep.trim() !== '') {
    try {
      filter = new RegExp(opts.grep);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `invalid grep regular expression: ${message}` };
    }
  }
  const all = stripOutput(text).split('\n').map((line) => clipLine(line));
  if (all.length > 0 && all[all.length - 1] === '') all.pop();
  const matched = filter ? all.filter((line) => filter.test(line)) : all;
  const total = matched.length;
  if (total === 0) return { ok: true, text: '', total: 0, shown: 0 };
  const shownLines = opts.mode === 'head' ? matched.slice(0, want) : matched.slice(-want);
  return { ok: true, text: shownLines.join('\n'), total, shown: shownLines.length };
}

/**
 * Model-facing notice for a program that reported `blocked`: it waits for input, so the master can
 * answer with send/keys or leave it to a person. It always wakes, even under `blocking: false`.
 */
export function formatTerminalBlocked(
  record: TerminalRecord,
  status: { kind?: string | null; msg?: string | null } = {},
): string {
  const kind = typeof status.kind === 'string' ? status.kind.trim() : '';
  const msg = typeof status.msg === 'string' ? status.msg.trim() : '';
  const detail = [kind, msg].filter((part) => part !== '').join(': ');
  const lines = [
    `Terminal ${record.handle} is blocked${detail === '' ? '' : ` (${detail})`} and waits for input.`,
    `Command: ${record.command}`,
    `Answer with terminal {action: "send", force: true, terminal: "${record.handle}", text: "..."} or `
      + `terminal {action: "keys", terminal: "${record.handle}", keys: [...]}; `
      + `a person can attach with \`hc attach ${record.id}\`. The terminal keeps running.`,
  ];
  return lines.join('\n');
}

/** `1m 20s`, `8s`, `1h 04m`: the elapsed time as one readable token. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/** One-line outcome, shared by the notice, `status` and `list`. */
export function terminalOutcome(record: TerminalRecord): string {
  switch (record.status) {
    case 'running': return 'running';
    case 'stopped': return 'stopped';
    case 'failed': return `could not start: ${record.error ?? 'unknown error'}`;
    default:
      return record.exitCode === null ? 'finished without an exit code' : `exited with code ${record.exitCode}`;
  }
}

/** The log path as a caller sees it: remote logs name their machine. */
export function terminalLogLabel(record: TerminalRecord): string {
  return record.machine !== null ? `${record.machine}:${record.logPath}` : record.logPath;
}

/**
 * Model-facing notice for a terminal that ended. Everything needed to act without polling: what ran,
 * where, how it ended, the last lines, and how to read more from the log.
 */
export function formatTerminalNotice(record: TerminalRecord, tail: string): string {
  const elapsed = record.endedAt === null ? '' : ` after ${formatDuration(record.endedAt - record.startedAt)}`;
  const lines = [`Terminal ${record.handle} ${terminalOutcome(record)}${elapsed}.`, `Command: ${record.command}`];
  if (tail.trim() !== '') lines.push('Last output:', tail);
  else lines.push('No output.');
  lines.push(
    `Full output: ${terminalLogLabel(record)} — read a bounded slice with `
      + `terminal {action: "read", terminal: "${record.handle}", mode: "tail", lines: 200, grep: "..."}.`,
  );
  return lines.join('\n');
}

/**
 * Model-facing check-in for a terminal that outlived its timeout. It is a glance, never a verdict:
 * the terminal keeps running, and the notice says so first so a model cannot read it as a failure.
 */
export function formatTerminalCheckIn(record: TerminalRecord, now: number, tail: string, logBytes: number | null): string {
  const elapsed = formatDuration(now - record.startedAt);
  const size = logBytes === null ? '' : `, ${Math.max(1, Math.round(logBytes / 1024))} KB of log`;
  const lines = [
    `Terminal ${record.handle} was still running after ${elapsed}${size} (checked at ${clock(now)}). `
      + 'It was NOT stopped and needs no retry. If its exit notice has arrived since, this check-in is already history.',
    `Command: ${record.command}`,
  ];
  if (tail.trim() !== '') lines.push('Last output:', tail);
  else lines.push('No output yet.');
  lines.push(
    `Look once with terminal {action: "read", terminal: "${record.handle}"}, keep working, or end it with `
      + `terminal {action: "kill", terminal: "${record.handle}"}.`,
  );
  return lines.join('\n');
}

/** Characters typed as raw keys when `send` must not submit with Enter. */
export function keysForText(text: string): string[] {
  return Array.from(text, (ch) => {
    if (ch === '\n') return 'enter';
    if (ch === '\t') return 'tab';
    if (ch === ' ') return 'space';
    return ch;
  });
}

/** `16:55:14`: the moment a check-in observed the terminal, so a late delivery cannot read as now. */
export function clock(ms: number): string {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((part) => String(part).padStart(2, '0'))
    .join(':');
}

/** `status` for one terminal: the same facts as the notice, with the pane address and log path. */
export function formatTerminalStatus(record: TerminalRecord, now: number): string {
  const ended = record.endedAt ?? now;
  const lines = [
    `terminal: ${record.handle}`,
    `name: ${record.name}`,
    `command: ${record.command}`,
    `cwd: ${record.cwd}`,
    `machine: ${record.machine ?? 'local'}`,
    `state: ${terminalOutcome(record)} · ${formatDuration(ended - record.startedAt)}`,
    `pane: ${record.id} · log: ${terminalLogLabel(record)}`,
  ];
  return lines.join('\n');
}

/**
 * What `list` answers: this session's terminals, newest first, leaving stopped ones behind. A finished
 * terminal stays listed while its log and handle remain useful.
 */
export function listedTerminals(
  terminals: Iterable<TerminalRecord>,
  opts: { cwd?: string | null } = {},
): TerminalRecord[] {
  const root = opts.cwd ?? null;
  return [...terminals]
    .filter((terminal) => terminal.status !== 'stopped')
    .filter((terminal) => (root === null ? true : isInside(root, terminal.cwd)))
    .sort((left, right) => right.startedAt - left.startedAt);
}

/** A terminal belongs to a directory when it runs there or below it. */
export function isInside(root: string, dir: string): boolean {
  const base = root.endsWith('/') ? root : `${root}/`;
  return dir === root || dir.startsWith(base);
}

/** One line per terminal for `list`: handle, state, name, elapsed, log path. */
export function formatTerminalListLine(record: TerminalRecord, now: number, sessionCwd?: string | null): string {
  const ended = record.endedAt ?? now;
  const away = sessionCwd && !isInside(sessionCwd, record.cwd) ? ` · in ${record.cwd}` : '';
  return `${record.handle} · ${terminalOutcome(record)} · ${record.name} · ${formatDuration(ended - record.startedAt)} · ${terminalLogLabel(record)}${away}`;
}

/** One line for another session's live terminal under `list all`: marked and read-only. */
export function formatForeignTerminalListLine(
  record: TerminalRecord,
  now: number,
  sessionCwd?: string | null,
): string {
  return `${FOREIGN_SESSION_PREFIX}${formatTerminalListLine(record, now, sessionCwd)}`;
}

/** The `details` a renderer needs; never the whole notice text. */
export function terminalNoticeDetails(record: TerminalRecord, now: number, checkIn: boolean): Record<string, unknown> {
  return {
    handle: record.handle,
    paneId: record.id,
    name: record.name,
    status: record.status,
    exitCode: record.exitCode,
    durationMs: (record.endedAt ?? now) - record.startedAt,
    command: record.command,
    logPath: record.logPath,
    ...(record.machine !== null ? { machine: record.machine } : {}),
    checkIn,
  };
}
