/**
 * `terminal`: the first-class pi tool over the terminal layer. This phase carries the background
 * capability: run a program or shell line, read a bounded log, inspect status, list, and kill.
 * Every terminal is one herdr-core terminal; the exit notice arrives once with its
 * code, elapsed time, last lines and permanent log path.
 */
import { Context } from '@deepseek-ai/cordis';
import { Type } from 'typebox';
import { isAbsolute, resolve } from 'node:path';
import { cordisGet } from '../cordis-services.ts';
import {
  CORE_REQUIRED,
  coreUnavailableHint,
  type CoreClientLike,
  type CoreEnv,
  type FileReadResult,
  type FileResult,
} from '../core-client.ts';
import { toolError } from '../tool-error.ts';
import type { AppSpaces, AppWorkspaces } from '../space-placement.ts';
import { HerdrApp } from '../worktree-io.ts';
import { createTerminalService } from '../terminal-runtime.ts';
import {
  openTerminalNoticeLedger,
  terminalNoticeLedgerPath,
  type TerminalNoticeFact,
  type TerminalNoticeKind,
} from '../terminal-ledger.ts';
import {
  DEFAULT_TIMEOUT_S,
  DEFAULT_WAIT_S,
  MAX_LOG_LINES,
  TERMINAL_NOTICE_CUSTOM_TYPE,
  clampTimeoutS,
  formatForeignTerminalListLine,
  formatTerminalBlocked,
  formatTerminalCheckIn,
  formatTerminalListLine,
  formatTerminalNotice,
  formatTerminalStatus,
  listedTerminals,
  readLogSlice,
  terminalLogLabel,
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
  /** The session that owns and adopts terminals; absent means parent lineage only. */
  getSessionId?: () => string;
  /** Checkout the session's notice ledger lives under; default the process cwd. */
  getCwd?: () => string;
}

type ToolParams = Record<string, unknown> | undefined;

const TERMINAL_ACTIONS = ['run', 'send', 'keys', 'read', 'wait', 'interrupt', 'exec', 'file', 'put', 'status', 'list', 'kill', 'rm', 'help'] as const;
type TerminalAction = (typeof TERMINAL_ACTIONS)[number];

/** Sent with every request; the manual behind `help` carries the detail. */
const TERMINAL_DESCRIPTION = [
  'Terminal in herdr-core: background programs, interactive control, and machine hands.',
  'Actions (default run): run | send | keys | read | wait | interrupt | exec | file | put | status | list | kill | rm | help.',
  'run: `command` (bash -o pipefail) or `argv`, with `name`, `cwd`, `machine`, `env`, `labels`, `timeout_s`, `blocking`; returns `<name>@<id>` and log path.',
  'send pastes `text` (`enter`, `if`, `force`); keys presses raw `keys`; read a bounded log (`mode` head|tail) or screen; wait `until` exit|idle|output (`output`, `children`); interrupt the stop key.',
  'exec on a `machine` returns stdout and code with no terminal; file reads/writes/edits via `op`; put sends a local `path` to a terminal on a machine. Local exec/file/put are refused.',
  'The exit notice carries code, elapsed, last lines and log path; blocking:false stores it silently, while blocked or failed runs wake. Never poll or sleep.',
  'status: state, code, pane, log; list: own terminals (all adds other sessions\' live ones, marked, read-only); kill/rm: end/remove, no notice; help: manual.',
].join(' ');

/** Returned by `action: "help"`: the reference text kept out of the per-request description. */
const TERMINAL_MANUAL = [
  'terminal manual — `help` returns this.',
  '',
  'run — program (`argv`, no shell) or shell line (`command`, bash -o pipefail); `name`, `cwd`, `machine` (`machine/t7`; `hc machine ls`), `env`, `labels`, `timeout_s` (default 300, 5-3600 check-in), `blocking` (default true wakes; false stores silently, blocked/failed still wake). Placement follows cwd; no space opens no pane and still runs.',
  '',
  'send — `terminal` + non-empty `text`; pastes/Enter (`enter`; false types raw keys and rejects with `if`). `if` idle|working gates; `force: true` answers a blocked prompt. Reports `started`, never claims an unproven paste.',
  'keys — `terminal` + non-empty `keys` (enter, esc, up, ctrl+c, ...).',
  'read — `terminal`, `mode` screen|head|tail (default tail), `lines` (1-400), `grep`; screen reports incompleteness for a working full-screen program.',
  'wait — `terminal` or `children` any|all; `until` exit|idle|output (`output` pattern); `timeout_s` (default 180) returns a check-in leaving it running.',
  'interrupt — `terminal`: stop key; reports stopped|exited|still_working; stays alive.',
  'exec — `machine` + `argv` (no shell), `cwd`, `env`, `timeout_s` (1-600, default 60): stdout/stderr/code, no terminal. Local refused naming bash.',
  'file — `machine`, `op` read|write|edit, `path`, `cwd`; `offset`/`limit`, `data`, `edits` ({old, new}, found once, all or none). Local refused naming read/write/edit.',
  'put — `terminal` on a machine + local `path`: reports where it landed; local terminal refused.',
  '',
  'status — `terminal`: state, exit, elapsed, machine, pane, log, last output. list — own terminals (`cwd` filters below); `all: true` adds other sessions\' live ones prefixed `[otra sesión]`, read-only, never adopted/notified/acted on; workers never listed. kill — process tree, no notice, leaves list. rm — removes a terminal (stopping a running one), no notice, log stays. help — this manual.',
  '',
  'Blocked yields a notice that wakes; answer by send (`force: true`) or keys, or a person with `hc attach <pane>`. Handles `<name>@<id>`, bare name or id (`machine/t7` remote). Notices are recorded in the session ledger only after pi accepted them, so an unread notice arrives once after reload, compaction or crash.',
].join('\n');

const fail = (msg: string): never => toolError(msg);

function stringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (typeof entry === 'string') out[key] = entry;
    }
  }
  return out;
}

/** `machine` as a trimmed name, or null for local; a non-string argument is refused. */
function machineTarget(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return fail('machine must be a string');
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

function optionalNumber(raw: unknown, name: string, minimum = 0): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number') return fail(`${name} must be at least ${minimum}`);
  if (!Number.isFinite(raw) || raw < minimum) return fail(`${name} must be at least ${minimum}`);
  return Math.floor(raw);
}

function execTimeoutS(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number') return fail('timeout_s must be a positive number');
  if (!Number.isFinite(raw) || raw <= 0) return fail('timeout_s must be a positive number');
  return Math.min(600, Math.max(1, Math.floor(raw)));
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
    sendUserMessage?: (content: string, opts?: { deliverAs?: string; triggerTurn?: boolean }) => void;
  };
  const scoped = surface.forModule(import.meta.url);
  const policy = d.policy ?? {};

  const defaultApp = new HerdrApp();
  const appSpaces = d.appSpaces ?? defaultApp;
  const appWorkspaces = d.appWorkspaces ?? defaultApp;

  const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
  const currentSessionId = (): string => d.getSessionId?.() ?? '';
  const currentCwd = (): string => d.getCwd?.() ?? process.cwd();

  /* ── durable notices: append the fact, then send; cursor only after pi accepted ── */
  const ledger = openTerminalNoticeLedger({
    file: terminalNoticeLedgerPath(currentCwd(), currentSessionId()),
  });
  type NoticeMode = 'steer' | 'followUp';
  let agentActive = false;
  let paused = false;
  let flushing = false;
  const pending: TerminalNoticeFact[] = [];
  const pendingSeqs = new Set<number>();

  function sendFact(fact: TerminalNoticeFact, mode: NoticeMode): boolean {
    try {
      if (typeof pi.sendMessage === 'function') {
        pi.sendMessage(
          { customType: TERMINAL_NOTICE_CUSTOM_TYPE, content: fact.content, display: true, details: fact.details },
          { deliverAs: mode, triggerTurn: fact.wake },
        );
        return true;
      }
      if (typeof pi.sendUserMessage === 'function') {
        // A plain user message cannot store silently: wake rather than lose an unread notice.
        pi.sendUserMessage(fact.content, { deliverAs: mode, triggerTurn: true });
        return true;
      }
      return false;
    } catch {
      // Refused: the fact stays in the ledger and pending, never marked delivered.
      return false;
    }
  }

  async function flushPending(mode: NoticeMode = 'steer'): Promise<void> {
    if (paused || flushing) return;
    flushing = true;
    try {
      while (!paused && pending.length > 0) {
        const fact = pending[0]!;
        if (ledger.isDelivered(fact.seq)) {
          pending.shift();
          pendingSeqs.delete(fact.seq);
          continue;
        }
        if (!sendFact(fact, mode)) break;
        ledger.markDelivered(fact.seq);
        pending.shift();
        pendingSeqs.delete(fact.seq);
      }
    } finally {
      flushing = false;
    }
  }

  function queueFact(fact: TerminalNoticeFact): void {
    if (ledger.isDelivered(fact.seq) || ledger.isFactCancelled(fact)) return;
    if (pendingSeqs.has(fact.seq)) return;
    pendingSeqs.add(fact.seq);
    pending.push(fact);
    if (!agentActive && !paused) void flushPending('steer');
  }

  function publishNotice(input: {
    kind: TerminalNoticeKind;
    terminalId: string;
    startedAt: number;
    key: string;
    content: string;
    details: Record<string, unknown>;
    wake: boolean;
  }): void {
    if (ledger.isTerminalCancelled(input.terminalId, input.startedAt)) return;
    const fact = ledger.append({
      at: Date.now(),
      kind: input.kind,
      key: input.key,
      terminalId: input.terminalId,
      content: input.content,
      details: input.details,
      wake: input.wake,
    });
    queueFact(fact);
  }

  function replayUnread(): void {
    for (const fact of ledger.events()) {
      if (!ledger.isDelivered(fact.seq)) queueFact(fact);
    }
    if (!agentActive && !paused && pending.length > 0) void flushPending('steer');
  }

  function repointLedger(cwd: string): void {
    ledger.repoint(terminalNoticeLedgerPath(cwd, currentSessionId()));
    pending.length = 0;
    pendingSeqs.clear();
  }

  function cancelNoticesFor(record: TerminalRecord): void {
    const terminalId = record.id;
    ledger.cancelTerminal(terminalId, record.startedAt);
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      if (pending[i]!.terminalId !== terminalId) continue;
      pendingSeqs.delete(pending[i]!.seq);
      pending.splice(i, 1);
    }
    const doomed = ledger.events()
      .filter((fact) => fact.terminalId === terminalId && !ledger.isDelivered(fact.seq))
      .map((fact) => fact.seq);
    for (const seq of doomed) ledger.cancel(seq);
  }

  const service = createTerminalService({
    client,
    env,
    appSpaces,
    appWorkspaces,
    ...(d.logDir !== undefined ? { logDir: d.logDir } : {}),
    ...(d.getSessionId !== undefined ? { getSessionId: d.getSessionId } : {}),
    ...(d.getCwd !== undefined ? { getCwd: d.getCwd } : {}),
    isTerminalCancelled: (id, startedAt) => ledger.isTerminalCancelled(id, startedAt),
    onExit: (record, tail) => {
      const failed = record.status === 'failed'
        || (record.status === 'finished' && (record.exitCode === null || record.exitCode !== 0));
      const wake = record.blocking || failed;
      publishNotice({
        kind: 'exit',
        terminalId: record.id,
        startedAt: record.startedAt,
        key: `exit:${record.id}:${record.startedAt}`,
        content: formatTerminalNotice(record, tail),
        details: terminalNoticeDetails(record, record.endedAt ?? Date.now(), false),
        wake,
      });
    },
    onCheckIn: (record, tail, logBytes) => {
      publishNotice({
        kind: 'checkin',
        terminalId: record.id,
        startedAt: record.startedAt,
        key: `checkin:${record.id}:${record.startedAt}`,
        content: formatTerminalCheckIn(record, Date.now(), tail, logBytes),
        details: terminalNoticeDetails(record, Date.now(), true),
        wake: false,
      });
    },
    onBlocked: (record, status) => {
      const base = `blocked:${record.id}:${record.startedAt}:`;
      const signature = `${status.kind ?? ''}:${status.msg ?? ''}:${status.app ?? ''}`;
      const facts = ledger.events().filter((fact) => fact.kind === 'blocked'
        && fact.terminalId === record.id && fact.key.startsWith(base));
      const latest = facts[facts.length - 1];
      if (!status.afterTransition && latest !== undefined) {
        const rest = latest.key.slice(base.length);
        const sep = rest.indexOf(':');
        const latestSignature = sep >= 0 ? rest.slice(sep + 1) : rest;
        if (latestSignature === signature) {
          // The same live report observed again after a reload: reuse its durable fact, not a new one.
          queueFact(latest);
          return;
        }
      }
      let episode = facts.length + 1;
      let key = `${base}${episode}:${signature}`;
      while (ledger.events().some((fact) => fact.key === key)) {
        episode += 1;
        key = `${base}${episode}:${signature}`;
      }
      publishNotice({
        kind: 'blocked',
        terminalId: record.id,
        startedAt: record.startedAt,
        key,
        content: formatTerminalBlocked(record, status),
        details: { ...terminalNoticeDetails(record, Date.now(), false), blocked: true },
        wake: true,
      });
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
    const machine = machineTarget(params?.machine);
    const explicitCwd = typeof params?.cwd === 'string' && params.cwd.trim() !== '' ? params.cwd.trim() : undefined;
    const cwd = explicitCwd ?? (machine === null
      ? (toolCtx as { cwd?: string } | undefined)?.cwd ?? process.cwd()
      : undefined);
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
        ...(cwd !== undefined ? { cwd } : {}),
        ...(machine !== null ? { machine } : {}),
        env: stringRecord(params?.env),
        labels: stringRecord(params?.labels),
        timeoutS,
        blocking,
      });
    } catch (err) {
      return fail(coreUnavailableHint(err) ?? `failed to start the terminal: ${errText(err)}`);
    }
    const text = [
      `terminal ${record.handle} started (pane ${record.id}${record.machine !== null ? ` on ${record.machine}` : ''}).`,
      `log: ${terminalLogLabel(record)}`,
      'You will be told once when it exits (exit code, last lines, log path). Keep working or end your turn.',
      `A check-in arrives after ${record.timeoutS}s if it is still running; the terminal keeps running.`,
    ].join('\n');
    return {
      content: [{ type: 'text' as const, text }],
      details: {
        handle: record.handle,
        paneId: record.id,
        logPath: record.logPath,
        status: 'running',
        timeoutSeconds: record.timeoutS,
        ...(record.machine !== null ? { machine: record.machine } : {}),
      },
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
      const header = `${record.handle} · screen${buffer.complete ? '' : ' · incomplete'} · ${terminalLogLabel(record)}`;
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
          ...(record.machine !== null ? { machine: record.machine } : {}),
        },
      };
    }
    let text: string | null;
    try {
      text = await service.readLog(record, mode);
    } catch (err) {
      return fail(coreUnavailableHint(err) ?? `read failed: ${errText(err)}`);
    }
    if (text === null) {
      return fail(`no log for ${record.handle} at ${terminalLogLabel(record)} (the terminal may have failed to start)`);
    }
    const slice = readLogSlice(text, {
      mode,
      lines: typeof params?.lines === 'number' ? params.lines : 100,
      ...(typeof params?.grep === 'string' ? { grep: params.grep } : {}),
    });
    if (!slice.ok) return fail(slice.error);
    if (slice.total === 0) {
      return {
        content: [{ type: 'text' as const, text: `${record.handle}: no matching lines in ${mode} of ${terminalLogLabel(record)}` }],
        details: {
          handle: record.handle,
          total: 0,
          shown: 0,
          logPath: record.logPath,
          ...(record.machine !== null ? { machine: record.machine } : {}),
        },
      };
    }
    const header = `${record.handle} · ${mode} ${slice.shown}/${slice.total} matching lines · ${terminalLogLabel(record)}`;
    return {
      content: [{ type: 'text' as const, text: `${header}\n${slice.text}` }],
      details: {
        handle: record.handle,
        total: slice.total,
        shown: slice.shown,
        logPath: record.logPath,
        ...(record.machine !== null ? { machine: record.machine } : {}),
      },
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

  async function executeExec(params: ToolParams) {
    if (!client.available || !env) return fail(`terminal: ${CORE_REQUIRED}`);
    const argv = params?.argv;
    if (!Array.isArray(argv) || argv.length === 0 || argv[0] === ''
      || argv.some((entry) => typeof entry !== 'string')) {
      return fail('exec needs a non-empty argv program (no shell)');
    }
    const machine = machineTarget(params?.machine);
    const cwd = typeof params?.cwd === 'string' && params.cwd.trim() !== '' ? params.cwd.trim() : undefined;
    const timeoutS = execTimeoutS(params?.timeout_s);
    let result;
    try {
      result = await service.exec({
        machine,
        argv: argv as string[],
        ...(cwd !== undefined ? { cwd } : {}),
        env: stringRecord(params?.env),
        ...(timeoutS !== undefined ? { timeoutS } : {}),
      });
    } catch (err) {
      return fail(coreUnavailableHint(err) ?? `exec failed: ${errText(err)}`);
    }
    const status = result.code !== null
      ? `exit code ${result.code}`
      : result.signal !== null ? `signal ${result.signal}` : 'no exit code';
    const flags = [
      result.timedOut ? 'timed out' : null,
      result.truncated ? 'output truncated' : null,
    ].filter((part): part is string => part !== null);
    const lines = [`exec on ${machine ?? 'local'}: ${status} · ${result.ms} ms${flags.length > 0 ? ` · ${flags.join(' · ')}` : ''}`];
    if (result.stdout !== '') lines.push(`stdout:\n${result.stdout}`);
    if (result.stderr !== '') lines.push(`stderr:\n${result.stderr}`);
    return {
      content: [{ type: 'text' as const, text: lines.join('\n') }],
      details: {
        machine,
        exitCode: result.code,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr,
        truncated: result.truncated,
        timedOut: result.timedOut,
        ms: result.ms,
      },
    };
  }

  async function executeFile(params: ToolParams) {
    if (!client.available || !env) return fail(`terminal: ${CORE_REQUIRED}`);
    const op = params?.op;
    if (op !== 'read' && op !== 'write' && op !== 'edit') {
      return fail(`file needs op read, write or edit (got "${String(op)}")`);
    }
    const path = typeof params?.path === 'string' ? params.path.trim() : '';
    if (path === '') return fail('file needs a non-empty path');
    const machine = machineTarget(params?.machine);
    const cwd = typeof params?.cwd === 'string' && params.cwd.trim() !== '' ? params.cwd.trim() : undefined;
    if (op === 'read') {
      const offset = optionalNumber(params?.offset, 'offset', 1);
      const limit = optionalNumber(params?.limit, 'limit');
      let result;
      try {
        result = await service.file({
          op: 'read',
          machine,
          path,
          ...(cwd !== undefined ? { cwd } : {}),
          ...(offset !== undefined ? { offset } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
      } catch (err) {
        return fail(coreUnavailableHint(err) ?? `file failed: ${errText(err)}`);
      }
      const read = result as FileReadResult;
      return {
        content: [{ type: 'text' as const, text: read.text }],
        details: {
          op: 'read',
          machine,
          path,
          first: read.first,
          last: read.last,
          lines: read.lines,
        },
      };
    }
    if (op === 'write') {
      const data = params?.data;
      if (typeof data !== 'string') return fail('file write needs data as a string (empty writes an empty file)');
      let result;
      try {
        result = await service.file({
          op: 'write',
          machine,
          path,
          ...(cwd !== undefined ? { cwd } : {}),
          data,
        });
      } catch (err) {
        return fail(coreUnavailableHint(err) ?? `file failed: ${errText(err)}`);
      }
      const written = result as FileResult;
      const landed = written.path !== '' ? written.path : path;
      return {
        content: [{ type: 'text' as const, text: `wrote ${written.bytes} bytes to ${landed} on ${machine ?? 'local'}` }],
        details: { op: 'write', machine, path: landed, bytes: written.bytes },
      };
    }
    const rawEdits = params?.edits;
    if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
      return fail('file edit needs a non-empty edits array of {old, new}');
    }
    const edits: Array<{ old: string; new: string }> = [];
    for (const entry of rawEdits) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        return fail('each edit needs string old and new');
      }
      const record = entry as Record<string, unknown>;
      if (typeof record.old !== 'string' || typeof record.new !== 'string') {
        return fail('each edit needs string old and new');
      }
      edits.push({ old: record.old, new: record.new });
    }
    let result;
    try {
      result = await service.file({
        op: 'edit',
        machine,
        path,
        ...(cwd !== undefined ? { cwd } : {}),
        edits,
      });
    } catch (err) {
      return fail(coreUnavailableHint(err) ?? `file failed: ${errText(err)}`);
    }
    const edited = result as FileResult;
    const landed = edited.path !== '' ? edited.path : path;
    return {
      content: [{ type: 'text' as const, text: `edited ${landed} on ${machine ?? 'local'} (${edited.bytes} bytes)` }],
      details: { op: 'edit', machine, path: landed, bytes: edited.bytes },
    };
  }

  async function executePut(params: ToolParams, toolCtx: unknown) {
    if (!client.available || !env) return fail(`terminal: ${CORE_REQUIRED}`);
    const record = requireTerminal(params?.terminal);
    const rawPath = typeof params?.path === 'string' ? params.path.trim() : '';
    if (rawPath === '') return fail('put needs a non-empty local path');
    const sessionCwd = (toolCtx as { cwd?: string } | undefined)?.cwd ?? process.cwd();
    const localPath = isAbsolute(rawPath) ? rawPath : resolve(sessionCwd, rawPath);
    let result;
    try {
      result = await service.put(record, localPath);
    } catch (err) {
      return fail(coreUnavailableHint(err) ?? `put failed: ${errText(err)}`);
    }
    const where = record.machine ?? 'machine';
    return {
      content: [{ type: 'text' as const, text: `sent ${result.bytes} bytes to ${record.handle} on ${where}: landed at ${result.path}` }],
      details: { handle: record.handle, machine: record.machine, path: result.path, bytes: result.bytes },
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
    const foreign = params?.all === true
      ? listedTerminals(await service.listForeign(), { cwd: root })
      : [];
    if (rows.length === 0 && foreign.length === 0) {
      return {
        content: [{ type: 'text' as const, text: 'No terminals in this session.' }],
        details: { count: 0 },
      };
    }
    const now = Date.now();
    const sessionCwd = (toolCtx as { cwd?: string } | undefined)?.cwd ?? process.cwd();
    const lines = [
      ...rows.map((record) => formatTerminalListLine(record, now, sessionCwd)),
      ...foreign.map((record) => formatForeignTerminalListLine(record, now, sessionCwd)),
    ];
    return {
      content: [{ type: 'text' as const, text: lines.join('\n') }],
      details: { count: rows.length + foreign.length, ...(foreign.length > 0 ? { foreign: foreign.length } : {}) },
    };
  }

  async function executeKill(params: ToolParams) {
    const record = requireTerminal(params?.terminal);
    cancelNoticesFor(record);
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

  async function executeRm(params: ToolParams) {
    const record = requireTerminal(params?.terminal);
    cancelNoticesFor(record);
    try {
      await service.remove(record);
    } catch (err) {
      return fail(coreUnavailableHint(err) ?? `rm failed: ${errText(err)}`);
    }
    return {
      content: [{ type: 'text' as const, text: `removed ${record.handle}; its log stays at ${terminalLogLabel(record)}.` }],
      details: { handle: record.handle, status: 'removed', logPath: record.logPath },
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
      'On another machine name `machine`: run addresses it `machine/t7`; exec/file/put are machine-only, while local commands and files stay with bash/read/write/edit.',
    ],
    parameters: Type.Object({
      action: Type.Optional(Type.Union([
        Type.Literal('run'),
        Type.Literal('send'),
        Type.Literal('keys'),
        Type.Literal('read'),
        Type.Literal('wait'),
        Type.Literal('interrupt'),
        Type.Literal('exec'),
        Type.Literal('file'),
        Type.Literal('put'),
        Type.Literal('status'),
        Type.Literal('list'),
        Type.Literal('kill'),
        Type.Literal('rm'),
        Type.Literal('help'),
      ], { description: 'Default run' })),
      command: Type.Optional(Type.String({ description: '[run] Shell line to run under bash -o pipefail (mutually exclusive with argv)' })),
      argv: Type.Optional(Type.Array(Type.String(), { description: '[run|exec] Program and arguments, run without a shell ([run] mutually exclusive with command)' })),
      name: Type.Optional(Type.String({ description: '[run] Short human-readable name; the handle is <name>@<id>' })),
      cwd: Type.Optional(Type.String({ description: '[run|exec|file] Working directory (default: session cwd for run, core/machine default otherwise); [list] filter to this directory or below' })),
      machine: Type.Optional(Type.String({ description: '[run|exec|file] Target machine name (see `hc machine ls`); local is the default for run, exec and file require one' })),
      env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: '[run|exec] Environment overrides for the child process' })),
      labels: Type.Optional(Type.Record(Type.String(), Type.String(), { description: '[run] Extra metadata labels on the terminal' })),
      timeout_s: Type.Optional(Type.Number({ description: '[run|wait|exec] Check in after this many seconds for run/wait; timeout for exec (default 60, max 600)' })),
      blocking: Type.Optional(Type.Boolean({ description: '[run] Whether the exit notice wakes an idle session (default true)' })),
      terminal: Type.Optional(Type.String({ description: '[send|keys|read|wait|interrupt|status|kill|rm|put] Handle <name>@<id> or remote address machine/t7 as printed by run/list' })),
      all: Type.Optional(Type.Boolean({ description: '[list] Include other sessions\' live terminals, marked [otra sesión] and read-only' })),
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
      op: Type.Optional(Type.Union([Type.Literal('read'), Type.Literal('write'), Type.Literal('edit')], { description: '[file] Operation on a machine file: read, write or edit' })),
      path: Type.Optional(Type.String({ description: '[file|put] File path: remote file on the machine for file, local file to send for put' })),
      offset: Type.Optional(Type.Number({ description: '[file] First line to return when reading (1-based)' })),
      limit: Type.Optional(Type.Number({ description: '[file] Maximum lines to return when reading' })),
      data: Type.Optional(Type.String({ description: '[file] New content for write (empty writes an empty file)' })),
      edits: Type.Optional(Type.Array(Type.Object({ old: Type.String(), new: Type.String() }), { description: '[file] Replacements for edit: exact old text found once, all or none' })),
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
        case 'exec': return executeExec(params);
        case 'file': return executeFile(params);
        case 'put': return executePut(params, toolCtx);
        case 'status': return executeStatus(params);
        case 'list': return executeList(params, toolCtx);
        case 'kill': return executeKill(params);
        case 'rm': return executeRm(params);
        case 'help': return executeHelp();
        default:
          return fail(`unknown action "${action}" (valid: ${TERMINAL_ACTIONS.join(', ')})`);
      }
    },
  });

  const dispose = (): void => service.dispose();
  const startSession = async (eventCtx: unknown): Promise<void> => {
    const ctxCwd = (eventCtx as { cwd?: string } | undefined)?.cwd;
    repointLedger(typeof ctxCwd === 'string' && ctxCwd !== '' ? ctxCwd : currentCwd());
    await service.adopt();
    replayUnread();
  };
  scoped.on('session_start', async (_event: unknown, eventCtx: unknown) => { await startSession(eventCtx); });
  scoped.on('session_tree', async (_event: unknown, eventCtx: unknown) => { await startSession(eventCtx); });
  scoped.on('before_agent_start', async () => { agentActive = true; });
  scoped.on('turn_start', async () => { agentActive = true; });
  scoped.on('turn_end', async () => { await flushPending('steer'); });
  scoped.on('agent_settled', async () => { agentActive = false; await flushPending('followUp'); });
  scoped.on('session_before_compact', async () => { paused = true; });
  scoped.on('session_compact', async () => {
    paused = false;
    if (!agentActive) await flushPending('followUp');
  });
  scoped.on('session_compact_failed', async () => {
    paused = false;
    await flushPending('followUp');
  });
  scoped.on('session_shutdown', async () => { dispose(); });
  ctx.effect(() => dispose, 'terminal-watchers');
}
