/**
 * Terminal service: owns creating, observing, controlling and reclaiming terminal records, their
 * event watch, check-in timers, label writing and log reads. The tool plugins are thin surfaces over
 * it; no other module launches or drives these background terminals.
 */
import { mkdir, open, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  childEnvironment,
  isCoreErrorKind,
  type CoreClientLike,
  type CoreEnv,
  type CoreStatus,
  type ExecResult,
  type FileReadResult,
  type FileResult,
  type InterruptOutcome,
  type PutResult,
  type ReadBuffer,
  type SendResult,
  type TerminalInfo,
  type WaitOutcome,
  type WorkerWatch,
} from './core-client.ts';
import { optionValue } from './options.ts';
import { placementLabelsForCwd } from './space-placement-service.ts';
import type { AppSpaces, AppWorkspaces } from './space-placement.ts';
import { swallow } from './swallow.ts';
import {
  LOG_READ_BYTES,
  NOTICE_TAIL_LINES,
  TERMINAL_LABEL_KEY,
  TERMINAL_META_LABEL,
  chooseTail,
  defaultTerminalName,
  encodeTerminalMeta,
  keysForText,
  isWorkerTerminal,
  machineFromAddress,
  planAdoption,
  planForeignTerminals,
  planTerminalArgv,
  terminalCoreName,
  terminalHandle,
  terminalSlug,
  unknownMachineMessage,
  type TerminalRecord,
  type TerminalStatus,
} from './terminal-core.ts';

/** Terminals allowed at once in one session: a runaway loop is worse than a refused start. */
const MAX_TERMINALS = 12;
/** A watch park is interrupted by events and reconnects; this bound only re-reads the snapshot. */
const WATCH_PARK_MS = 24 * 60 * 60 * 1000;
/** Lines requested per remote log read while bounded by LOG_READ_BYTES. */
const REMOTE_LOG_CHUNK_LINES = 1000;

export interface TerminalRuntimeDeps {
  client: CoreClientLike;
  env: CoreEnv | null;
  appSpaces?: AppSpaces;
  appWorkspaces?: AppWorkspaces;
  /** Override the log directory (tests); production reads PIHER_TERMINALS_DIR or the temp dir. */
  logDir?: string;
  /** The session that owns the terminals this instance starts and adopts (absent: parent lineage). */
  getSessionId?: () => string;
  /** Checkout the session's ledger lives under; defaults to the process cwd. */
  getCwd?: () => string;
  /** A terminal identity cancelled by a kill/removal: never adopted, even if its labels survive. */
  isTerminalCancelled?: (id: string, startedAt: number) => boolean;
  onExit?: (record: TerminalRecord, tail: string) => void | Promise<void>;
  onCheckIn?: (record: TerminalRecord, tail: string, logBytes: number | null) => void | Promise<void>;
  onBlocked?: (
    record: TerminalRecord,
    status: {
      kind: string | null;
      msg: string | null;
      app: string | null;
      /** False on the first observation after mount/adoption; true after a state change. */
      afterTransition: boolean;
    },
  ) => void | Promise<void>;
}

export interface TerminalRunInput {
  command?: string;
  argv?: readonly string[];
  name?: string;
  cwd?: string;
  machine?: string | null;
  env?: Record<string, string>;
  labels?: Record<string, string>;
  timeoutS: number;
  blocking: boolean;
  keep?: boolean;
  rm?: boolean;
  notify?: boolean;
}

export interface TerminalExecInput {
  machine: string | null;
  argv: readonly string[];
  cwd?: string;
  env?: Record<string, string>;
  timeoutS?: number;
}

export type TerminalFileInput =
  | { op: 'read'; machine: string | null; path: string; cwd?: string; offset?: number; limit?: number }
  | { op: 'write'; machine: string | null; path: string; cwd?: string; data: string }
  | { op: 'edit'; machine: string | null; path: string; cwd?: string; edits: ReadonlyArray<{ old: string; new: string }> };

/** Last `mode` fragment of a log: only one end is read, so a multi-GB log never enters memory. */
async function readLogEnd(path: string, mode: 'head' | 'tail'): Promise<string | null> {
  if (path === '') return null;
  let handle;
  try {
    handle = await open(path, 'r');
  } catch {
    return null;
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return '';
    const length = Math.min(size, LOG_READ_BYTES);
    const position = mode === 'head' ? 0 : size - length;
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, position);
    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
}

async function logSize(path: string): Promise<number | null> {
  if (path === '') return null;
  try {
    const handle = await open(path, 'r');
    try {
      return (await handle.stat()).size;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export interface TerminalSendOptions {
  /** Default true: paste and submit. False types raw keys without Enter (never proven delivery). */
  enter?: boolean;
  /** Only type if the program's status is exactly this at the moment of typing. */
  if?: 'idle' | 'working';
  /** Type even when the program is blocked, so the text can answer its prompt. */
  force?: boolean;
}

export interface TerminalSendReport {
  result: SendResult;
  /** Delivery proven by the core's own result: started true, or a turn that began. */
  delivered: boolean;
  /** The turn reported before the send, when it could be read. */
  previousTurn: number | null;
}

export interface TerminalWaitOptions {
  until: 'exit' | 'idle' | 'output';
  output?: string;
  timeoutMs: number;
}

/** A subagent worker launch: the terminal service creates the pane with the raw argv, no tee and
 *  no terminal notice watch (the subagent surface owns that pane and its settlement). */
export interface WorkerLaunchInput {
  argv: readonly string[];
  cwd: string;
  env: Record<string, string>;
  labels: Record<string, string>;
}

/**
 * The terminal service's control port (S2/S17): every module that needs to launch, observe or
 * drive a terminal goes through this interface, so only `terminal-runtime.ts` calls the core's
 * terminal RPC methods. A test that has no service mounts the same port over a fake client.
 */
export interface TerminalControlPort {
  launch(input: WorkerLaunchInput): Promise<{ paneId: string; info: TerminalInfo }>;
  send(id: string, text: string, opts?: { force?: boolean; if?: 'idle' | 'working' }): Promise<SendResult>;
  keys(id: string, keys: readonly string[]): Promise<void>;
  interrupt(id: string): Promise<InterruptOutcome>;
  kill(id: string): Promise<void>;
  remove(id: string): Promise<void>;
  descendants(id: string): Promise<TerminalInfo[]>;
  listTerminals(opts?: { all?: boolean }): Promise<TerminalInfo[]>;
  getTerminal(id: string): Promise<TerminalInfo | null>;
  read(id: string, opts?: { lines?: number }): Promise<ReadBuffer>;
  watchChildren(): WorkerWatch;
  placementLabels(): Promise<Record<string, string>>;
  readonly selfId?: string;
  setLabels(labels: Record<string, string | null>): Promise<void>;
}

export interface TerminalService {
  /** The control port other modules use instead of touching the core client directly. */
  readonly control: TerminalControlPort;
  run(input: TerminalRunInput): Promise<TerminalRecord>;
  find(raw: unknown): TerminalRecord | null;
  records(): TerminalRecord[];
  refresh(record: TerminalRecord): Promise<void>;
  refreshAll(): Promise<void>;
  tail(record: TerminalRecord, maxLines?: number): Promise<string>;
  readLog(record: TerminalRecord, mode: 'head' | 'tail'): Promise<string | null>;
  logBytes(record: TerminalRecord): Promise<number | null>;
  send(record: TerminalRecord, text: string, opts?: TerminalSendOptions): Promise<TerminalSendReport>;
  keys(record: TerminalRecord, keys: readonly string[]): Promise<void>;
  screen(record: TerminalRecord, lines: number): Promise<ReadBuffer>;
  wait(record: TerminalRecord, opts: TerminalWaitOptions): Promise<WaitOutcome>;
  waitChildren(children: 'any' | 'all', timeoutMs: number): Promise<WaitOutcome>;
  interrupt(record: TerminalRecord): Promise<InterruptOutcome>;
  kill(record: TerminalRecord): Promise<void>;
  exec(input: TerminalExecInput): Promise<ExecResult>;
  file(input: TerminalFileInput): Promise<FileReadResult | FileResult>;
  put(record: TerminalRecord, localPath: string): Promise<PutResult>;
  /** Other sessions' live terminals, for `list all`: read-only, never stored in this service. */
  listForeign(): Promise<TerminalRecord[]>;
  adopt(): Promise<void>;
  remove(record: TerminalRecord): Promise<void>;
  dispose(): void;
}

/** The control port over a core client, for isolated mounts and tests without a service. */
export function terminalControlFromClient(client: CoreClientLike): TerminalControlPort {
  return {
    launch: async (input) => {
      const info = await client.run({
        argv: [...input.argv],
        cwd: input.cwd,
        env: input.env,
        labels: input.labels,
        noNotify: true,
      });
      return { paneId: info.id, info };
    },
    send: (id, text, opts) => client.send(id, text, opts),
    keys: (id, keys) => client.keys(id, keys),
    interrupt: (id) => client.interrupt(id),
    kill: (id) => client.kill(id),
    remove: (id) => client.remove(id),
    descendants: (id) => client.descendants(id),
    listTerminals: (opts) => client.listTerminals(opts),
    getTerminal: (id) => client.getTerminal(id),
    read: (id, opts) => client.read(id, opts),
    watchChildren: () => client.watchChildren(),
    placementLabels: () => client.placementLabels(),
    ...(client.selfId !== undefined ? { selfId: client.selfId } : {}),
    setLabels: async (labels) => { await client.setLabels(labels); },
  };
}

export function createTerminalService(d: TerminalRuntimeDeps): TerminalService {
  const { client, env } = d;
  const records = new Map<string, TerminalRecord>();
  const watches = new Map<string, { cancel: () => void }>();
  const timers = new Map<string, NodeJS.Timeout>();
  const lastStatuses = new Map<string, { status: CoreStatus; kind: string | null; msg: string | null; app: string | null }>();
  let sequence = 0;
  const instanceTag = Math.floor(Math.random() * 36 ** 2).toString(36).padStart(2, '0');
  const logDir = d.logDir ?? optionValue('PIHER_TERMINALS_DIR') ?? join(tmpdir(), 'piher-terminals');
  const placementCtx = {
    observation: {
      ...(client.selfId !== undefined ? { selfId: client.selfId } : {}),
      listTerminals: (opts?: { all?: boolean }) => client.listTerminals(opts),
      placementLabels: () => client.placementLabels(),
    },
    appSpaces: d.appSpaces,
    appWorkspaces: d.appWorkspaces,
  };
  const sessionId = (): string => d.getSessionId?.() ?? '';

  const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

  function mapMachineError(err: unknown, machine: string | null): unknown {
    if (machine !== null && isCoreErrorKind(err, 'machine_unknown')) {
      return new Error(unknownMachineMessage(machine));
    }
    return err;
  }

  function requireMachine(machine: string | null, refusal: string): string {
    if (machine === null || machine.trim() === '') throw new Error(refusal);
    return machine.trim();
  }

  function stopWatchers(id: string): void {
    watches.get(id)?.cancel();
    watches.delete(id);
    const timer = timers.get(id);
    if (timer) clearTimeout(timer);
    timers.delete(id);
  }

  function runningCount(): number {
    return [...records.values()].filter((record) => record.status === 'running').length;
  }

  /** A blocked report is news once per episode: a distinct report (new kind/msg/app) notifies again. */
  async function observeStatus(record: TerminalRecord, info: TerminalInfo): Promise<void> {
    const previous = lastStatuses.get(record.id);
    const current = { status: info.status, kind: info.statusKind, msg: info.statusMsg, app: info.statusApp };
    lastStatuses.set(record.id, current);
    if (current.status !== 'blocked') return;
    if (previous?.status === 'blocked'
      && previous.kind === current.kind && previous.msg === current.msg && previous.app === current.app) return;
    try {
      await d.onBlocked?.(record, {
        kind: current.kind,
        msg: current.msg,
        app: current.app,
        afterTransition: previous !== undefined,
      });
    } catch (err) {
      swallow('terminal.blocked-notice', err);
    }
  }

  function timeoutOutcome(record: TerminalRecord, info: TerminalInfo | null): WaitOutcome {
    return {
      terminal: record.id,
      ended: false,
      reason: 'timeout',
      status: info?.status ?? null,
      exitCode: null,
      turn: info?.turn ?? 0,
      from: null,
      children: [],
    };
  }

  function unavailableOutcome(terminal: string | null, error?: string): WaitOutcome {
    return {
      terminal,
      ended: false,
      reason: 'unavailable',
      status: null,
      exitCode: null,
      turn: 0,
      from: null,
      children: [],
      unavailable: true,
      ...(error !== undefined ? { error } : {}),
    };
  }

  async function tailFor(record: TerminalRecord, maxLines: number = NOTICE_TAIL_LINES): Promise<string> {
    const logText = await readLogFor(record, 'tail').catch(() => null);
    const paneText = logText === null || logText.trim() === ''
      ? await client.read(record.id, { lines: maxLines * 2 }).then((r) => r.text).catch(() => '')
      : '';
    return chooseTail(logText, paneText, maxLines);
  }

  async function clearTerminalLabels(id: string): Promise<boolean> {
    try {
      const result = await client.setLabels(
        { [TERMINAL_LABEL_KEY]: null, [TERMINAL_META_LABEL]: null },
        id,
      );
      return result !== false;
    } catch (err) {
      swallow('terminal.clear-labels', err);
      return false;
    }
  }

  /** Settle one terminal exactly once: the notice carries the exit code, last lines and log path. */
  async function settleTerminal(
    record: TerminalRecord,
    status: TerminalStatus,
    exitCode: number | null,
    error?: string,
  ): Promise<void> {
    if (record.status !== 'running') return;
    record.status = status;
    record.exitCode = exitCode;
    record.endedAt = Date.now();
    if (error !== undefined) record.error = error;
    stopWatchers(record.id);
    lastStatuses.delete(record.id);
    let tail = '';
    try {
      tail = await tailFor(record);
    } catch (err) {
      swallow('terminal.notice-tail', err);
    }
    try {
      await d.onExit?.(record, tail);
    } catch (err) {
      swallow('terminal.notice', err);
    }
    record.delivered = true;
    // The labels are the memory a later mount adopts from: a delivered terminal must not come back.
    await clearTerminalLabels(record.id);
  }

  /** Watch one child from the children watch: events drive observation; probe only a cold or missed
   *  snapshot, and read the version before observing so an event during a probe still wakes us. */
  function startWatch(record: TerminalRecord): void {
    const watch = client.watchChildren();
    const state = { cancelled: false };
    const handle = { cancel: () => { state.cancelled = true; } };
    watches.set(record.id, handle);
    void (async () => {
      try {
        while (!state.cancelled && record.status === 'running') {
          const since = watch.version(record.id);
          let info: TerminalInfo | null | undefined = watch.connected ? watch.get(record.id) : undefined;
          if (info === undefined) {
            try {
              info = await client.getTerminal(record.id);
            } catch {
              if (state.cancelled || record.status !== 'running') return;
              await watch.changed(record.id, since, WATCH_PARK_MS);
              continue;
            }
          }
          if (state.cancelled || record.status !== 'running') return;
          if (info === null) {
            await settleTerminal(record, 'failed', null, 'the terminal disappeared before reporting an exit');
            return;
          }
          if (info.state === 'finished') {
            await settleTerminal(record, 'finished', info.exitCode);
            return;
          }
          await observeStatus(record, info);
          if (state.cancelled || record.status !== 'running') return;
          await watch.changed(record.id, since, WATCH_PARK_MS);
        }
      } catch (err) {
        swallow('terminal.watch', err);
      } finally {
        if (watches.get(record.id) === handle) watches.delete(record.id);
      }
    })();
  }

  /** One check-in per terminal, delivered without waking an idle master: a glance, not a verdict. */
  function armCheckIn(record: TerminalRecord, seconds: number): void {
    const timer = setTimeout(() => {
      timers.delete(record.id);
      if (record.status !== 'running' || record.checkInSent) return;
      record.checkInSent = true;
      void (async () => {
        const tail = await tailFor(record).catch(() => '');
        const bytes = await logSize(record.logPath).catch(() => null);
        try {
          await d.onCheckIn?.(record, tail, bytes);
        } catch (err) {
          swallow('terminal.check-in', err);
        }
      })();
    }, Math.max(0, seconds * 1000));
    timer.unref?.();
    timers.set(record.id, timer);
  }

  async function adopt(): Promise<void> {
    if (!client.available) return;
    let terminals;
    try {
      // Core defaults terminal.list to live only: finished panes are still needed for an owed exit notice.
      terminals = await client.listTerminals({ all: true });
    } catch (err) {
      swallow('terminal.adopt', err);
      return;
    }
    const plans = planAdoption(
      terminals.map((terminal) => ({
        id: terminal.id,
        parent: terminal.parent,
        cwd: terminal.cwd,
        labels: terminal.labels,
        state: terminal.state,
        exitCode: terminal.exitCode,
      })),
      new Set(records.keys()),
      Date.now(),
      { parent: env?.terminalId ?? null, sessionId: sessionId() },
    );
    for (const plan of plans) {
      if (d.isTerminalCancelled?.(plan.terminal.id, plan.terminal.startedAt)) continue;
      records.set(plan.terminal.id, plan.terminal);
      if (plan.finished) {
        await settleTerminal(plan.terminal, 'finished', plan.terminal.exitCode);
        continue;
      }
      startWatch(plan.terminal);
      if (!plan.terminal.checkInSent && plan.remainingMs > 0) armCheckIn(plan.terminal, plan.remainingMs / 1000);
    }
  }

  async function refresh(record: TerminalRecord): Promise<void> {
    if (record.status !== 'running') return;
    const info = await client.getTerminal(record.id).catch(() => null);
    if (info === null) {
      await settleTerminal(record, 'failed', null, 'the terminal disappeared before reporting an exit');
      return;
    }
    if (info.state === 'finished') await settleTerminal(record, 'finished', info.exitCode);
    else await observeStatus(record, info);
  }

  async function waitExit(record: TerminalRecord, timeoutMs: number): Promise<WaitOutcome> {
    const watch = client.watchChildren();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const since = watch.version(record.id);
      let info: TerminalInfo | null;
      try {
        info = await client.getTerminal(record.id);
      } catch (err) {
        return unavailableOutcome(record.id, errText(err));
      }
      if (info === null) return unavailableOutcome(record.id, `terminal ${record.id} not found`);
      if (info.state === 'finished') {
        await settleTerminal(record, 'finished', info.exitCode);
        return {
          terminal: record.id,
          ended: true,
          reason: 'exit',
          status: info.status,
          exitCode: info.exitCode,
          turn: info.turn,
          from: null,
          children: [],
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return timeoutOutcome(record, info);
      const woke = await watch.changed(record.id, since, remaining);
      if (!woke) return timeoutOutcome(record, info);
    }
  }

  async function run(input: TerminalRunInput): Promise<TerminalRecord> {
    if (!client.available || !env) {
      throw new Error('no herdr-core terminal (HC_TERMINAL_SOCKET/HC_TERMINAL_ID) — install herdr-core');
    }
    const command = typeof input.command === 'string' && input.command.trim() !== '' ? input.command.trim() : undefined;
    const argv = input.argv && input.argv.length > 0 ? [...input.argv] : undefined;
    if ((command === undefined) === (argv === undefined)) {
      throw new Error('provide exactly one of command (shell line) or argv (program)');
    }
    if (argv !== undefined && (argv[0] === undefined || argv[0] === '')) {
      throw new Error('argv must name the program to run');
    }
    if (runningCount() >= MAX_TERMINALS) {
      throw new Error(`${MAX_TERMINALS} terminals are already running in this session; kill one with terminal {action: "kill", terminal: "..."} first`);
    }
    const machine = typeof input.machine === 'string' && input.machine.trim() !== '' ? input.machine.trim() : null;
    const remote = machine !== null;
    const display = command ?? argv!.join(' ');
    const name = typeof input.name === 'string' && input.name.trim() !== ''
      ? input.name.trim().slice(0, 80)
      : defaultTerminalName({ ...(command !== undefined ? { command } : {}), ...(argv !== undefined ? { argv } : {}) });
    const seq = ++sequence;
    const coreName = terminalCoreName(name, seq, instanceTag);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logPath = remote
      ? `.piher-terminals/${coreName}-${stamp}.log`
      : join(logDir, `${coreName}-${stamp}.log`);
    if (!remote) {
      try {
        await mkdir(logDir, { recursive: true });
      } catch (err) {
        throw new Error(`cannot create the log directory ${logDir}: ${errText(err)}`);
      }
    }
    const startedAt = Date.now();
    const notify = input.notify !== false;
    const planned = planTerminalArgv(
      command !== undefined ? { command } : { argv: argv! },
      logPath,
      remote ? { homeRelative: true } : {},
    );
    const placement = input.cwd !== undefined ? await placementLabelsForCwd(placementCtx, input.cwd) : {};
    const labels: Record<string, string> = {
      ...placement,
      ...(input.labels ?? {}),
      [TERMINAL_LABEL_KEY]: '1',
      [TERMINAL_META_LABEL]: encodeTerminalMeta({
        name,
        log: logPath,
        started: startedAt,
        timeout: input.timeoutS,
        command: display,
        blocking: input.blocking,
        notify,
        ...(sessionId() !== '' ? { owner: sessionId() } : {}),
      }),
    };
    const envPatch = remote
      ? (input.env !== undefined && Object.keys(input.env).length > 0 ? { env: input.env } : {})
      : { env: childEnvironment(process.env, { ...(input.env ?? {}) }) };
    let info: TerminalInfo;
    try {
      info = await client.run({
        argv: [...planned],
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...envPatch,
        labels,
        name: coreName,
        ...(machine !== null ? { on: machine } : {}),
        ...(input.keep === true ? { keep: true } : {}),
        ...(input.rm === true ? { rm: true } : {}),
        // The notice comes through pi's message API, never as a note typed into the master's PTY.
        noNotify: true,
      });
    } catch (err) {
      throw mapMachineError(err, machine);
    }
    const record: TerminalRecord = {
      id: info.id,
      handle: terminalHandle(name, info.id),
      name,
      command: display,
      cwd: info.cwd !== '' ? info.cwd : input.cwd ?? '',
      machine: machine ?? machineFromAddress(info.id),
      logPath,
      startedAt,
      status: 'running',
      exitCode: null,
      endedAt: null,
      checkInSent: false,
      delivered: false,
      blocking: input.blocking,
      notify,
      timeoutS: input.timeoutS,
    };
    records.set(record.id, record);
    await observeStatus(record, info);
    startWatch(record);
    armCheckIn(record, input.timeoutS);
    return record;
  }

  async function listForeign(): Promise<TerminalRecord[]> {
    if (!client.available) return [];
    let terminals;
    try {
      terminals = await client.listTerminals();
    } catch (err) {
      swallow('terminal.list-foreign', err);
      return [];
    }
    return planForeignTerminals(
      terminals.map((terminal) => ({
        id: terminal.id,
        parent: terminal.parent,
        cwd: terminal.cwd,
        labels: terminal.labels,
        state: terminal.state,
        exitCode: terminal.exitCode,
      })),
      new Set(records.keys()),
      { parent: env?.terminalId ?? null, sessionId: sessionId() },
      Date.now(),
    );
  }

  function isOwnedChild(terminal: TerminalInfo, caller: string | null): boolean {
    return caller !== null && terminal.parent === caller && !isWorkerTerminal(terminal.labels);
  }

  function childWaitResult(info: TerminalInfo): WaitOutcome {
    const finished = info.state === 'finished';
    const working = !finished && (info.status === 'working' || info.status === 'unknown');
    return {
      terminal: info.id,
      ended: !working,
      reason: finished ? 'exit' : working ? 'running' : 'status',
      status: info.status,
      exitCode: finished ? info.exitCode : null,
      turn: info.turn,
      from: null,
      children: [],
    };
  }

  function childrenOutcome(
    caller: string | null,
    ended: boolean,
    reason: string,
    owned: readonly TerminalInfo[],
  ): WaitOutcome {
    return {
      terminal: caller,
      ended,
      reason,
      status: null,
      exitCode: null,
      turn: 0,
      from: null,
      children: owned.map(childWaitResult),
    };
  }

  function stripWorkerChildren(outcome: WaitOutcome, workers: ReadonlySet<string>): WaitOutcome {
    const children = outcome.children.filter((child) =>
      child.terminal === null || !workers.has(child.terminal));
    const from = outcome.from !== null && workers.has(outcome.from) ? null : outcome.from;
    if (children.length === outcome.children.length && from === outcome.from) return outcome;
    return { ...outcome, children, from };
  }

  async function waitOwnedByCore(
    mode: 'any' | 'all',
    deadline: number,
    caller: string | null,
    owned: TerminalInfo[],
  ): Promise<WaitOutcome> {
    let current = owned;
    for (;;) {
      const remaining = deadline - Date.now();
      const active = current.filter((child) => childWaitResult(child).reason === 'running');
      if (mode === 'all' && active.length === 0) {
        return childrenOutcome(caller, true, 'children', current);
      }
      if (remaining <= 0) return childrenOutcome(caller, false, 'timeout', current);
      if (current.length === 0) {
        return mode === 'all'
          ? childrenOutcome(caller, true, 'children', [])
          : unavailableOutcome(caller, 'no children to wait on (worker terminals excluded)');
      }
      const targets = mode === 'all' ? active : current;
      const waits = targets.map((child) =>
        client.waitTerminal({ terminal: child.id, timeoutMs: remaining })
          .then((outcome) => ({ child, outcome }), (err: unknown) => ({
            child,
            outcome: unavailableOutcome(child.id, errText(err)),
          })));
      const first = await Promise.race(waits);
      if (first.outcome.unavailable) return first.outcome;
      let all: TerminalInfo[];
      try {
        all = await client.listTerminals({ all: true });
      } catch (err) {
        return unavailableOutcome(caller, `could not list children while waiting: ${errText(err)}`);
      }
      if (caller === null) {
        return unavailableOutcome(caller, 'no caller terminal to wait on children');
      }
      const fresh = all.filter((child) => isOwnedChild(child, caller));
      current = fresh;
      if (mode === 'any') {
        if (first.outcome.reason !== 'timeout') {
          const freshIds = new Set(fresh.map((child) => child.id));
          const firstChildren = first.outcome.children.filter((child) =>
            child.terminal !== null && freshIds.has(child.terminal));
          const outcome = childrenOutcome(caller, true, 'children', fresh);
          return firstChildren.length > 0 ? { ...outcome, children: firstChildren } : outcome;
        }
        if (Date.now() >= deadline) return childrenOutcome(caller, false, 'timeout', fresh);
        continue;
      }
      if (!fresh.some((child) => childWaitResult(child).reason === 'running')) {
        return childrenOutcome(caller, true, 'children', fresh);
      }
      if (first.outcome.reason === 'timeout' || Date.now() >= deadline) {
        return childrenOutcome(caller, false, 'timeout', fresh);
      }
    }
  }

  async function waitOwnedByWatch(
    mode: 'any' | 'all',
    timeoutMs: number,
    caller: string | null,
    initial: TerminalInfo[],
  ): Promise<WaitOutcome> {
    const deadline = Date.now() + timeoutMs;
    let owned = initial;
    const watch = client.watchChildren();
    if (!watch.connected) {
      try {
        await watch.ready();
      } catch {
        /* fall through to the core per-child path */
      }
    }
    const usable = watch.connected && owned.every((child) => watch.get(child.id) !== undefined);
    if (!usable) return waitOwnedByCore(mode, deadline, caller, owned);
    const versions = new Map<string, number>();
    for (const child of owned) versions.set(child.id, watch.version(child.id));
    for (;;) {
      const remaining = deadline - Date.now();
      const active = owned.filter((child) => childWaitResult(child).reason === 'running');
      if (mode === 'all' && active.length === 0) {
        return childrenOutcome(caller, true, 'children', owned);
      }
      if (remaining <= 0) return childrenOutcome(caller, false, 'timeout', owned);
      if (owned.length === 0) {
        return mode === 'all'
          ? childrenOutcome(caller, true, 'children', [])
          : unavailableOutcome(caller, 'no children to wait on (worker terminals excluded)');
      }
      const watched = mode === 'all' ? active : owned;
      const changed = await Promise.race(watched.map((child) =>
        watch.changed(child.id, versions.get(child.id) ?? 0, remaining)
          .then((woke) => ({ id: child.id, woke }))));
      if (!watch.connected) return waitOwnedByCore(mode, deadline, caller, owned);
      let all: TerminalInfo[];
      try {
        all = await client.listTerminals({ all: true });
      } catch (err) {
        return unavailableOutcome(caller, `could not list children while waiting: ${errText(err)}`);
      }
      if (caller === null) {
        return unavailableOutcome(caller, 'no caller terminal to wait on children');
      }
      const fresh = all.filter((child) => isOwnedChild(child, caller));
      if (mode === 'any') {
        if (changed.woke) return childrenOutcome(caller, true, 'children', fresh);
        owned = fresh;
        for (const child of owned) {
          if (!versions.has(child.id)) versions.set(child.id, watch.version(child.id));
        }
        if (Date.now() >= deadline) return childrenOutcome(caller, false, 'timeout', fresh);
        continue;
      }
      owned = fresh;
      for (const child of owned) {
        if (!versions.has(child.id)) versions.set(child.id, watch.version(child.id));
      }
      if (!owned.some((child) => childWaitResult(child).reason === 'running')) {
        return childrenOutcome(caller, true, 'children', owned);
      }
      if (!changed.woke || Date.now() >= deadline) {
        return childrenOutcome(caller, false, 'timeout', owned);
      }
    }
  }

  async function remove(record: TerminalRecord): Promise<void> {
    // Stop observation before core ends it, so a finish event cannot turn a removal into a notice.
    stopWatchers(record.id);
    lastStatuses.delete(record.id);
    if (record.status === 'running') {
      await client.kill(record.id);
    }
    record.status = 'stopped';
    record.endedAt = record.endedAt ?? Date.now();
    record.delivered = true;
    // Clear ownership before removal: a failed or interrupted remove must leave no marker to adopt.
    if (!(await clearTerminalLabels(record.id))) {
      throw new Error(
        'could not clear the terminal ownership labels; the terminal will not be adopted',
      );
    }
    try {
      await client.remove(record.id);
    } catch (err) {
      if (!isCoreErrorKind(err, 'not_found')) throw err;
    }
    records.delete(record.id);
  }

  function find(raw: unknown): TerminalRecord | null {
    if (typeof raw !== 'string' || raw.trim() === '') return null;
    const key = raw.trim();
    for (const record of records.values()) {
      if (record.handle === key || record.id === key || record.name === key || terminalSlug(record.name) === key) {
        return record;
      }
    }
    return null;
  }

  async function readRemoteLog(record: TerminalRecord, mode: 'head' | 'tail'): Promise<string | null> {
    const machine = record.machine;
    if (machine === null || record.logPath === '') return null;
    try {
      const head = await client.fileRead({ on: machine, path: record.logPath, limit: 1 });
      const total = head.lines;
      if (total === 0) return '';
      const parts: string[] = [];
      let bytes = 0;
      if (mode === 'head') {
        let offset = 1;
        while (offset <= total && bytes < LOG_READ_BYTES) {
          const want = Math.min(REMOTE_LOG_CHUNK_LINES, total - offset + 1);
          const chunk = await client.fileRead({ on: machine, path: record.logPath, offset, limit: want });
          if (chunk.text === '') break;
          parts.push(chunk.text);
          bytes += Buffer.byteLength(chunk.text);
          offset += want;
        }
        return parts.join('');
      }
      let end = total;
      while (end >= 1 && bytes < LOG_READ_BYTES) {
        const start = Math.max(1, end - REMOTE_LOG_CHUNK_LINES + 1);
        const chunk = await client.fileRead({ on: machine, path: record.logPath, offset: start, limit: end - start + 1 });
        if (chunk.text === '') break;
        parts.unshift(chunk.text);
        bytes += Buffer.byteLength(chunk.text);
        end = start - 1;
      }
      return parts.join('');
    } catch (err) {
      if (isCoreErrorKind(err, 'not_found')) return null;
      throw err;
    }
  }

  async function readLogFor(record: TerminalRecord, mode: 'head' | 'tail'): Promise<string | null> {
    if (record.machine !== null) return readRemoteLog(record, mode);
    return readLogEnd(record.logPath, mode).catch(() => null);
  }

  async function exec(input: TerminalExecInput): Promise<ExecResult> {
    const machine = requireMachine(input.machine, 'exec requires a target machine; use bash for local commands');
    try {
      return await client.machineExec({
        on: machine,
        argv: [...input.argv],
        ...(input.cwd !== undefined && input.cwd !== '' ? { cwd: input.cwd } : {}),
        ...(input.env !== undefined && Object.keys(input.env).length > 0 ? { env: input.env } : {}),
        ...(input.timeoutS !== undefined ? { timeout: input.timeoutS } : {}),
      });
    } catch (err) {
      throw mapMachineError(err, machine);
    }
  }

  async function file(input: TerminalFileInput): Promise<FileReadResult | FileResult> {
    const machine = requireMachine(
      input.machine,
      'file requires a target machine; use read, write or edit for local files',
    );
    try {
      if (input.op === 'read') {
        return await client.fileRead({
          on: machine,
          path: input.path,
          ...(input.cwd !== undefined && input.cwd !== '' ? { cwd: input.cwd } : {}),
          ...(input.offset !== undefined ? { offset: input.offset } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
        });
      }
      if (input.op === 'write') {
        return await client.fileWrite({
          on: machine,
          path: input.path,
          ...(input.cwd !== undefined && input.cwd !== '' ? { cwd: input.cwd } : {}),
          data: input.data,
        });
      }
      return await client.fileEdit({
        on: machine,
        path: input.path,
        ...(input.cwd !== undefined && input.cwd !== '' ? { cwd: input.cwd } : {}),
        edits: input.edits,
      });
    } catch (err) {
      throw mapMachineError(err, machine);
    }
  }

  async function put(record: TerminalRecord, localPath: string): Promise<PutResult> {
    if (record.machine === null) {
      throw new Error(
        `put requires a terminal on a machine; ${record.handle} is a local terminal `
        + '(use bash/read/write/edit for local files)',
      );
    }
    let data: Buffer;
    try {
      data = await readFile(localPath);
    } catch (err) {
      throw new Error(`cannot read local file ${localPath}: ${errText(err)}`);
    }
    try {
      return await client.putFile(record.id, basename(localPath), data);
    } catch (err) {
      throw mapMachineError(err, record.machine);
    }
  }

  const control: TerminalControlPort = {
    launch: async (input) => {
      const info = await client.run({
        argv: [...input.argv],
        cwd: input.cwd,
        env: input.env,
        labels: input.labels,
        noNotify: true,
      });
      return { paneId: info.id, info };
    },
    send: (id, text, opts) => client.send(id, text, opts),
    keys: (id, keys) => client.keys(id, keys),
    interrupt: (id) => client.interrupt(id),
    kill: (id) => client.kill(id),
    remove: (id) => client.remove(id),
    descendants: (id) => client.descendants(id),
    listTerminals: (opts) => client.listTerminals(opts),
    getTerminal: (id) => client.getTerminal(id),
    read: (id, opts) => client.read(id, opts),
    watchChildren: () => client.watchChildren(),
    placementLabels: () => client.placementLabels(),
    ...(client.selfId !== undefined ? { selfId: client.selfId } : {}),
    setLabels: async (labels) => { await client.setLabels(labels); },
  };

  return {
    control,
    run,
    find,
    records: () => [...records.values()],
    refresh,
    async refreshAll(): Promise<void> {
      for (const record of [...records.values()]) await refresh(record);
    },
    tail: tailFor,
    readLog: readLogFor,
    logBytes: (record) => (record.machine !== null ? Promise.resolve(null) : logSize(record.logPath).catch(() => null)),
    async send(record, text, opts = {}) {
      if (opts.enter === false) {
        if (opts.if !== undefined) throw new Error('send with enter:false cannot use if');
        await client.keys(record.id, keysForText(text));
        return { result: { started: null, status: null, turn: 0 }, delivered: false, previousTurn: null };
      }
      const before = await client.getTerminal(record.id).catch(() => null);
      const previousTurn = before?.turn ?? null;
      const result = await client.send(record.id, text, {
        ...(opts.force ? { force: true } : {}),
        ...(opts.if !== undefined ? { if: opts.if } : {}),
      });
      const turnBegan = previousTurn !== null && result.turn > previousTurn;
      return { result, delivered: result.started === true || turnBegan, previousTurn };
    },
    async keys(record, keys): Promise<void> {
      await client.keys(record.id, keys);
    },
    screen: (record, lines) => client.read(record.id, { lines }),
    async wait(record, opts): Promise<WaitOutcome> {
      if (opts.until === 'exit') return waitExit(record, opts.timeoutMs);
      if (opts.until === 'output') {
        return client.waitTerminal({ terminal: record.id, output: opts.output ?? '', timeoutMs: opts.timeoutMs });
      }
      return client.waitTerminal({ terminal: record.id, timeoutMs: opts.timeoutMs });
    },
    async waitChildren(children, timeoutMs): Promise<WaitOutcome> {
      const started = Date.now();
      const caller = env?.terminalId ?? null;
      if (caller === null) {
        return unavailableOutcome(null, 'no caller terminal to wait on children');
      }
      let all: TerminalInfo[];
      try {
        all = await client.listTerminals({ all: true });
      } catch (err) {
        return unavailableOutcome(
          caller,
          `could not list children to exclude worker terminals: ${errText(err)}`,
        );
      }
      const workers = new Set(all
        .filter((terminal) => isWorkerTerminal(terminal.labels))
        .map((terminal) => terminal.id));
      const direct = all.filter((terminal) => terminal.parent === caller);
      if (!direct.some((terminal) => workers.has(terminal.id))) {
        const outcome = await client.waitTerminal({ children, timeoutMs });
        let after: TerminalInfo[];
        try {
          after = await client.listTerminals({ all: true });
        } catch (err) {
          return unavailableOutcome(
            caller,
            `could not verify children after wait: ${errText(err)}`,
          );
        }
        const afterWorkers = new Set(after
          .filter((terminal) => isWorkerTerminal(terminal.labels))
          .map((terminal) => terminal.id));
        const appeared = after.some((terminal) =>
          terminal.parent === caller && afterWorkers.has(terminal.id));
        const outcomeHasWorker = outcome.children.some((child) =>
          child.terminal !== null && afterWorkers.has(child.terminal));
        if (appeared || outcomeHasWorker) {
          const remaining = timeoutMs - (Date.now() - started);
          if (remaining > 0) {
            const owned = after.filter((terminal) =>
              terminal.parent === caller && !afterWorkers.has(terminal.id));
            return waitOwnedByWatch(children, remaining, caller, owned);
          }
          const ids = afterWorkers.size > 0 ? afterWorkers : workers;
          return stripWorkerChildren({ ...outcome, terminal: caller }, ids);
        }
        return stripWorkerChildren({ ...outcome, terminal: caller }, afterWorkers);
      }
      const owned = direct.filter((terminal) => !workers.has(terminal.id));
      if (owned.length === 0) {
        return unavailableOutcome(caller, 'no children to wait on (worker terminals excluded)');
      }
      return waitOwnedByWatch(children, timeoutMs, caller, owned);
    },
    async interrupt(record): Promise<InterruptOutcome> {
      const outcome = await client.interrupt(record.id);
      if (outcome === 'exited') await refresh(record);
      return outcome;
    },
    async kill(record): Promise<void> {
      if (record.status !== 'running') return;
      // Pause the watch while core kills it, so a finish event cannot turn a user kill into a notice.
      const watch = watches.get(record.id);
      watch?.cancel();
      watches.delete(record.id);
      try {
        await client.kill(record.id);
      } catch (err) {
        // Core refused: nothing was stopped, so the terminal keeps running and stays retryable.
        if (record.status === 'running') startWatch(record);
        throw err;
      }
      record.status = 'stopped';
      record.endedAt = Date.now();
      record.delivered = true;
      lastStatuses.delete(record.id);
      stopWatchers(record.id);
      let failure: Error | null = null;
      if (!(await clearTerminalLabels(record.id))) {
        failure = new Error(
          'could not clear the terminal ownership labels; the terminal will not be adopted',
        );
      }
      try {
        await client.remove(record.id);
      } catch (err) {
        if (!isCoreErrorKind(err, 'not_found')) {
          failure = failure === null
            ? new Error(errText(err))
            : new Error(`${failure.message}; remove failed: ${errText(err)}`);
        }
      }
      if (failure !== null) throw failure;
    },
    adopt,
    listForeign,
    remove,
    exec,
    file,
    put,
    dispose(): void {
      for (const id of [...records.keys()]) stopWatchers(id);
      lastStatuses.clear();
    },
  };
}
