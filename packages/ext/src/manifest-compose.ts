/**
 * Manifest composition (C7 v2 three-state permissions): role baseline ∪ model suggestion,
 * minus deny rules, with the D82 unknown-tools stance carried through.
 */
import type { PermissionAction, RoleManifest, UnknownToolStance } from './role-manifest.ts';
import type { RuntimeRoleManifest } from './tool-gate.ts';
import { loadRoleConfig, roleFile } from './role-loader.ts';
import { planLevelCeiling, planRoleGraph, type GraphRoot, type RoleGraphRead } from './role-graph.ts';

export interface ManifestSources {
  roleBaseline: readonly string[];
  modelSuggested: readonly string[];
  rulePermissions: Record<string, PermissionAction>;
  /** D82: stance for tools outside the composed set. */
  unknownTools?: UnknownToolStance;
}

/** What composeManifest produces: the runtime manifest minus the identity/section fields. */
export type ComposedManifest = Omit<RuntimeRoleManifest, 'role' | 'version' | 'guidelines' | 'instructions'>;

export class ManifestError extends Error {
  readonly code: 'EMPTY_MANIFEST' | 'INVALID_ROLE_CONFIG';
  constructor(code: 'EMPTY_MANIFEST' | 'INVALID_ROLE_CONFIG', message: string) {
    super(message);
    this.name = 'ManifestError';
    this.code = code;
  }
}

export interface ComposedForRole {
  role: RoleManifest;
  manifest: ComposedManifest;
}

export function composeManifest(sources: ManifestSources): ComposedManifest {
  const baseline = sources.roleBaseline.filter((t): t is string => typeof t === 'string' && t.trim() !== '');
  if (baseline.length === 0) {
    throw new ManifestError(
      'INVALID_ROLE_CONFIG',
      'INVALID_ROLE_CONFIG: baseline tools must not be empty',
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
  // Rule keys outside the candidate set stay in permissions: an allow-stance role keeps its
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

export function composeForRole(
  roleName: string,
  modelSuggested: readonly string[],
  opts?: { loadRole?: typeof loadRoleConfig; loadRoleOpts?: Parameters<typeof loadRoleConfig>[1] },
): ComposedForRole {
  const load = opts?.loadRole ?? loadRoleConfig;
  const role = load(roleName, opts?.loadRoleOpts);
  assertRoleGraph(role, load, opts?.loadRoleOpts);
  const manifest = composeManifest({
    roleBaseline: role.manifest.tools,
    modelSuggested,
    rulePermissions: role.manifest.rules ?? { '*': 'allow' },
    unknownTools: role.manifest.unknownTools,
  });
  return { role, manifest };
}

/**
 * S5: the graph a role's declaration reaches is refused when that role LOADS — the spawn, the switch
 * and the revive all compose through here, so none of them can carry a catalog the files contradict.
 * Only the closure reachable from this role is walked: a bare `composeForRole` never validates the
 * whole catalog, which is why a broken file nobody names still stops nothing.
 */
function assertRoleGraph(
  role: RoleManifest,
  load: typeof loadRoleConfig,
  loadOpts: Parameters<typeof loadRoleConfig>[1],
): void {
  const fileOf = load === loadRoleConfig
    ? (name: string): string | null => roleFile(name, loadOpts)
    : (): string | null => null; // a test-injected loader reads no files, so nothing may claim a path for it
  const graph = planRoleGraph({
    manifest: role,
    file: fileOf(role.name),
    read: (name): RoleGraphRead => {
      try {
        // The file travels WITH the manifest: a fault declared by a role the walk reached must name the
        // layer it came from, because a role name alone resolves in three.
        return { ok: true, manifest: load(name, loadOpts), file: fileOf(name) };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    },
  });
  if (graph.kind === 'error') throw new ManifestError('INVALID_ROLE_CONFIG', graph.message);
}

/** Project a composed profile onto the runtime shape — the one place role-file fields become runtime fields. */
export function toRuntimeManifest(composed: ComposedForRole): RuntimeRoleManifest {
  const { role, manifest } = composed;
  return {
    role: role.name,
    version: role.version,
    tools: manifest.tools,
    permissions: manifest.permissions,
    unknownTools: manifest.unknownTools,
    ...(role.guidelines?.length ? { guidelines: role.guidelines } : {}),
    ...(role.instructions ? { instructions: role.instructions } : {}),
    // S1/S4: the declaration is part of the role the process holds, so a child carries its own edge
    // and a mid-session edit of the file cannot silently change what it may spawn.
    ...(role.manifest.delegate ? { delegate: role.manifest.delegate } : {}),
  };
}

/**
 * S6: the ceiling a spawn derives when the operator set none — measured NOW, from the declaration this
 * process holds (`role`, read live) and from the files a spawn would read at `baseDir`, never from a
 * copy frozen when the process started: a role file edited mid-session, or a switch that moved the
 * manifest, must move the bound with it. The number is absolute, so a middle level adds its own level
 * to the height below it instead of handing its children a ceiling only its own subtree fits under.
 */
export function deriveLevelCeiling(input: {
  /** This process's own composed manifest, or null when the role system is not armed. */
  role: { role: string; delegate?: RuntimeRoleManifest['delegate'] } | null;
  /** This process's level: 1 at a root, the chain's length below it. */
  level: number;
  baseDir: string;
}): number | null {
  const role = input.role;
  if (!role) return null;
  const root: GraphRoot = { name: role.role, manifest: { delegate: role.delegate } };
  const opts = { baseDir: input.baseDir };
  return planLevelCeiling({
    configured: null,
    role: root,
    level: input.level,
    file: roleFile(role.role, opts),
    read: (name) => {
      try {
        return { ok: true, manifest: loadRoleConfig(name, opts), file: roleFile(name, opts) };
      } catch (err) {
        return { ok: false, reason: (err as Error).message.split('\n')[0] || 'its file could not be read' };
      }
    },
  }).ceiling;
}

/**
 * The two role facts a spawn hands its child: the composed manifest it must enforce, and the base
 * `/piher-role` resolves `.piher/agents/` against (the delegating process's checkout, never the
 * child's). One builder for a fresh spawn and a revive, so a revived child enforces the same role
 * the spawn would have given it instead of inheriting the reviving process's.
 */
export function spawnRoleEnv(composed: ComposedForRole, baseDir: string): Record<string, string> {
  return {
    PIHER_ROLE_MANIFEST: JSON.stringify(toRuntimeManifest(composed)),
    PIHER_ROLE_BASE: baseDir,
  };
}
