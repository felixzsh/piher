/**
 * Agent runtime for the composition root: the process manifest, the mandatory tool gate,
 * the visible-tool intersection and the prompt sections (agent constraints, catalog,
 * report economy). The manifest is fixed when the process starts; there is no
 * mid-session manifest switching.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { composeForAgent, toRuntimeManifest } from './manifest-compose.ts';
import { planActiveTools, planToolGate, type RuntimeAgentManifest } from './tool-gate.ts';
import { catalogEntries, catalogSearchDirs, renderAgentCatalog } from './agent-catalog.ts';
import { REPORT_ECONOMY_SECTION, planReportEconomySection } from './report-economy.ts';

/**
 * WS-D7: the master pane applies its own manifest through the same mandatory chain as
 * subagents. The builtin `master` agent manifest is read directly so a workspace master.json
 * decoy cannot affect self-application; a malformed manifest fails open to no-manifest state.
 */
export function composeMasterRuntime(): RuntimeAgentManifest | null {
  try {
    return toRuntimeManifest(composeForAgent('master', [], { loadAgentOpts: { builtinDirect: true } }));
  } catch (err) {
    console.error(`[piher] master manifest invalid (fail-open): ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export interface AgentRuntimeDeps {
  pi: ExtensionAPI;
  /** Agent-resolution base dir carried by the master at spawn (a worker's own checkout may resolve a different one). */
  agentBase: string;
  initialManifest: RuntimeAgentManifest | null;
  /** S12: this process mounts the master tree (every root, a child whose agent manifest declares `delegate`).
   *  The agent catalog is a spawn surface, so a process without one advertises nothing. */
  mountsMaster: boolean;
  /** `PIHER_SUBAGENT=1`: this process is a piher-spawned child (any agent type, or none), so it carries
   *  the standing report-economy block. The root is nobody's subagent and carries nothing. */
  isSubagent: boolean;
}

export interface AgentRuntime {
  readonly manifest: RuntimeAgentManifest | null;
  /** Re-apply the visible layer after plugins load or a branch navigation resets the active set. */
  applyVisibleTools(): void;
}

export function createAgentRuntime(d: AgentRuntimeDeps): AgentRuntime {
  const { pi, agentBase } = d;
  const manifest = d.initialManifest;
  /** S20 agent catalog: computed once per session; only a session that can spawn gets the menu. */
  let catalog: string | null = null;
  function agentCatalog(): string | null {
    if (!d.mountsMaster || !pi.getAllTools().some((t) => t.name === 'subagent')) return null;
    if (catalog === null) {
      catalog = renderAgentCatalog(catalogEntries({ baseDir: agentBase }), {
        searchDirs: catalogSearchDirs({ baseDir: agentBase }),
      });
    }
    return catalog;
  }

  /**
   * D77 visible layer: hide tools outside the manifest AFTER all plugins load.
   * Intersection semantics prevent clearing everything; a process without a manifest stays full.
   * `setActiveTools` persists as a tool delta (pi 0.86).
   */
  function applyVisibleTools(): void {
    if (!manifest) return;
    try {
      const active = pi.getActiveTools();
      const vis = planActiveTools(manifest.tools, active, {
        unknownTools: manifest.unknownTools,
        permissions: manifest.permissions,
      });
      if (vis && vis.changed) {
        pi.setActiveTools(vis.next);
        console.error(`[piher] D77 visible-layer: agent ${manifest.agent} tools ${active.length} → ${vis.next.length}`);
      }
    } catch {
      /* Best effort visible layer; the mandatory layer remains active. */
    }
  }

  /* Mandatory gate: a tool the manifest does not permit blocks and terminates the batch. */
  pi.on('tool_call', async (event: { toolName?: string }) => {
    if (!manifest) return;
    const tool = typeof event?.toolName === 'string' ? event.toolName : '';
    const gate = planToolGate(tool, manifest);
    if (gate.kind === 'deny') {
      return { block: true, reason: gate.reason, terminate: true };
    }
    return undefined;
  });

  /* Per-agent guidelines and instructions ride the before_agent_start prompt-section diff; writing
   * the same string each turn is a no-op (pi diffs sections), removal cleans up. */
  pi.on('before_agent_start', async (event) => {
    const sections = event.systemPromptOptions?.sections;
    if (!sections) return;
    const m = manifest;
    const blocks: string[] = [];
    if (m?.guidelines?.length) blocks.push(m.guidelines.map((g) => `- ${g}`).join('\n'));
    if (m?.instructions) blocks.push(m.instructions.trim());
    if (m && blocks.length > 0) {
      const text = `Agent "${m.agent}" operating constraints:\n${blocks.join('\n\n')}`;
      if (sections['piher-agent'] !== text) sections['piher-agent'] = text;
    } else {
      delete sections['piher-agent'];
    }
    // Report economy rides its own section: it is piher's standing rule for every child, not an
    // agent constraint, so nothing about the manifest can add or remove it.
    const economy = planReportEconomySection({ isSubagent: d.isSubagent });
    if (economy !== null) {
      if (sections[REPORT_ECONOMY_SECTION] !== economy) sections[REPORT_ECONOMY_SECTION] = economy;
    } else {
      delete sections[REPORT_ECONOMY_SECTION];
    }
    // S20: the menu is a separate section from the agent's own constraints, so neither reads as the other.
    const menu = agentCatalog();
    if (menu === null) {
      delete sections['piher-agents'];
    } else if (sections['piher-agents'] !== menu) {
      sections['piher-agents'] = menu;
    }
  });

  return { manifest, applyVisibleTools };
}
