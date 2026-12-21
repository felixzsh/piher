/**
 * `terminal`: the first-class pi tool over the terminal layer. This phase carries the background
 * capability: run a program or shell line, read a bounded log, inspect status, list, and kill.
 * Every terminal is one herdr-core terminal; the exit notice arrives once with its
 * code, elapsed time, last lines and permanent log path.
 */
import { Context } from '@deepseek-ai/cordis';
import { Type } from 'typebox';
import { cordisGet } from '../cordis-services.ts';
import {
  CORE_REQUIRED,
  coreUnavailableHint,
  type CoreClientLike,
  type CoreEnv,
} from '../core-client.ts';
import { toolError } from '../tool-error.ts';
import type { AppSpaces, AppWorkspaces } from '../space-placement.ts';
import { HerdrApp } from '../worktree-io.ts';
import { createTerminalService } from '../terminal-runtime.ts';
import {
  DEFAULT_TIMEOUT_S,
  TERMINAL_NOTICE_CUSTOM_TYPE,
  clampTimeoutS,
  formatTerminalCheckIn,
  formatTerminalListLine,
  formatTerminalNotice,
  formatTerminalStatus,
  listedTerminals,
  readLogSlice,
  terminalNoticeDetails,
  type TerminalRecord,
} from '../terminal-core.ts';

export interface TerminalPolicy {
  minTimeoutS?: number;
  maxTimeoutS?: number;
  defaultTimeoutS?: number;
}

export interface TerminalDeps {
  client: CoreClientLike;
  env: CoreEnv | null;
  appSpaces?: AppSpaces;
  appWorkspaces?: AppWorkspaces;
  policy?: TerminalPolicy;
  logDir?: string;
}

type ToolParams = Record<string, unknown> | undefined;

const TERMINAL_ACTIONS = ['run', 'read', 'status', 'list', 'kill', 'help'] as const;
type TerminalAction = (typeof TERMINAL_ACTIONS)[number];

/** Sent with every request; the manual behind `help` carries the detail. */
const TERMINAL_DESCRIPTION = [
  'Background terminal in herdr-core: run a program or shell line and be told once when it exits.',
  'Actions (default run): run | read | status | list | kill | help.',
  'run: `command` (shell line under bash -o pipefail) or `argv` (exact program args, no shell), with `name`, `cwd`, `env`, `labels`, `timeout_s`, `blocking`; returns the `<name>@<id>` handle and log path at once.',
  'The exit notice carries the exit code, elapsed time, last lines and log path; keep working or end the turn, never poll or sleep.',
  'read: a bounded log slice with `terminal`, `mode` (head|tail), `lines` (1-400) and optional `grep`.',
  'status: state, exit code, elapsed, pane and log; list: this session\'s terminals; kill: end the process tree without a notice.',
  'A check-in after timeout_s is a glance, not a failure: the terminal keeps running.',
  'help: the manual.',
].join(' ');

/** Returned by `action: "help"`: the reference text kept out of the per-request description. */
const TERMINAL_MANUAL = [
  'terminal manual — `help` returns this: what a call needs beyond the description.',
  '',
  'run — start a program (`argv`, no shell; args run verbatim) or a shell line (`command`, under bash -o pipefail) as its own core terminal; omit `name` and the command names it. `cwd` defaults to the session cwd. `env` overrides the child environment, `labels` adds metadata labels (placement is resolved from cwd by the shared space rule; a cwd in no space opens no pane and still runs). `timeout_s` (default 300, 5-3600) is a check-in, not a timeout. `blocking` (default true) controls whether the exit notice wakes an idle session.',
  '',
  'read — `terminal` plus `mode` (head or tail, default tail), `lines` (1-400, default 100) and an optional `grep` regular expression; returns a bounded log slice and says how many matching lines exist.',
  '',
  'status — `terminal`: state, exit code, elapsed time, pane id, log path and the last output.',
  '',
  'list — this session\'s terminals with state, handle, name, elapsed time and log path; optional `cwd` filters to that directory or below.',
  '',
  'kill — `terminal`: ends the process tree, sends no notice and leaves `list`; the log path stays permanent.',
  '',
  'help — this manual.',
  '',
  'Handles are `<name>@<id>` as printed by run/list; a bare name or pane id also resolves. A terminal from another session is never adopted, listed or acted on.',
].join('\n');

function stringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (typeof entry === 'string') out[key] = entry;
    }
  }
  return out;
}

export default function terminalPlugin(ctx: Context): void {
  const surface = cordisGet(ctx, 'piher.surface');
  const d = cordisGet(ctx, 'piher.terminal-deps');
  const { client, env } = d;
  const pi = surface.raw as {
    sendMessage?: (
      message: { customType: string; content: string; display?: boolean; details?: unknown },
      opts?: { deliverAs?: string; triggerTurn?: boolean },
    ) => void;
  };
  const scoped = surface.forModule(import.meta.url);
  const policy = d.policy ?? {};

  const defaultApp = new HerdrApp();
  const appSpaces = d.appSpaces ?? defaultApp;
  const appWorkspaces = d.appWorkspaces ?? defaultApp;

  const fail = (msg: string): never => toolError(msg);
  const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

  function sendNotice(content: string, details: Record<string, unknown>, wake: boolean): void {
    try {
      pi.sendMessage?.(
        { customType: TERMINAL_NOTICE_CUSTOM_TYPE, content, display: true, details },
        wake ? { deliverAs: 'steer', triggerTurn: true } : { deliverAs: 'steer' },
      );
    } catch {
      /* A host without custom messages keeps the terminal; only the notice is lost. */
    }
  }

  const service = createTerminalService({
    client,
    env,
    appSpaces,
    appWorkspaces,
    ...(d.logDir !== undefined ? { logDir: d.logDir } : {}),
    onExit: (record, tail) => {
      const wake = record.blocking || record.status === 'failed'
        || (record.status === 'finished' && record.exitCode !== 0);
      sendNotice(formatTerminalNotice(record, tail), terminalNoticeDetails(record, record.endedAt ?? Date.now(), false), wake);
    },
    onCheckIn: (record, tail, logBytes) => {
      sendNotice(formatTerminalCheckIn(record, Date.now(), tail, logBytes), terminalNoticeDetails(record, Date.now(), true), false);
    },
  });

  function requireTerminal(raw: unknown): TerminalRecord {
    const record = service.find(raw);
    if (!record) fail(`unknown terminal "${String(raw)}" (see action list)`);
    return record as TerminalRecord;
  }

  async function executeRun(params: ToolParams, toolCtx: unknown) {
    if (!client.available || !env) return fail(`terminal: ${CORE_REQUIRED}`);
    const command = typeof params?.command === 'string' ? params.command.trim() : '';
    let argv: string[] | undefined;
    if (params?.argv !== undefined) {
      if (!Array.isArray(params.argv) || params.argv.some((entry) => typeof entry !== 'string')) {
        return fail('argv must be an array of strings');
      }
      argv = params.argv.map(String);
      if (argv.length === 0) argv = undefined;
    }
    if ((command === '') === (argv === undefined)) {
      return fail('provide exactly one of command (shell line) or argv (program)');
    }
    const cwd = typeof params?.cwd === 'string' && params.cwd.trim() !== ''
      ? params.cwd.trim()
      : (toolCtx as { cwd?: string } | undefined)?.cwd ?? process.cwd();
    const timeoutS = clampTimeoutS(
      params?.timeout_s,
      policy.defaultTimeoutS ?? DEFAULT_TIMEOUT_S,
      { ...(policy.minTimeoutS !== undefined ? { min: policy.minTimeoutS } : {}), ...(policy.maxTimeoutS !== undefined ? { max: policy.maxTimeoutS } : {}) },
    );
    const blocking = params?.blocking !== false;
    let record: TerminalRecord;
    try {
      record = await service.run({
        ...(command !== '' ? { command } : {}),
        ...(argv !== undefined ? { argv } : {}),
        ...(typeof params?.name === 'string' ? { name: params.name } : {}),
        cwd,
        env: stringRecord(params?.env),
        labels: stringRecord(params?.labels),
        timeoutS,
        blocking,
      });
    } catch (err) {
      return fail(coreUnavailableHint(err) ?? `failed to start the terminal: ${errText(err)}`);
    }
    const text = [
      `terminal ${record.handle} started (pane ${record.id}).`,
      `log: ${record.logPath}`,
      'You will be told once when it exits (exit code, last lines, log path). Keep working or end your turn.',
      `A check-in arrives after ${record.timeoutS}s if it is still running; the terminal keeps running.`,
    ].join('\n');
    return {
      content: [{ type: 'text' as const, text }],
      details: { handle: record.handle, paneId: record.id, logPath: record.logPath, status: 'running', timeoutSeconds: record.timeoutS },
    };
  }

  async function executeRead(params: ToolParams) {
    const record = requireTerminal(params?.terminal);
    const mode = params?.mode === undefined ? 'tail' : params.mode;
    if (mode !== 'head' && mode !== 'tail') {
      return fail(`unknown mode "${String(mode)}" (valid: head, tail)`);
    }
    const text = await service.readLog(record, mode);
    if (text === null) {
      return fail(`no log for ${record.handle} at ${record.logPath} (the terminal may have failed to start)`);
    }
    const slice = readLogSlice(text, {
      mode,
      lines: typeof params?.lines === 'number' ? params.lines : 100,
      ...(typeof params?.grep === 'string' ? { grep: params.grep } : {}),
    });
    if (!slice.ok) return fail(slice.error);
    if (slice.total === 0) {
      return {
        content: [{ type: 'text' as const, text: `${record.handle}: no matching lines in ${mode} of ${record.logPath}` }],
        details: { handle: record.handle, total: 0, shown: 0, logPath: record.logPath },
      };
    }
    const header = `${record.handle} · ${mode} ${slice.shown}/${slice.total} matching lines · ${record.logPath}`;
    return {
      content: [{ type: 'text' as const, text: `${header}\n${slice.text}` }],
      details: { handle: record.handle, total: slice.total, shown: slice.shown, logPath: record.logPath },
    };
  }

  async function executeStatus(params: ToolParams) {
    const record = requireTerminal(params?.terminal);
    await service.refresh(record);
    const preview = await service.tail(record);
    const text = preview === ''
      ? formatTerminalStatus(record, Date.now())
      : `${formatTerminalStatus(record, Date.now())}\nLast output:\n${preview}`;
    return {
      content: [{ type: 'text' as const, text }],
      details: { handle: record.handle, status: record.status, exitCode: record.exitCode, logPath: record.logPath },
    };
  }

  async function executeList(params: ToolParams, toolCtx: unknown) {
    await service.refreshAll();
    const root = typeof params?.cwd === 'string' && params.cwd.trim() !== '' ? params.cwd.trim() : null;
    const rows = listedTerminals(service.records(), { cwd: root });
    if (rows.length === 0) {
      return {
        content: [{ type: 'text' as const, text: 'No terminals in this session.' }],
        details: { count: 0 },
      };
    }
    const now = Date.now();
    const sessionCwd = (toolCtx as { cwd?: string } | undefined)?.cwd ?? process.cwd();
    return {
      content: [{ type: 'text' as const, text: rows.map((record) => formatTerminalListLine(record, now, sessionCwd)).join('\n') }],
      details: { count: rows.length },
    };
  }

  async function executeKill(params: ToolParams) {
    const record = requireTerminal(params?.terminal);
    if (record.status !== 'running') {
      return {
        content: [{ type: 'text' as const, text: `${record.handle} was already ${record.status}.` }],
        details: { handle: record.handle, status: record.status },
      };
    }
    try {
      await service.kill(record);
    } catch (err) {
      return fail(coreUnavailableHint(err) ?? `kill failed (the terminal may already be gone): ${errText(err)}`);
    }
    return {
      content: [{ type: 'text' as const, text: `stopped ${record.handle}; its log stays at ${record.logPath}.` }],
      details: { handle: record.handle, status: 'stopped', logPath: record.logPath },
    };
  }

  function executeHelp() {
    return {
      content: [{ type: 'text' as const, text: TERMINAL_MANUAL }],
      details: { actions: [...TERMINAL_ACTIONS] },
    };
  }

  scoped.registerTool({
    name: 'terminal',
    label: 'Terminal',
    description: TERMINAL_DESCRIPTION,
    promptSnippet: 'terminal: run a background program or shell line in herdr-core and be told once when it exits.',
    promptGuidelines: [
      'Prefer terminal over bash for anything slow or of unknown duration (builds, test suites, CI, installs, deploys, servers, migrations); keep bash for short commands that finish in seconds.',
      'After run, continue other work or end the turn: never poll status or read to wait for the end.',
      'When a check-in arrives the terminal is still running: look once with read, then keep waiting or kill it — never re-send the command.',
      'Read output with read (mode head/tail, lines 1-400, grep); do not read the whole log file into context.',
      'kill ends the process tree and sends no notice; the log path stays permanent.',
    ],
    parameters: Type.Object({
      action: Type.Optional(Type.Union([
        Type.Literal('run'),
        Type.Literal('read'),
        Type.Literal('status'),
        Type.Literal('list'),
        Type.Literal('kill'),
        Type.Literal('help'),
      ], { description: 'Default run' })),
      command: Type.Optional(Type.String({ description: '[run] Shell line to run under bash -o pipefail (mutually exclusive with argv)' })),
      argv: Type.Optional(Type.Array(Type.String(), { description: '[run] Program and arguments, run without a shell (mutually exclusive with command)' })),
      name: Type.Optional(Type.String({ description: '[run] Short human-readable name; the handle is <name>@<id>' })),
      cwd: Type.Optional(Type.String({ description: '[run] Working directory (default: the session cwd); [list] filter to this directory or below' })),
      env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: '[run] Environment overrides for the child process' })),
      labels: Type.Optional(Type.Record(Type.String(), Type.String(), { description: '[run] Extra metadata labels on the terminal' })),
      timeout_s: Type.Optional(Type.Number({ description: '[run] Check in if still running after this many seconds (default 300, 5-3600)' })),
      blocking: Type.Optional(Type.Boolean({ description: '[run] Whether the exit notice wakes an idle session (default true)' })),
      terminal: Type.Optional(Type.String({ description: '[read|status|kill] Handle <name>@<id>, bare name or pane id as printed by run/list' })),
      mode: Type.Optional(Type.Union([Type.Literal('head'), Type.Literal('tail')], { description: '[read] Read from the start or the end of the log (default tail)' })),
      lines: Type.Optional(Type.Number({ description: '[read] How many lines to return (1-400, default 100)' })),
      grep: Type.Optional(Type.String({ description: '[read] Keep only lines matching this regular expression' })),
    }),
    async execute(_tc: string, params: ToolParams, _sig: AbortSignal | undefined, _upd: unknown, toolCtx: unknown) {
      const action = (typeof params?.action === 'string' ? params.action : 'run') as TerminalAction;
      switch (action) {
        case 'run': return executeRun(params, toolCtx);
        case 'read': return executeRead(params);
        case 'status': return executeStatus(params);
        case 'list': return executeList(params, toolCtx);
        case 'kill': return executeKill(params);
        case 'help': return executeHelp();
        default:
          return fail(`unknown action "${action}" (valid: ${TERMINAL_ACTIONS.join(', ')})`);
      }
    },
  });

  const dispose = (): void => service.dispose();
  scoped.on('session_start', async () => { await service.adopt(); });
  scoped.on('session_shutdown', async () => { dispose(); });
  ctx.effect(() => dispose, 'terminal-watchers');
}
