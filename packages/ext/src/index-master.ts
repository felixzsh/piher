/** Master-process plugin mount (cordis loader + terminal/subagent), dynamically imported from
 *  the master branch of index.ts only: a worker must never load bootstrap/subagent-poller (C3). */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { Context } from '@deepseek-ai/cordis';
import { PiSurface } from './pi-surface.ts';
import { createCordisApp } from './bootstrap.ts';
import { cordisProvide } from './cordis-services.ts';
import { disposeSessionRoot } from './subagent-poller.ts';
import terminalPlugin from './plugins/terminal.ts';
import subagentPlugin from './plugins/subagent.ts';
import { createTerminalLayer } from './terminal-layer.ts';
import type { NoticeService } from './notice-service.ts';
import type { CoreClientLike, CoreEnv } from './core-client.ts';
import type { SubagentPortBox } from './subagent-core.ts';
import type { RuntimeAgentManifest } from './tool-gate.ts';
import type { SettlementCard } from './settlement-card.ts';
import type { NoticeRow, NoticeWakeInfo } from './index-notices.ts';

export interface MasterPluginMount {
  pi: ExtensionAPI;
  client: CoreClientLike;
  env: CoreEnv | null;
  extPath: string;
  port: SubagentPortBox;
  /** S8: the base a spawn composes its target at and hands the child. */
  getAgentBase: () => string;
  /** S4: this process's own composed manifest — the declaration that authorizes an edge. */
  getSelfManifest: () => RuntimeAgentManifest | null;
  /** `onAccepted` fires only when pi took the message: the one moment a settlement may be recorded as
   *  delivered (a buffered notice is RAM, and a restarted process has to re-deliver it). */
  deliverNotice: (
    content: string,
    paneId?: string,
    card?: SettlementCard | null,
    onAccepted?: () => void,
    row?: NoticeRow,
    wake?: NoticeWakeInfo,
  ) => Promise<void>;
  getSessionId: () => string;
  /** This session's transcript path; the subagent registry is stored beside it. */
  getSessionFile: () => string | null;
  /** The one notice service both tools deliver through (S18). */
  noticeService?: NoticeService;
}

async function loadEntry(
  sessionRoot: Context,
  useLoader: boolean,
  name: string,
  plugin: (ctx: Context) => void,
): Promise<void> {
  if (useLoader) {
    const withLoader = sessionRoot as typeof sessionRoot & {
      loader?: { create: (o: { name: string }) => Promise<unknown> };
    };
    await withLoader.loader?.create({ name });
    return;
  }
  await sessionRoot.plugin(plugin);
}

export async function mountMasterPlugins(m: MasterPluginMount): Promise<void> {
  const cordisApp = await createCordisApp();
  const sessionRoot = cordisApp.root;
  // loader.create re-imports .ts via Node ESM — fails under node_modules (npm:piher
  // strip-types) and misses pi's typebox alias. HMR-only; production uses plugin().
  const useLoader = cordisApp.loaderReady && cordisApp.hmrActive;

  const surface = new PiSurface(m.pi as unknown as object, cordisApp.ledger);
  cordisProvide(sessionRoot, 'piher.surface', surface);
  const terminalService = m.noticeService
    ? createTerminalLayer({
      notice: m.noticeService,
      client: m.client,
      env: m.env,
      getSessionId: m.getSessionId,
    })
    : undefined;
  cordisProvide(sessionRoot, 'piher.terminal-deps', {
    client: m.client,
    env: m.env,
    getSessionId: m.getSessionId,
    ...(m.noticeService ? { notice: m.noticeService } : {}),
    ...(terminalService ? { service: terminalService } : {}),
  });

  await loadEntry(sessionRoot, useLoader, './plugins/terminal.ts', terminalPlugin);

  // Dropped keys fail here: cordisProvide checks the bag against PiherCordisServices (fe99252).
  cordisProvide(sessionRoot, 'piher.subagent-deps', {
    client: m.client,
    env: m.env,
    extPath: m.extPath,
    sessionRoot,
    port: m.port,
    deliverNotice: m.deliverNotice,
    ...(m.noticeService ? { notice: m.noticeService } : {}),
    ...(terminalService ? { terminal: terminalService.control } : {}),
    getSessionId: m.getSessionId,
    getSessionFile: m.getSessionFile,
    getAgentBase: m.getAgentBase,
    getSelfManifest: m.getSelfManifest,
  });
  await loadEntry(sessionRoot, useLoader, './plugins/subagent.ts', subagentPlugin);

  m.pi.on('session_shutdown', () => {
    terminalService?.dispose();
    void disposeSessionRoot(sessionRoot);
  });
}
