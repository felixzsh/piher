/** Shared fixtures: temp/env lifecycle, the pi surface and client fakes, the subagent plugin mount. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { cordisProvide } from '../src/cordis-services.ts';
import type { CoreClientLike, CoreEnv, TerminalInfo, WorkerWatch } from '../src/core-client.ts';
import { CoreError, subtreeOf } from '../src/core-client.ts';
import { PiSurface } from '../src/pi-surface.ts';
import type { DisposeLedger } from '../src/ledger.ts';
import subagentPlugin from '../src/plugins/subagent.ts';
import type { SubagentDeps } from '../src/plugins/subagent.ts';
import terminalPlugin from '../src/plugins/terminal.ts';
import type { TerminalDeps } from '../src/plugins/terminal.ts';
import { emptySubagentPortBox, type SubagentPortBox } from '../src/subagent-core.ts';
import type { TaskEntry, TaskRow } from '../src/task-row.ts';
import { writeTaskRecord, writeTaskView } from '../src/task-store.ts';

export { listTaskRecords, readTaskRecord, readTaskView, repoTasksDir } from '../src/task-store.ts';

/** Windows named pipes live in the kernel namespace: listening on a filesystem path fails with
 *  EACCES, so tests pick a pipe name there and a temp-dir unix socket everywhere else. */
let testSocketSeq = 0;
export function testSocketPath(prefix: string, dir?: string): string {
  if (process.platform === 'win32') return `\\\\.\\pipe\\${prefix}-${process.pid}-${testSocketSeq++}`;
  const base = dir ?? mkdtempSync(join(tmpdir(), `${prefix}-`));
  return join(base, 's.sock');
}

// A directory in no repository keeps its task records under the agent dir, so a test that mounts the
// plugin on a fake path would otherwise write into the developer's real `~/.pi/agent` and read the
// previous run's rows back: one agent dir per test process keeps every file hermetic without each
// test having to say so.
if (process.env.PI_CODING_AGENT_DIR === undefined) {
  const agentDir = mkdtempSync(join(tmpdir(), 'piher-test-agent-'));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.on('exit', () => {
    try {
      rmSync(agentDir, { recursive: true, force: true });
    } catch { /* a temp dir the OS will collect */ }
  });
}

export interface CleanupContext {
  /** Temp dir removed when the test body settles. */
  tempDir(prefix: string): { readonly path: string; dispose(): void };
  env(): { set(key: string, value: string): void; delete(key: string): void };
}

/** Wraps a test body so temp dirs and env mutations are undone even when it throws. */
export function withCleanup<T>(fn: (cleanup: CleanupContext) => T | Promise<T>): () => T | Promise<T> {
  return async () => {
    const dirs: Array<{ path: string; dispose(): void }> = [];
    const envs: Array<Map<string, string | undefined>> = [];
    const cleanup: CleanupContext = {
      tempDir: (prefix) => {
        const path = mkdtempSync(join(tmpdir(), `piher-test-${prefix}-`));
        const dir = { path, dispose: () => rmSync(path, { recursive: true, force: true }) };
        dirs.push(dir);
        return dir;
      },
      env: () => {
        const orig = new Map<string, string | undefined>();
        const remember = (key: string): void => {
          if (!orig.has(key)) orig.set(key, process.env[key]);
        };
        envs.push(orig);
        return {
          set: (key, value) => {
            remember(key);
            process.env[key] = value;
          },
          delete: (key) => {
            remember(key);
            delete process.env[key];
          },
        };
      },
    };
    try {
      return await fn(cleanup);
    } finally {
      for (const orig of envs.reverse()) {
        for (const [key, value] of orig) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      for (const dir of dirs.reverse()) dir.dispose();
    }
  };
}

export class TempHome {
  readonly path: string;
  private readonly previous: string | undefined;

  constructor(prefix: string) {
    this.path = mkdtempSync(join(tmpdir(), `piher-test-${prefix}-`));
    this.previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = this.path;
  }

  /** Creates (and returns) a directory under the temp home, e.g. `sessions/<flattened-cwd>`. */
  dir(...segments: string[]): string {
    const dir = join(this.path, ...segments);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  dispose(): void {
    if (this.previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = this.previous;
    rmSync(this.path, { recursive: true, force: true });
  }
}

export type PiHandler = (...a: unknown[]) => unknown;
type ToolDef = {
  name: string;
  execute?: PiHandler;
  promptSnippet?: string;
  promptGuidelines?: string[];
  prepareArguments?: (args: unknown) => Record<string, unknown>;
  [key: string]: unknown;
};
type CommandDef = { handler?: PiHandler; [key: string]: unknown };
type SentMessage = { msg: { customType?: string; content?: unknown; display?: boolean; details?: unknown }; opts?: Record<string, unknown> };

/** Superset fake of the pi ExtensionAPI surface. */
export interface FakePi {
  tools: Map<string, ToolDef>;
  commands: Map<string, CommandDef>;
  listeners: Map<string, PiHandler[]>;
  entries: Array<[string, unknown]>;
  sent: SentMessage[];
  userSent: Array<{ content: string; opts?: unknown }>;
  events: {
    emitted: Array<{ channel: string; data: unknown }>;
    on(channel: string, handler: PiHandler): () => void;
    emit(channel: string, data: unknown): void;
  };
  registerTool(def: ToolDef): void;
  registerCommand(name: string, def: CommandDef): void;
  on(event: string, handler: PiHandler): void;
  appendEntry(customType: string, data: unknown): void;
  /** pi's API is fire-and-forget: both return void, so a `.then`/`await` on them is a bug, not a no-op. */
  sendMessage(msg: SentMessage['msg'], opts?: Record<string, unknown>): void;
  sendUserMessage(content: unknown, opts?: unknown): void;
  getActiveTools(): string[];
  setActiveTools(names: string[]): void;
  /** Registration surface consumed by the agent runtime and its tool gate. */
  getAllTools(): Array<{ name: string }>;
  /** Current session thinking level (default `high`); `thinkingSets` records each `setThinkingLevel`. */
  thinkingLevel: string;
  thinkingSets: string[];
  getThinkingLevel(): string;
  setThinkingLevel(level: string): void;
}

/**
 * `sendMessage` closes over its record array because plugins call it unbound
 * (`const send = pi.sendMessage`).
 */
export function fakePi(): FakePi {
  const tools = new Map<string, ToolDef>();
  const listeners = new Map<string, PiHandler[]>();
  const commands = new Map<string, CommandDef>();
  const bus = new Map<string, PiHandler[]>();
  const sent: SentMessage[] = [];
  const userSent: Array<{ content: string; opts?: unknown }> = [];
  const entries: Array<[string, unknown]> = [];
  const emitted: Array<{ channel: string; data: unknown }> = [];
  const thinkingSets: string[] = [];
  return {
    tools,
    commands,
    listeners,
    entries,
    sent,
    userSent,
    events: {
      emitted,
      on(channel, handler) {
        bus.set(channel, [...(bus.get(channel) ?? []), handler]);
        return () => {
          bus.set(channel, (bus.get(channel) ?? []).filter((h) => h !== handler));
        };
      },
      emit(channel, data) {
        emitted.push({ channel, data });
        for (const handler of bus.get(channel) ?? []) handler(data);
      },
    },
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
    on(event, handler) {
      listeners.set(event, [...(listeners.get(event) ?? []), handler]);
    },
    appendEntry(customType, data) {
      entries.push([customType, data]);
    },
    sendMessage(msg, opts) {
      sent.push({ msg, opts });
    },
    sendUserMessage(content, opts) {
      userSent.push({ content: String(content ?? ''), opts });
    },
    getActiveTools: () => [...tools.keys()],
    setActiveTools: () => undefined,
    getAllTools: () => [...tools.keys()].map((name) => ({ name })),
    thinkingLevel: 'high',
    thinkingSets,
    getThinkingLevel() {
      return this.thinkingLevel;
    },
    setThinkingLevel(level) {
      this.thinkingLevel = level;
      thinkingSets.push(level);
    },
  };
}

/** Invokes every handler registered for `event`, awaiting each in turn. */
export async function fire(pi: FakePi, event: string, ...args: unknown[]): Promise<void> {
  for (const handler of pi.listeners.get(event) ?? []) await handler(...args);
}

/** A TerminalInfo record with inert defaults. */
export function terminalInfo(over: Partial<TerminalInfo> = {}): TerminalInfo {
  return {
    id: 't2',
    name: null,
    state: 'live',
    status: 'unknown',
    statusKind: null,
    statusMsg: null,
    statusApp: null,
    labels: {},
    parent: null,
    cwd: '/test/cwd',
    foreground: null,
    exitCode: null,
    reason: null,
    turn: 0,
    title: '',
    ...over,
  };
}

/**
 * WorkerWatch over test-controlled terminals. `park(ms)` stands in for waiting on an event: it decides
 * whether the wait ends by a change (true) or by its timeout (false). Without a `park` hook the wait is
 * a real timer of that length, so a loop under test parks instead of spinning; the default answer is
 * the timeout, so it advances no faster than the test's own clock does.
 */
export function fakeWatch(opts: {
  terminals?: () => readonly TerminalInfo[];
  connected?: boolean;
  park?: (ms: number) => boolean | Promise<boolean>;
} = {}): WorkerWatch & { parks: number[] } {
  const parks: number[] = [];
  let version = 0;
  return {
    parks,
    connected: opts.connected ?? true,
    ready: async () => opts.connected ?? true,
    get: (id) => opts.terminals?.().find((t) => t.id === id),
    list: () => [...(opts.terminals?.() ?? [])],
    version: () => version,
    changed: async (_id, since, ms) => {
      parks.push(ms);
      // A change that already landed resolves the wait at once; anything else parks, never spins.
      if (version > since) return true;
      const woke = await (opts.park?.(ms) ?? timeout(ms));
      if (woke) version += 1;
      return woke;
    },
    close: () => {},
  };
}

/** A park that ends by its own timeout. Unref'd, so a parked loop cannot keep a test process alive. */
function timeout(ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    setTimeout(() => resolve(false), Math.max(0, ms)).unref?.();
  });
}

/** CoreClientLike with inert defaults; pass only the methods a test cares about. Documents live in
 *  a per-client map with compare-and-swap versions, so report-document tests exercise the real
 *  conflict path (`conflict` on a stale version, `doc.get` + retry). A delete bumps the version too,
 *  the rule measured on hc 0.1.20 and pinned in `report-documents.test.ts`. */
export function fakeCore(over: Partial<CoreClientLike> = {}): CoreClientLike {
  const noop = async () => undefined;
  const docs = new Map<string, { value: unknown; version: number }>();
  const client: CoreClientLike = {
    available: true,
    setLabels: noop,
    placementLabels: async () => ({ 'herdr.space': 'sp0', 'herdr.tab': 'tb0' }),
    getTerminal: async () => null,
    listTerminals: async () => [],
    descendants: async () => [],
    run: async (opts) => terminalInfo({ id: 't2', cwd: opts.cwd ?? '/test/cwd', labels: { ...opts.labels } }),
    send: async () => ({ started: null, status: null, turn: 0 }),
    keys: noop,
    interrupt: async () => 'unknown',
    read: async () => ({ text: '', complete: true }),
    watchChildren: () => fakeWatch(),
    watchDocuments: () => ({ connected: false, close: () => {} }),
    waitTerminal: async (req) => ({
      terminal: req.terminal ?? null,
      ended: false,
      reason: 'timeout',
      status: null,
      exitCode: null,
      turn: 0,
      from: null,
      children: [],
    }),
    kill: noop,
    remove: noop,
    machineExec: async () => ({ stdout: '', stderr: '', code: 0, signal: null, truncated: false, timedOut: false, ms: 0 }),
    fileRead: async () => ({ text: '', first: 0, last: 0, lines: 0 }),
    fileWrite: async () => ({ path: '', bytes: 0 }),
    fileEdit: async () => ({ path: '', bytes: 0 }),
    putFile: async () => ({ path: '', bytes: 0 }),
    docGet: async (name) => docs.get(name) ?? { value: null, version: 0 },
    docSet: async (name, value, version) => {
      const current = docs.get(name)?.version ?? 0;
      if (current !== version) {
        throw new CoreError('doc.set', 'conflict', `version ${version} is stale (now ${current})`, 'read doc.get and retry with its version');
      }
      docs.set(name, { value, version: version + 1 });
      return version + 1;
    },
    serverVersion: async () => '0.1.16',
    ...over,
  };
  // S17: a fake that provides `listTerminals` gets the real enumeration over those parent edges, so a
  // close test exercises the same walk the core client does instead of a second implementation.
  if (over.descendants === undefined && over.listTerminals !== undefined) {
    client.descendants = async (paneId) => subtreeOf(await client.listTerminals(), paneId);
  }
  return client;
}

/** Flat overrides for a resident task row: generation identity stays top-level so seeds read
 *  like the rows they replace, and the factory nests them. */
export type TaskSeed = Partial<Omit<TaskRow, 'gen' | 'lifecycle' | 'retiredAt'>> & {
  lifecycle?: TaskRow['lifecycle'];
  retiredAt?: number | null;
  paneId?: string;
  slug?: string;
  /** S7: the recorded placement; tests that care about it say so, the rest place nothing. */
  spaceId?: string;
  tabId?: string;
  tabName?: string;
  sessionFile?: string | null;
  launchCommand?: string[];
  startedAt?: number;
  consumedAt?: number | null;
  reportDelivered?: { fingerprint: string; at: number } | null;
  /** S15: how the delivered fact arrived, alongside `consumedAt` (which says when). */
  outcome?: TaskRow['gen']['outcome'];
};

export function taskRow(over: TaskSeed = {}): TaskEntry {
  const {
    paneId = 't2',
    slug = '',
    spaceId = '',
    tabId = 'tb0',
    tabName = 'main',
    sessionFile = null,
    launchCommand = [],
    consumedAt = null,
    reportDelivered = null,
    outcome = null,
    lifecycle = 'persistent',
    taskId = 'task-1',
    kind = 'task',
    cwd = '/test/cwd',
    description = 'test worker subagent',
    createdAt = Date.now(),
    retiredAt = null,
    ...rest
  } = over;
  return {
    taskId,
    kind,
    lifecycle,
    cwd,
    description,
    createdAt,
    retiredAt,
    gen: {
      paneId,
      slug,
      spaceId,
      tabId,
      tabName,
      sessionFile,
      launchCommand,
      startedAt: over.startedAt ?? createdAt,
      consumedAt,
      ...(outcome ? { outcome } : {}),
      reportDelivered,
    },
    ...rest,
  };
}

/**
 * Write task records plus the session view straight to disk: what a reload restores from.
 * Records resolve their repository from each row's cwd, so seeds need a real checkout there.
 */
export function seedTaskDocuments(sessionFile: string | null, seeds: TaskSeed[]): TaskEntry[] {
  const rows = seeds.map((seed) => taskRow(seed));
  for (const row of rows) {
    if (!writeTaskRecord(row.cwd, row)) {
      throw new Error(`seedTaskDocuments: cannot write a record for ${row.taskId} (no repository at ${row.cwd})`);
    }
  }
  if (sessionFile !== null) writeTaskView(sessionFile, rows.map((row) => row.taskId));
  return rows;
}

export interface SubagentMountOptions {
  pi?: FakePi;
  client?: Partial<CoreClientLike>;
  ledger?: DisposeLedger;
  /** Seeds the session's tasks in memory (as a restore from the view and the records would). */
  tasks?: TaskEntry[];
  env?: Partial<CoreEnv>;
  extPath?: string;
  deps?: Partial<SubagentDeps>;
}

export type SubagentMount = { root: Context; pi: FakePi; port: SubagentPortBox; client: CoreClientLike };

/** Mounts the subagent plugin against fakes, wiring the same deps index.ts provides. */
export async function mountSubagent(opts: SubagentMountOptions = {}): Promise<SubagentMount> {
  const pi = opts.pi ?? fakePi();
  const client = fakeCore(opts.client);
  const port = emptySubagentPortBox();
  const root = new Context();
  cordisProvide(root, 'piher.surface', new PiSurface(pi as unknown as object, opts.ledger));
  cordisProvide(root, 'piher.subagent-deps', {
    client,
    env: { socketPath: '/tmp/hc-test.sock', terminalId: 't0', ...opts.env },
    extPath: opts.extPath ?? new URL('../src/index.ts', import.meta.url).pathname,
    sessionRoot: root,
    port,
    getSessionId: () => '',
    // S4/S8: the mounted process holds a delegating agent (the shipped root declares `delegate: {}`)
    // and resolves agent names at its own base, exactly as index.ts provides them. A test that wants a
    // narrower caller or a different base says so through `deps`.
    getSelfManifest: () => ({
      agent: 'master', tools: ['subagent', 'terminal'], permissions: { '*': 'allow' }, unknownTools: 'allow', delegate: {},
    }),
    getAgentBase: () => process.cwd(),
    ...(opts.tasks?.length ? { initialTasks: opts.tasks } : {}),
    ...opts.deps,
    // A suite spawns workers back to back; the production spacing (2 s per start) would only make it
    // slower. A test that asserts the spacing asks for it by policy, as the one in subagent-spawn does.
    policy: {
      spawnIntervalMs: 0,
      ...((opts.deps?.policy as Record<string, number> | undefined) ?? {}),
    },
  });
  await root.plugin(subagentPlugin);
  if (opts.tasks?.length) {
    await fire(pi, 'session_start', {}, {});
  }
  return { root, pi, port, client };
}

export interface TerminalMountOptions {
  pi?: FakePi;
  client?: Partial<CoreClientLike>;
  ledger?: DisposeLedger;
  deps?: Partial<TerminalDeps>;
}

export type TerminalMount = { root: Context; pi: FakePi; client: CoreClientLike };

/** Mounts the terminal plugin against fakes, wiring the same deps index.ts provides. */
export async function mountTerminal(opts: TerminalMountOptions = {}): Promise<TerminalMount> {
  const pi = opts.pi ?? fakePi();
  const client = fakeCore(opts.client);
  const root = new Context();
  cordisProvide(root, 'piher.surface', new PiSurface(pi as unknown as object, opts.ledger));
  cordisProvide(root, 'piher.terminal-deps', {
    client,
    env: { socketPath: '/tmp/hc-test.sock', terminalId: 't0' },
    appSpaces: { list: async () => null },
    appWorkspaces: { spacesOf: async () => null },
    ...opts.deps,
  });
  await root.plugin(terminalPlugin);
  return { root, pi, client };
}

/** Runs the terminal tool with a call id and an optional cwd context. */
export function runTerminal(
  pi: FakePi,
  params: Record<string, unknown>,
  cwd?: string,
): Promise<{ content: Array<{ text: string }>; details?: Record<string, unknown> }> {
  const execute = pi.tools.get('terminal')!.execute!;
  return execute('tc', params, undefined, undefined, cwd === undefined ? undefined : { cwd }) as Promise<{
    content: Array<{ text: string }>;
    details?: Record<string, unknown>;
  }>;
}

export async function runTerminalRejects(pi: FakePi, params: Record<string, unknown>, cwd?: string): Promise<string> {
  try {
    await runTerminal(pi, params, cwd);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('expected the terminal tool to fail');
}

/** Runs the subagent tool with a call id and an optional cwd context. */
export function runSubagent(
  pi: FakePi,
  params: Record<string, unknown>,
  cwd?: string,
): Promise<{ content: Array<{ text: string }>; details?: Record<string, unknown> }> {
  const execute = pi.tools.get('subagent')!.execute!;
  return execute('tc', params, undefined, undefined, cwd === undefined ? undefined : { cwd }) as Promise<{
    content: Array<{ text: string }>;
    details?: Record<string, unknown>;
  }>;
}

export async function runSubagentRejects(pi: FakePi, params: Record<string, unknown>, cwd?: string): Promise<string> {
  try {
    await runSubagent(pi, params, cwd);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('expected the subagent tool to fail');
}

/** JSONL body for pi session transcripts. */
export function jsonl(...lines: unknown[]): string {
  return lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
}

/** One pi session transcript message. */
export function transcriptMessage(role: string, text: string, timestamp: number, stopReason = 'stop'): unknown {
  return { type: 'message', message: { role, content: [{ type: 'text', text }], timestamp, stopReason } };
}
