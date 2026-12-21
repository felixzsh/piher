/**
 * TUI renderers for piher's own session custom entries and reminder messages: raw JSON rows bury the
 * one line that matters. Pure string builders plus an ANSI-aware truncator, so no pi-tui import is
 * needed and older pi builds degrade to "no renderer".
 */

import { DELEGATION_CUSTOM_TYPE } from './delegation-core.ts';
import { SETTLEMENT_CUSTOM_TYPE, formatElapsed, type SettlementCard } from './settlement-card.ts';
import { TERMINAL_NOTICE_CUSTOM_TYPE, formatDuration } from './terminal-core.ts';

// Width handling lives in ansi-text.ts so the transcript cards need no pi-tui import.
import { truncateStyled } from './ansi-text.ts';

/** Structural subset of pi's Theme actually used here. */
export interface RenderTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

export interface RenderComponent {
  render(width: number): string[];
  invalidate(): void;
}

type Renderer = (payload: unknown, options: { expanded: boolean }, theme: RenderTheme) => RenderComponent | undefined;

export interface RendererApi {
  registerEntryRenderer?(customType: string, renderer: Renderer): void;
  registerMessageRenderer?(customType: string, renderer: Renderer): void;
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function card(lines: readonly string[]): RenderComponent {
  return {
    render: (width: number) => lines.map((line) => truncateStyled(line, width)),
    invalidate() { /* No cached state. */ },
  };
}

/** First-frame delegation card in the worker's own transcript (RFC rfc-delegation-identity §2.3). */
function delegationLines(data: unknown, theme: RenderTheme, expanded: boolean): string[] {
  const rec = (data ?? {}) as {
    parentPaneId?: unknown;
    parentSessionId?: unknown;
    taskId?: unknown;
    description?: unknown;
    agent?: unknown;
  };
  const parent = typeof rec.parentPaneId === 'string' && rec.parentPaneId ? rec.parentPaneId : '?';
  const head = `${theme.fg('accent', '⟵ delegated')} ${theme.fg('dim', `by master ${parent} · ${clip(String(rec.description ?? ''), 60)}`)}`;
  if (!expanded) return [head];
  const session = typeof rec.parentSessionId === 'string' && rec.parentSessionId ? rec.parentSessionId : '?';
  const agent = typeof rec.agent === 'string' && rec.agent ? rec.agent : '?';
  return [
    head,
    theme.fg('dim', `  task ${typeof rec.taskId === 'string' ? rec.taskId : '?'} · agent ${agent} · parent session ${session}`),
  ];
}

/**
 * Settlement card (S57): the header is what the transcript shows — name, agent, outcome, elapsed —
 * and the notice text it carries is never rewritten. Missing fields degrade to the plain content.
 */
function settlementLines(message: unknown, theme: RenderTheme, expanded: boolean): string[] {
  const rec = (message ?? {}) as { content?: unknown; details?: unknown };
  const details = (rec.details ?? {}) as Partial<SettlementCard>;
  const content = typeof rec.content === 'string' ? rec.content : '';
  if (typeof details.name !== 'string' || details.name === '') {
    return reminderLines(message, theme, 'subagent settled', expanded);
  }
  const outcome = details.outcome === 'failed' || details.outcome === 'closed' ? details.outcome : 'settled';
  const tone = outcome === 'failed' ? 'error' : outcome === 'closed' ? 'warning' : 'success';
  const fields = [
    details.agent ?? 'task',
    outcome,
    typeof details.elapsedMs === 'number' ? formatElapsed(details.elapsedMs) : null,
  ].filter((field): field is string => typeof field === 'string');
  const head = `${theme.fg(tone, theme.bold('subagent'))} ${theme.bold(details.name)} ${theme.fg('dim', `· ${fields.join(' · ')}`)}`;
  if (!expanded) return [head];
  return [head, ...content.split('\n').map((line) => theme.fg('dim', line))];
}

/** Terminal notice: the header is what the transcript shows (outcome, handle, elapsed); the body is
 *  the notice text minus its own headline, so the card never says the same thing twice. */
function terminalNoticeLines(message: unknown, theme: RenderTheme, expanded: boolean): string[] {
  const rec = (message ?? {}) as { content?: unknown; details?: unknown };
  const details = (rec.details ?? {}) as {
    handle?: unknown;
    status?: unknown;
    exitCode?: unknown;
    durationMs?: unknown;
    checkIn?: unknown;
    blocked?: unknown;
  };
  const content = typeof rec.content === 'string' ? rec.content : '';
  const handle = typeof details.handle === 'string' && details.handle ? details.handle : 'terminal';
  const failed = details.status === 'failed'
    || (details.status === 'finished' && details.exitCode !== 0 && details.exitCode !== null);
  const checkIn = details.checkIn === true;
  const blocked = details.blocked === true;
  const icon = checkIn
    ? theme.fg('warning', '⧗')
    : blocked
      ? theme.fg('warning', '!')
      : failed ? theme.fg('error', '✗') : theme.fg('success', '✓');
  const outcome = checkIn
    ? 'still running'
    : blocked
      ? 'blocked'
      : details.status === 'stopped'
        ? 'stopped'
        : failed
          ? `exit ${String(details.exitCode ?? '?')}`
          : 'exit 0';
  const elapsed = typeof details.durationMs === 'number' && details.durationMs >= 0
    ? ` · ${formatDuration(details.durationMs)}`
    : '';
  const head = `${icon} ${theme.fg('accent', theme.bold('terminal'))} ${theme.bold(handle)} ${theme.fg('dim', `· ${outcome}${elapsed}`)}`;
  const body = content.split('\n').slice(1).filter((line) => line.trim() !== '');
  if (body.length === 0) return [head];
  if (expanded) return [head, ...body.map((line) => theme.fg('dim', `  ${line}`))];
  const preview = body.slice(0, 4).map((line) => theme.fg('dim', `  ${clip(line, 110)}`));
  const rest = body.length - preview.length;
  return rest > 0 ? [...preview.length > 0 ? [head, ...preview] : [head], theme.fg('muted', `  … ${rest} more lines`)] : [head, ...preview];
}

/** Reminder custom messages carry the full injected text; restyle without altering it. */
function reminderLines(message: unknown, theme: RenderTheme, label: string, expanded: boolean): string[] {
  const content = typeof (message as { content?: unknown } | undefined)?.content === 'string'
    ? String((message as { content: string }).content)
    : '';
  const firstLine = content.split('\n').find((line) => line.trim().length > 0) ?? label;
  const head = `${theme.fg('warning', `↻ ${label}`)}`;
  if (!expanded) return [head, theme.fg('dim', `  ${clip(firstLine, 110)}`)];
  return [head, ...content.split('\n').map((line) => theme.fg('dim', line))];
}

type LineBuilder = (data: unknown, theme: RenderTheme, expanded: boolean) => string[];

/** Register piher's transcript renderers and return the custom types actually registered, so the
 *  caller can log coverage and tests can assert the degrade path. Each registration is individually
 *  guarded: a pi build without the API must never break tool registration. */
export function installRenderers(pi: unknown): string[] {
  const api = pi as RendererApi;
  const registered: string[] = [];
  const entry = (type: string, build: LineBuilder): void => {
    if (typeof api.registerEntryRenderer !== 'function') return;
    try {
      api.registerEntryRenderer(type, (entryData, options, theme) =>
        card(build((entryData as { data?: unknown } | undefined)?.data, theme, options.expanded)));
      registered.push(type);
    } catch {
      /* Older pi or a conflicting renderer: keep the default rendering. */
    }
  };
  const message = (type: string, build: LineBuilder): void => {
    if (typeof api.registerMessageRenderer !== 'function') return;
    try {
      api.registerMessageRenderer(type, (msg, options, theme) => card(build(msg, theme, options.expanded)));
      registered.push(type);
    } catch {
      /* A throwing renderer must not break message registration. */
    }
  };

  entry(DELEGATION_CUSTOM_TYPE, delegationLines);
  message(SETTLEMENT_CUSTOM_TYPE, (msg, theme, expanded) => settlementLines(msg, theme, expanded));
  message(TERMINAL_NOTICE_CUSTOM_TYPE, (msg, theme, expanded) => terminalNoticeLines(msg, theme, expanded));
  return registered;
}
