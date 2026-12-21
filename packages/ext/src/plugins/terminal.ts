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
  DEFAULT_WAIT_S,
  MAX_LOG_LINES,
  TERMINAL_NOTICE_CUSTOM_TYPE,
  clampTimeoutS,
  formatTerminalBlocked,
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

const TERMINAL_ACTIONS = ['run', 'send', 'keys', 'read', 'wait', 'interrupt', 'status', 'list', 'kill', 'help'] as const;
type TerminalAction = (typeof TERMINAL_ACTIONS)[number];

/** Sent with every request; the manual behind `help` carries the detail. */
const TERMINAL_DESCRIPTION = [
  'Terminal in herdr-core: run a program or shell line in the background, drive an interactive program, and be told when it exits.',
  'Actions (default run): run | send | keys | read | wait | interrupt | status | list | kill | help.',
  'run: `command` (shell line under bash -o pipefail) or `argv` (exact program args, no shell), with `name`, `cwd`, `env`, `labels`, `timeout_s`, `blocking`; returns the `<name>@<id>` handle and log path at once.',
  'send pastes `text` and submits (`enter`, `if`, `force`), proving delivery by the core result; keys presses raw `keys`; read returns a bounded log slice (`mode` head|tail) or `mode` screen; wait blocks until `until` exit|idle|output with `output`, or `children` any|all, and `timeout_s`; interrupt presses the stop key and reports the outcome.',
  'The exit notice carries the exit code, elapsed time, last lines and log path; a blocked program wakes you. Never poll or sleep.',
  'status: state, exit code, elapsed, pane and log; list: this session\'s terminals; kill: end the process tree without a notice; help: the manual.',
].join(' ');

/** Returned by `action: "help"`: the reference text kept out of the per-request description. */
const TERMINAL_MANUAL = [
  'terminal manual — `help` returns this: what a call needs beyond the description.',
  '',
  'run — start a program (`argv`, no shell) or shell line (`command`, under bash -o pipefail) as its own core terminal; `name`, `cwd` (default session cwd), `env`, `labels`, `timeout_s` (default 300, 5-3600 check-in, not a timeout), `blocking` (default true: exit notice wakes an idle session). Placement follows cwd; a cwd in no space opens no pane and still runs.',
  '',
  'send — `terminal` plus `text` (not empty); pastes and presses Enter (`enter`, default true; false types raw keys without submitting and cannot be combined with `if`). Optional `if` idle|working gates typing on the program status. `force: true` types even when the program is blocked, to answer its prompt. Reports whether a turn began (`started`), never claiming a bare paste was delivered.',
  '',
  'keys — `terminal` plus `keys` (non-empty names: enter, esc, up, ctrl+c, ...): raw keys for dialogs and TUIs.',
  '',
  'read — `terminal` plus `mode` (screen, head or tail; default tail), `lines` (1-400, default 100), optional `grep` regular expression. screen returns the pane screen (plus history above it) and reports incompleteness for a working full-screen program; head/tail read a bounded log slice and say how many lines match.',
  '',
  'wait — one `terminal`, or `children` (any|all) for the caller\'s children. `until` exit (default), idle or output, with `output` pattern for output; `timeout_s` (default 180) is a check-in that leaves the terminal running. Returns on the condition or reports timeout.',
  '',
  'interrupt — `terminal`: presses the stop key and reports stopped, exited or still_working; the terminal stays alive.',
  '',
  'status — `terminal`: state, exit code, elapsed, pane id, log path and last output. list — this session\'s terminals with state, handle, name, elapsed and log path; optional `cwd` filters below it. kill — `terminal`: ends the process tree, sends no notice, leaves list; log path stays. help — this manual.',
  '',
  'A program reporting blocked yields a notice that wakes you; answer with send (`force: true`) or keys, or leave it to a person with `hc attach <pane>`. Handles are `<name>@<id>`; a bare name or pane id resolves. Another session\'s terminal is never adopted, listed or acted on.',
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
    onBlocked: (record, status) => {
      sendNotice(
        formatTerminalBlocked(record, status),
        { ...terminalNoticeDetails(record, Date.now(), false), blocked: true },
        true,
      );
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
    if (mode !== 'screen' && mode !== 'head' && mode !== 'tail') {
      return fail(`unknown mode "${String(mode)}" (valid: screen, head, tail)`);
    }
    if (mode === 'screen') {
      const requested = typeof params?.lines === 'number' && Number.isFinite(params.lines) ? Math.floor(params.lines) : 100;
      const lines = Math.min(MAX_LOG_LINES, Math.max(1, requested));
      let buffer;
      try {
        buffer = await service.screen(record, lines);
      } catch (err) {
        return fail(coreUnavailableHint(err) ?? `screen read failed: ${errText(err)}`);
      }
      let body = buffer.text;
      let filtered: { total: number; shown: number } | null = null;
      if (typeof params?.grep === 'string' && params.grep.trim() !== '') {
        const slice = readLogSlice(buffer.text, { mode: 'tail', lines, grep: params.grep });
        if (!slice.ok) return fail(slice.error);
        body = slice.text;
        filtered = { total: slice.total, shown: slice.shown };
      }
      const header = `${record.handle} · screen${buffer.complete ? '' : ' · incomplete'} · ${record.logPath}`;
      const incomplete = buffer.complete
        ? null
        : `incomplete: showing only the screen (${buffer.why ?? buffer.how ?? 'not scrollable'}); history is not included.`;
      const shownText = body.trim() === ''
        ? (filtered !== null ? '(no matching screen lines)' : '(empty screen)')
        : body;
      const text = [header, ...(incomplete !== null ? [incomplete] : []), shownText].join('\n');
      return {
        content: [{ type: 'text' as const, text }],
        details: {
          handle: record.handle,
          mode: 'screen',
          complete: buffer.complete,
          how: buffer.how ?? null,
          why: buffer.why ?? null,
          lines,
          ...(filtered !== null ? filtered : {}),
          logPath: record.logPath,
        },
      };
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

  async function executeSend(params: ToolParams) {
    const record = requireTerminal(params?.terminal);
    const text = params?.text;
    if (typeof text !== 'string' || text.trim() === '') return fail('send needs non-empty text');
    if (params?.if !== undefined && params.if !== 'idle' && params.if !== 'working') {
      return fail(`unknown if "${String(params.if)}" (valid: idle, working)`);
    }
    const enter = params?.enter !== false;
    if (!enter && params?.if !== undefined) {
      return fail('send with enter:false cannot combine with if; use keys or leave enter true');
    }
    const force = params?.force === true;
    let report;
    try {
      report = await service.send(record, text, {
        enter,
        ...(force ? { force: true } : {}),
        ...(params?.if === 'idle' || params?.if === 'working' ? { if: params.if } : {}),
      });
    } catch (err) {
      return fail(coreUnavailableHint(err) ?? `send failed: ${errText(err)}`);
    }
    const result = report.result;
    const facts = `started: ${result.started === null ? 'null' : String(result.started)}, status: ${result.status ?? 'null'}, turn: ${result.turn}`;
    let line: string;
    if (report.delivered) {
      const how = result.started === true ? 'a turn began' : `a turn began (turn ${report.previousTurn} -> ${result.turn})`;
      line = `sent to ${record.handle}: ${how} (${facts}).`;
    } else if (!enter) {
      line = `typed into ${record.handle} without Enter: delivery is unproven (${facts}).`;
    } else {
      line = `sent to ${record.handle}, but delivery is unproven: the core did not report a started turn (${facts}); check with read or wait before assuming it arrived.`;
    }
    return {
      content: [{ type: 'text' as const, text: line }],
      details: {
        handle: record.handle,
        delivered: report.delivered,
        started: result.started,
        status: result.status,
        turn: result.turn,
      },
    };
  }

  async function executeKeys(params: ToolParams) {
    const record = requireTerminal(params?.terminal);
    const keys = params?.keys;
    if (!Array.isArray(keys) || keys.length === 0 || keys.some((key) => typeof key !== 'string' || key === '')) {
      return fail('keys must be a non-empty array of key names');
    }
    try {
      await service.keys(record, keys as string[]);
    } catch (err) {
      return fail(coreUnavailableHint(err) ?? `keys failed: ${errText(err)}`);
    }
    return {
      content: [{ type: 'text' as const, text: `pressed ${keys.join(', ')} on ${record.handle}.` }],
      details: { handle: record.handle, keys: [...keys] },
    };
  }

  function formatWait(handle: string, outcome: Awaited<ReturnType<typeof service.wait>>, until: string, output?: string): {
    content: Array<{ type: 'text'; text: string }>;
    details: Record<string, unknown>;
  } {
    const base = {
      handle,
      until,
      ended: outcome.ended,
      reason: outcome.reason,
      status: outcome.status,
      exitCode: outcome.exitCode,
      turn: outcome.turn,
      from: outcome.from,
    };
    if (outcome.reason === 'output') {
      return {
        content: [{ type: 'text', text: `wait on ${handle} matched output "${output ?? ''}" (reason: output).` }],
        details: { ...base, matched: true, timeout: false },
      };
    }
    if (outcome.reason === 'timeout' && !outcome.ended) {
      return {
        content: [{ type: 'text', text: `wait on ${handle} timed out (check-in): the terminal is still running (status: ${outcome.status ?? 'unknown'}).` }],
        details: { ...base, matched: false, timeout: true },
      };
    }
    if (outcome.reason === 'message') {
      const sender = outcome.from === null ? 'a person' : outcome.from;
      return {
        content: [{ type: 'text', text: `wait on ${handle} ended by a message from ${sender} (reason: message); the terminal keeps running.` }],
        details: { ...base, matched: false, timeout: false, message: true },
      };
    }
    if (outcome.reason === 'exit') {
      return {
        content: [{ type: 'text', text: `wait on ${handle} ended: exited with code ${outcome.exitCode ?? 'unknown'}.` }],
        details: { ...base, matched: false, timeout: false },
      };
    }
    const facts = [`reason: ${outcome.reason}`];
    if (outcome.status !== null) facts.push(`status: ${outcome.status}`);
    if (outcome.exitCode !== null) facts.push(`exit code: ${outcome.exitCode}`);
    return {
      content: [{ type: 'text', text: `wait on ${handle} ${outcome.ended ? 'ended' : 'stopped waiting'} (${facts.join(', ')}).` }],
      details: { ...base, matched: false, timeout: false },
    };
  }

  async function executeWait(params: ToolParams) {
    const rawUntil = params?.until;
    if (rawUntil !== undefined && rawUntil !== 'exit' && rawUntil !== 'idle' && rawUntil !== 'output') {
      return fail(`unknown until "${String(rawUntil)}" (valid: exit, idle, output)`);
    }
    if (params?.children !== undefined && params.children !== 'any' && params.children !== 'all') {
      return fail(`unknown children "${String(params.children)}" (valid: any, all)`);
    }
    const timeoutS = clampTimeoutS(
      params?.timeout_s,
      DEFAULT_WAIT_S,
      { ...(policy.minTimeoutS !== undefined ? { min: policy.minTimeoutS } : {}), ...(policy.maxTimeoutS !== undefined ? { max: policy.maxTimeoutS } : {}) },
    );
    const timeoutMs = timeoutS * 1000;
    if (params?.children === 'any' || params?.children === 'all') {
      let outcome;
      try {
        outcome = await service.waitChildren(params.children, timeoutMs);
      } catch (err) {
        return fail(coreUnavailableHint(err) ?? `wait failed: ${errText(err)}`);
      }
      if (outcome.unavailable) {
        const detail = outcome.error !== undefined && outcome.error !== '' ? `: ${outcome.error}` : '';
        return fail(`wait failed: the core could not wait on children${detail}`);
      }
      const timedOut = outcome.reason === 'timeout' && !outcome.ended;
      const lines = [
        timedOut
          ? `children wait (${params.children}) timed out (check-in); children keep running.`
          : outcome.reason === 'message'
            ? `children wait (${params.children}) ended by a message${outcome.from !== null ? ` from ${outcome.from}` : ''} (reason: message); children keep running.`
            : `children wait (${params.children}) ${outcome.ended ? 'ended' : 'stopped waiting'} (reason: ${outcome.reason}${outcome.status !== null ? `, status: ${outcome.status}` : ''}).`,
      ];
      for (const child of outcome.children) {
        const detail = child.exitCode !== null
          ? ` (exit ${child.exitCode})`
          : child.status !== null ? ` (${child.status})` : '';
        lines.push(`- ${child.terminal ?? 'child'}: ${child.reason}${detail}`);
      }
      return {
        content: [{ type: 'text' as const, text: lines.join('\n') }],
        details: {
          children: params.children,
          ended: outcome.ended,
          reason: outcome.reason,
          status: outcome.status,
          exitCode: outcome.exitCode,
          from: outcome.from,
          timeout: timedOut,
          ...(outcome.reason === 'message' ? { message: true } : {}),
          childResults: outcome.children.map((child) => ({
            terminal: child.terminal,
            reason: child.reason,
            status: child.status,
            exitCode: child.exitCode,
          })),
        },
      };
    }
    const record = requireTerminal(params?.terminal);
    const pattern = typeof params?.output === 'string' ? params.output : '';
    const until = rawUntil ?? (pattern.trim() !== '' ? 'output' : 'exit');
    if (until === 'output' && pattern.trim() === '') {
      return fail('wait until output requires a non-empty output pattern');
    }
    let outcome;
    try {
      outcome = await service.wait(record, {
        until,
        ...(until === 'output' ? { output: pattern } : {}),
        timeoutMs,
      });
    } catch (err) {
      return fail(coreUnavailableHint(err) ?? `wait failed: ${errText(err)}`);
    }
    if (outcome.unavailable) {
      const detail = outcome.error !== undefined && outcome.error !== '' ? `: ${outcome.error}` : '';
      return fail(`wait failed: the core could not wait on ${record.handle}${detail}`);
    }
    return formatWait(record.handle, outcome, until, pattern);
  }

  async function executeInterrupt(params: ToolParams) {
    const record = requireTerminal(params?.terminal);
    let outcome;
    try {
      outcome = await service.interrupt(record);
    } catch (err) {
      return fail(coreUnavailableHint(err) ?? `interrupt failed: ${errText(err)}`);
    }
    const line = outcome === 'stopped'
      ? `interrupt stopped ${record.handle}; the terminal is still alive.`
      : outcome === 'exited'
        ? `${record.handle} exited after interrupt.`
        : outcome === 'still_working'
          ? `${record.handle} is still_working after interrupt.`
          : `interrupt on ${record.handle} reported unknown.`;
    return {
      content: [{ type: 'text' as const, text: line }],
      details: { handle: record.handle, outcome, status: record.status },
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
    promptSnippet: 'terminal: run a background program or shell line, drive an interactive one, and be told when it exits.',
    promptGuidelines: [
      'Prefer terminal over bash for anything slow or of unknown duration (builds, test suites, CI, installs, deploys, servers, migrations); keep bash for short commands that finish in seconds.',
      'After run, continue other work or end the turn: never poll status or read to wait for the end.',
      'For an interactive program: wait on an output pattern to be ready, send text only when it is idle, read mode screen to see the pane, interrupt to stop the current job without killing it.',
      'When a check-in arrives the terminal is still running: look once with read, then keep waiting or kill it — never re-send the command.',
      'Read output with read (mode head/tail, lines 1-400, grep); do not read the whole log file into context.',
      'kill ends the process tree and sends no notice; the log path stays permanent.',
    ],
    parameters: Type.Object({
      action: Type.Optional(Type.Union([
        Type.Literal('run'),
        Type.Literal('send'),
        Type.Literal('keys'),
        Type.Literal('read'),
        Type.Literal('wait'),
        Type.Literal('interrupt'),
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
      timeout_s: Type.Optional(Type.Number({ description: '[run|wait] Check in if still running after this many seconds (default 300 for run, 180 for wait)' })),
      blocking: Type.Optional(Type.Boolean({ description: '[run] Whether the exit notice wakes an idle session (default true)' })),
      terminal: Type.Optional(Type.String({ description: '[send|keys|read|wait|interrupt|status|kill] Handle <name>@<id>, bare name or pane id as printed by run/list' })),
      text: Type.Optional(Type.String({ description: '[send] Text to paste into the terminal (must not be empty)' })),
      enter: Type.Optional(Type.Boolean({ description: '[send] Press Enter after pasting (default true)' })),
      force: Type.Optional(Type.Boolean({ description: '[send] Type even when the program is blocked (answer a blocked prompt)' })),
      if: Type.Optional(Type.Union([Type.Literal('idle'), Type.Literal('working')], { description: '[send] Only type if the program status is exactly this' })),
      keys: Type.Optional(Type.Array(Type.String(), { description: '[keys] Raw key names (enter, esc, up, ctrl+c, ...)' })),
      mode: Type.Optional(Type.Union([Type.Literal('screen'), Type.Literal('head'), Type.Literal('tail')], { description: '[read] Screen, or the start or end of the log (default tail)' })),
      lines: Type.Optional(Type.Number({ description: '[read] How many lines to return (1-400, default 100)' })),
      grep: Type.Optional(Type.String({ description: '[read] Keep only lines matching this regular expression' })),
      until: Type.Optional(Type.Union([Type.Literal('exit'), Type.Literal('idle'), Type.Literal('output')], { description: '[wait] Condition to wait for (default exit, or output when output is given)' })),
      output: Type.Optional(Type.String({ description: '[wait] Output pattern to match when until is output' })),
      children: Type.Optional(Type.Union([Type.Literal('any'), Type.Literal('all')], { description: '[wait] Wait on the caller\'s children instead of one terminal' })),
    }),
    async execute(_tc: string, params: ToolParams, _sig: AbortSignal | undefined, _upd: unknown, toolCtx: unknown) {
      const action = (typeof params?.action === 'string' ? params.action : 'run') as TerminalAction;
      switch (action) {
        case 'run': return executeRun(params, toolCtx);
        case 'send': return executeSend(params);
        case 'keys': return executeKeys(params);
        case 'read': return executeRead(params);
        case 'wait': return executeWait(params);
        case 'interrupt': return executeInterrupt(params);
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
