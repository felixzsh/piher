/**
 * The terminal service plus its notice wiring: one place that turns an exit, a check-in or a blocked
 * report into a durable terminal notice fact through the shared notice service (S2/S18).
 */
import type { CoreClientLike, CoreEnv } from './core-client.ts';
import type { AppSpaces, AppWorkspaces } from './space-placement.ts';
import { HerdrApp } from './worktree-io.ts';
import { createTerminalService, type TerminalService } from './terminal-runtime.ts';
import {
  formatTerminalBlocked,
  formatTerminalCheckIn,
  formatTerminalNotice,
  terminalLogLabel,
  terminalNoticeDetails,
  type TerminalRecord,
} from './terminal-core.ts';
import type { NoticeRow } from './index-notices.ts';
import type { NoticeService } from './notice-service.ts';

export interface TerminalLayerDeps {
  notice: NoticeService;
  client: CoreClientLike;
  env: CoreEnv | null;
  appSpaces?: AppSpaces;
  appWorkspaces?: AppWorkspaces;
  logDir?: string;
  getSessionId?: () => string;
  getCwd?: () => string;
}

function terminalRow(
  record: TerminalRecord,
  key: string,
  outcome: NoticeRow['outcome'],
  body: string | null,
  note: string,
): NoticeRow {
  return {
    id: `${record.handle}#${key}`,
    description: record.command || record.name,
    outcome,
    body,
    note,
    source: 'terminal',
  };
}

function readMoreNote(record: TerminalRecord): string {
  return `log: ${terminalLogLabel(record)} — read a bounded slice with `
    + `terminal {action: "read", terminal: "${record.handle}"}`;
}

export function createTerminalLayer(d: TerminalLayerDeps): TerminalService {
  const app = new HerdrApp();
  const appSpaces = d.appSpaces ?? app;
  const appWorkspaces = d.appWorkspaces ?? app;
  const notice = d.notice;
  return createTerminalService({
    client: d.client,
    env: d.env,
    appSpaces,
    appWorkspaces,
    ...(d.logDir !== undefined ? { logDir: d.logDir } : {}),
    ...(d.getSessionId !== undefined ? { getSessionId: d.getSessionId } : {}),
    ...(d.getCwd !== undefined ? { getCwd: d.getCwd } : {}),
    isTerminalCancelled: (id, startedAt) => notice.isTerminalCancelled(id, startedAt),
    onExit: (record, tail) => {
      if (!record.notify) return;
      const failed = record.status === 'failed'
        || (record.status === 'finished' && (record.exitCode === null || record.exitCode !== 0));
      const wake = record.blocking || failed;
      const body = tail.trim() === '' ? null : tail;
      const key = `exit:${record.id}:${record.startedAt}`;
      notice.publishTerminal({
        kind: 'exit',
        terminalId: record.id,
        startedAt: record.startedAt,
        key,
        content: formatTerminalNotice(record, tail),
        details: terminalNoticeDetails(record, record.endedAt ?? Date.now(), false),
        wake,
        row: terminalRow(record, key, record.status === 'failed' ? 'failed' : 'exited', body, readMoreNote(record)),
      });
    },
    onCheckIn: (record, tail, logBytes) => {
      if (!record.notify) return;
      const now = Date.now();
      const body = tail.trim() === '' ? null : tail;
      const key = `checkin:${record.id}:${record.startedAt}`;
      notice.publishTerminal({
        kind: 'checkin',
        terminalId: record.id,
        startedAt: record.startedAt,
        key,
        content: formatTerminalCheckIn(record, now, tail, logBytes),
        details: terminalNoticeDetails(record, now, true),
        wake: false,
        row: terminalRow(
          record,
          key,
          'check-in',
          body,
          `${readMoreNote(record)} — it was not stopped and keeps running`,
        ),
      });
    },
    onBlocked: (record, status) => {
      if (!record.notify) return;
      const base = `blocked:${record.id}:${record.startedAt}:`;
      const signature = `${status.kind ?? ''}:${status.msg ?? ''}:${status.app ?? ''}`;
      const facts = notice.ledger.terminalEvents().filter((fact) => fact.kind === 'blocked'
        && fact.terminalId === record.id && fact.key.startsWith(base));
      const latest = facts[facts.length - 1];
      if (!status.afterTransition && latest !== undefined) {
        const rest = latest.key.slice(base.length);
        const sep = rest.indexOf(':');
        const latestSignature = sep >= 0 ? rest.slice(sep + 1) : rest;
        if (latestSignature === signature) {
          // The same live report observed again after a reload: reuse its durable fact.
          notice.publishTerminal({
            kind: 'blocked',
            terminalId: record.id,
            startedAt: record.startedAt,
            key: latest.key,
            content: latest.content,
            details: latest.details,
            wake: true,
            ...(latest.row ? { row: latest.row } : {}),
          });
          return;
        }
      }
      let episode = facts.length + 1;
      let key = `${base}${episode}:${signature}`;
      while (notice.ledger.terminalEvents().some((fact) => fact.key === key)) {
        episode += 1;
        key = `${base}${episode}:${signature}`;
      }
      notice.publishTerminal({
        kind: 'blocked',
        terminalId: record.id,
        startedAt: record.startedAt,
        key,
        content: formatTerminalBlocked(record, status),
        details: { ...terminalNoticeDetails(record, Date.now(), false), blocked: true },
        wake: true,
        row: terminalRow(
          record,
          key,
          'blocked',
          null,
          `${readMoreNote(record)}; answer with terminal {action: "send", force: true, terminal: "${record.handle}"} `
            + `or terminal {action: "keys", terminal: "${record.handle}"}, or a person can attach with \`hc attach ${record.id}\``,
        ),
      });
    },
  });
}
