/**
 * Manifest composition (C7 v2 three-state permissions): agent baseline ∪ model suggestion,
 * minus deny rules, with the D82 unknown-tools stance carried through.
 */
import type { PermissionAction, AgentManifest, UnknownToolStance } from './agent-manifest.ts';
import type { RuntimeAgentManifest } from './tool-gate.ts';
import { loadAgentConfig, agentFile } from './agent-loader.ts';
import { planLevelCeiling, planAgentGraph, type GraphRoot, type AgentGraphRead } from './agent-graph.ts';

export interface ManifestSources {
  agentBaseline: readonly string[];
  modelSuggested: readonly string[];
  rulePermissions: Record<string, PermissionAction>;
  /** D82: stance for tools outside the composed set. */
  unknownTools?: UnknownToolStance;
}

/** What composeManifest produces: the runtime manifest minus the identity/section fields. */
export type ComposedManifest = Omit<RuntimeAgentManifest, 'agent' | 'version' | 'guidelines' | 'instructions'>;

export class ManifestError extends Error {
  readonly code: 'EMPTY_MANIFEST' | 'INVALID_AGENT_CONFIG';
  constructor(code: 'EMPTY_MANIFEST' | 'INVALID_AGENT_CONFIG', message: string) {
    super(message);
    this.name = 'ManifestError';
    this.code = code;
  }
}

export interface ComposedForAgent {
  agent: AgentManifest;
  manifest: ComposedManifest;
}

export function composeManifest(sources: ManifestSources): ComposedManifest {
  const baseline = sources.agentBaseline.filter((t): t is string => typeof t === 'string' && t.trim() !== '');
  if (baseline.length === 0) {
    throw new ManifestError(
      'INVALID_AGENT_CONFIG',
      'INVALID_AGENT_CONFIG: baseline tools must not be empty',
    );
  }
  const candidates = new Set<string>([
    ...baseline,
    ...sources.modelSuggested.filter((t): t is string => typeof t === 'string' && t.trim() !== ''),
  ]);
  const rules = sources.rulePermissions ?? {};
  const defaultAction: PermissionAction = rules['*'] ?? 'allow';

  const tools: string[] = [];
  const permissions: Record<string, PermissionAction> = {};
  // Rule keys outside the candidate set stay in permissions: an allow-stance agent keeps its
  // deny rules for tools the model never suggested (D82 excluded families).
  for (const [key, action] of Object.entries(rules)) {
    if (key !== '*') permissions[key] = action;
  }
  for (const tool of candidates) {
    const action = rules[tool] ?? defaultAction;
    permissions[tool] = action;
    if (action !== 'deny') tools.push(tool);
  }

  if (tools.length === 0) {
    throw new ManifestError(
      'EMPTY_MANIFEST',
      `Trimmed manifest is empty (deny-all trap?). Baseline: ${baseline.join(', ') || '(empty)'}; ` +
        `model suggestions: ${sources.modelSuggested.join(', ') || '(none)'}; ` +
        `rules: ${JSON.stringify(rules)}`,
    );
  }

  tools.sort();
  return { tools, permissions, unknownTools: sources.unknownTools ?? 'deny' };
}

export function composeForAgent(
  agentName: string,
  modelSuggested: readonly string[],
  opts?: { loadAgent?: typeof loadAgentConfig; loadAgentOpts?: Parameters<typeof loadAgentConfig>[1] },
): ComposedForAgent {
  const load = opts?.loadAgent ?? loadAgentConfig;
  const agent = load(agentName, opts?.loadAgentOpts);
  assertAgentGraph(agent, load, opts?.loadAgentOpts);
  const manifest = composeManifest({
    agentBaseline: agent.manifest.tools,
    modelSuggested,
    rulePermissions: agent.manifest.rules ?? { '*': 'allow' },
    unknownTools: agent.manifest.unknownTools,
  });
  return { agent, manifest };
}

/**
 * S5: the graph an agent's declaration reaches is refused when that agent LOADS — the spawn, the switch
 * and the revive all compose through here, so none of them can carry a catalog the files contradict.
 * Only the closure reachable from this agent is walked: a bare `composeForAgent` never validates the
 * whole catalog, which is why a broken file nobody names still stops nothing.
 */
function assertAgentGraph(
  agent: AgentManifest,
  load: typeof loadAgentConfig,
  loadOpts: Parameters<typeof loadAgentConfig>[1],
): void {
  const fileOf = load === loadAgentConfig
    ? (name: string): string | null => agentFile(name, loadOpts)
    : (): string | null => null; // a test-injected loader reads no files, so nothing may claim a path for it
  const graph = planAgentGraph({
    manifest: agent,
    file: fileOf(agent.name),
    read: (name): AgentGraphRead => {
      try {
        // The file travels WITH the manifest: a fault declared by an agent the walk reached must name the
        // layer it came from, because an agent name alone resolves in three.
        return { ok: true, manifest: load(name, loadOpts), file: fileOf(name) };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
  });
  if (graph.kind === 'error') throw new ManifestError('INVALID_AGENT_CONFIG', graph.message);
}

/** Project a composed agent manifest onto the runtime shape — the one place agent-file fields become runtime fields. */
export function toRuntimeManifest(composed: ComposedForAgent): RuntimeAgentManifest {
  const { agent, manifest } = composed;
  return {
    agent: agent.name,
    version: agent.version,
    tools: manifest.tools,
    permissions: manifest.permissions,
    unknownTools: manifest.unknownTools,
    ...(agent.guidelines?.length ? { guidelines: agent.guidelines } : {}),
    ...(agent.instructions ? { instructions: agent.instructions } : {}),
    // S1/S4: the declaration is part of the agent the process holds, so a child carries its own edge
    // and a mid-session edit of the file cannot silently change what it may spawn.
    ...(agent.manifest.delegate ? { delegate: agent.manifest.delegate } : {}),
  };
}

/**
 * S6: the ceiling a spawn derives when the operator set none — measured NOW, from the declaration this
 * process holds (`agent`, read live) and from the files a spawn would read at `baseDir`, never from a
 * copy frozen when the process started: an agent file edited mid-session, or a switch that moved the
 * manifest, must move the bound with it. The number is absolute, so a middle level adds its own level
 * to the height below it instead of handing its children a ceiling only its own subtree fits under.
 */
export function deriveLevelCeiling(input: {
  /** This process's own composed manifest, or null when the agent system is not armed. */
  agent: { agent: string; delegate?: RuntimeAgentManifest['delegate'] } | null;
  /** This process's level: 1 at a root, the chain's length below it. */
  level: number;
  baseDir: string;
}): number | null {
  const agent = input.agent;
  if (!agent) return null;
  const root: GraphRoot = { name: agent.agent, manifest: { delegate: agent.delegate } };
  const opts = { baseDir: input.baseDir };
  return planLevelCeiling({
    configured: null,
    agent: root,
    level: input.level,
    file: agentFile(agent.agent, opts),
    read: (name) => {
      try {
        return { ok: true, manifest: loadAgentConfig(name, opts), file: agentFile(name, opts) };
      } catch (err) {
        return { ok: false, reason: (err as Error).message.split('\n')[0] || 'its file could not be read' };
      }
    },
  }).ceiling;
}

/**
 * The two agent facts a spawn hands its child: the composed manifest it must enforce, and the base
 * a spawn resolves `.piher/agents/` against (the delegating process's checkout, never the
 * child's). One builder for a fresh spawn and a revive, so a revived child enforces the same agent
 * the spawn would have given it instead of inheriting the reviving process's.
 */
export function spawnAgentEnv(composed: ComposedForAgent, baseDir: string): Record<string, string> {
  return {
    PIHER_AGENT_MANIFEST: JSON.stringify(toRuntimeManifest(composed)),
    PIHER_AGENT_BASE: baseDir,
  };
}
