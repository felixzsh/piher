/**
 * Role runtime for the composition root: manifest state, mid-session switching,
 * the mandatory tool gate, `/piher-role`, and branch replay.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { composeForRole, toRuntimeManifest } from './manifest-compose.ts';
import type { DelegateDeclaration, RoleManifest } from './role-manifest.ts';
import { planActiveTools, planToolGate, type RuntimeRoleManifest } from './tool-gate.ts';
import {
  initialRoleState,
  latestRoleManifestRecord,
  manifestFromRecord,
  planMountSwitch,
  planReplayAdoption,
  planReplayedManifest,
  planRoleSwitch,
  planSwitchActiveTools,
  planSwitchMenu,
  roleRecordDiffers,
  type RoleState,
} from './role-state.ts';
import { RESERVED_ROLE_NAMES, listRoleNames, loadRoleConfig, roleFile, roleLayers } from './role-loader.ts';
import { catalogEntries, catalogSearchDirs, renderRoleCatalog } from './role-catalog.ts';
import { describeCatalogDepth, planCatalogDepth, planLevelCeiling, type LevelCeiling, type RoleGraphRead } from './role-graph.ts';
import { ROLE_MANIFEST_CUSTOM_TYPE } from './renderers.ts';

/**
 * WS-D7: the master pane applies its own manifest through the same mandatory chain as
 * subagents. The builtin `master` role is read directly so a workspace master.json decoy
 * cannot affect self-application; a malformed manifest fails open to no-role state.
 */
export function composeMasterRuntime(): RuntimeRoleManifest | null {
  try {
    return toRuntimeManifest(composeForRole('master', [], { loadRoleOpts: { builtinDirect: true } }));
  } catch (err) {
    console.error(`[piher] master manifest invalid (fail-open): ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * S6: the level ceiling this process enforces. The operator's number wins; a root otherwise measures the
 * height of its own written graph, and gets NO bound when anything reachable declares `delegate: {}`
 * (that height would be 1, and reading it as a ceiling would forbid what the open key exists to allow).
 * A child never derives one: its parent resolved the absolute level once and handed the number down,
 * so an unset value in a child's environment means the tree it belongs to has no bound.
 */
export function resolveLevelCeiling(input: {
  /** The operator's number (`PIHER_MAX_LEVEL`), or null when it is unset. */
  configured: number | null;
  /** A child inherits the resolved number; deriving one from its own height would bound nothing. */
  isSubagent: boolean;
  /** The role this process runs, or null when the role system is not armed. */
  role: string | null;
  roleBase: string;
}): LevelCeiling {
  if (input.configured !== null) return { ceiling: input.configured, source: 'operator' };
  if (input.isSubagent || input.role === null) return { ceiling: null, source: 'none' };
  const opts = { baseDir: input.roleBase, ...(RESERVED_ROLE_NAMES.includes(input.role) ? { builtinDirect: true } : {}) };
  let manifest: RoleManifest;
  try {
    manifest = loadRoleConfig(input.role, opts);
  } catch {
    // A role nobody can read is refused where it loads; nothing here may invent a bound from it.
    return { ceiling: null, source: 'none' };
  }
  return planLevelCeiling({
    configured: null,
    manifest,
    file: roleFile(input.role, opts),
    read: (name) => {
      try {
        return { ok: true, manifest: loadRoleConfig(name, opts), file: roleFile(name, opts) };
      } catch (err) {
        return { ok: false, reason: (err as Error).message.split('\n')[0] ?? 'its file could not be read' };
      }
    },
  });
}

export interface RoleRuntimeDeps {
  pi: ExtensionAPI;
  /** Role-resolution base dir carried by the master at spawn (a worker's own checkout may resolve a different one). */
  roleBase: string;
  initialManifest: RuntimeRoleManifest | null;
  /** S12: this process mounts the master tree (every root, a child whose role declares `delegate`).
   *  The role catalog is a spawn surface, so a process without one advertises nothing. */
  mountsMaster: boolean;
}

export interface RoleRuntime {
  readonly state: RoleState;
  /** Replay the branch-point role record and re-anchor side effects (D77 visible layer). */
  syncFromBranch(ctx: unknown): void;
  /** Mid-session switch from `/piher-role`: the human typing in the pane is the final authority (Q2/S22). */
  applyRoleSwitch(roleName: string): Promise<{ ok: boolean; message: string }>;
}

export function createRoleRuntime(d: RoleRuntimeDeps): RoleRuntime {
  const { pi, roleBase } = d;
  const roleState = initialRoleState(d.initialManifest);
  /**
   * S20 role catalog: computed once per session, dropped on a role switch so a role file written
   * mid-session reaches the next prompt. Only a session that can actually spawn gets the menu.
   */
  let catalog: string | null = null;
  function roleCatalog(): string | null {
    if (!d.mountsMaster || !pi.getAllTools().some((t) => t.name === 'subagent')) return null;
    if (catalog === null) {
      catalog = renderRoleCatalog(catalogEntries({ baseDir: roleBase }), {
        searchDirs: catalogSearchDirs({ baseDir: roleBase }),
      });
    }
    return catalog;
  }
  /**
   * Read one role at this process's base, through the same composition a spawn and a switch use — so
   * the menu, the switch guard, the replay guard and the depth line all answer with what the switch
   * would actually accept, and none can disagree with another about what a role declares. A role that
   * cannot be composed here (an unreadable file, a refused graph, an empty manifest) answers with the
   * reader's own message, which is what a person needs to fix it.
   */
  function inspectRole(name: string): {
    declared: DelegateDeclaration | undefined;
    problem: string | null;
    manifest: RoleManifest | null;
    source: string;
  } {
    const opts = { baseDir: roleBase, ...(RESERVED_ROLE_NAMES.includes(name) ? { builtinDirect: true } : {}) };
    const file = roleFile(name, opts);
    const source = file ?? `searched ${roleLayers({ baseDir: roleBase }).map((l) => `${l.dir}/${name}.json`).join(', ')}`;
    try {
      const { role } = composeForRole(name, [], { loadRoleOpts: opts });
      return { declared: role.manifest.delegate, problem: null, manifest: role, source };
    } catch (err) {
      return {
        declared: undefined,
        problem: (err as Error).message.split('\n')[0] || 'its file could not be read',
        manifest: null,
        source,
      };
    }
  }
  /** S6: the depth this catalog declares, measured from its files on the call that asks — the number
   *  a person reads before anything spawns, never a constant in the code. */
  function catalogDepthLine(names: readonly string[]): string {
    return describeCatalogDepth(planCatalogDepth(names, (name): RoleGraphRead => {
      const inspected = inspectRole(name);
      return inspected.manifest
        ? { ok: true, manifest: inspected.manifest, file: inspected.source }
        : { ok: false, reason: inspected.problem ?? 'its file could not be read' };
    }));
  }

  /**
   * Same-origin sync (RFC docs/rfc-pi-0.86-dynamic-tools.md §4.3): reconcile roleState against the CURRENT
   * branch point on session_start (resume) and session_tree — pi's tool deltas revert the loadout at the
   * branch point, so the gate manifest must follow or it would keep the post-switch tools. Replay only
   * when the last record names a DIFFERENT role (name equality tolerates on-disk drift and keeps the env
   * value authoritative on resume); the anchor entry is written only on change so resume replay still
   * works.
   *
   *  S1/S2/S10: the replay is a role switch by another name, so the mount guard applies to it
   *  too — a record naming a role that contradicts the mount is NOT adopted, and the refusal is
   *  stated once rather than swallowed. S4: a record written before the declaration travelled is
   *  repaired from the role's own file, once, so this process never mounts a tree it cannot spawn
   *  from while blaming a file that declares the key. */
  let lastReplayRefusal: string | null = null;
  let lastReplayRepair: string | null = null;
  function syncFromBranch(ctx: unknown): void {
    if (!roleState.manifest) return;
    try {
      const branchEntries =
        (ctx as { sessionManager?: { getBranch?: () => readonly unknown[] } }).sessionManager?.getBranch?.() ?? [];
      const record = latestRoleManifestRecord(branchEntries);
      if (record && record.role !== roleState.manifest.role) {
        const inspected = inspectRole(record.role);
        const adoption = planReplayAdoption({
          mountsMaster: d.mountsMaster,
          recordRole: record.role,
          recordDeclares: inspected.problem === null ? inspected.declared !== undefined : null,
        });
        if (adoption.adopt === false) {
          if (adoption.reason !== lastReplayRefusal) console.error(`[piher] ${adoption.reason}`);
          lastReplayRefusal = adoption.reason;
        } else {
          lastReplayRefusal = null;
          const replayed = planReplayedManifest({
            mountsMaster: d.mountsMaster,
            replayed: manifestFromRecord(record),
            declared: inspected.declared,
            source: inspected.source,
          });
          if (replayed.repaired !== null && replayed.repaired !== lastReplayRepair) {
            console.error(`[piher] ${replayed.repaired}`);
          }
          lastReplayRepair = replayed.repaired;
          roleState.manifest = replayed.manifest;
          roleState.origin = record.origin === 'switch' ? 'switch' : 'env';
          roleState.switchedBy = record.switchedBy ?? null;
          roleState.switchedAt = record.ts ?? null;
          console.error(`[piher] role replay: ${record.role} (origin ${record.origin ?? 'env'}, switchedBy ${record.switchedBy ?? '?'})`);
        }
      }
      if (roleRecordDiffers(record, roleState)) {
        const m = roleState.manifest;
        pi.appendEntry(ROLE_MANIFEST_CUSTOM_TYPE, {
          version: 1,
          role: m.role,
          manifestVersion: m.version,
          tools: m.tools,
          permissions: m.permissions,
          unknownTools: m.unknownTools ?? 'deny',
          ...(m.guidelines?.length ? { guidelines: m.guidelines } : {}),
          ...(m.delegate ? { delegate: m.delegate } : {}),
          ...(roleState.origin === 'switch'
            ? { origin: 'switch' as const, switchedBy: roleState.switchedBy ?? undefined }
            : {}),
          ts: Date.now(),
        });
      }
    } catch {
      /* Best effort recording; the mandatory layer does not depend on the session log. */
    }
    // D77 visible layer: hide tools outside the manifest AFTER all plugins load.
    // Intersection semantics prevent clearing everything; master without a
    // manifest stays full. setActiveTools persists as a tool delta (pi 0.86).
    try {
      const active = pi.getActiveTools();
      const vis = planActiveTools(roleState.manifest.tools, active, {
        unknownTools: roleState.manifest.unknownTools,
        permissions: roleState.manifest.permissions,
      });
      if (vis && vis.changed) {
        pi.setActiveTools(vis.next);
        console.error(`[piher] D77 visible-layer: role ${roleState.manifest.role} tools ${active.length} → ${vis.next.length}`);
      }
    } catch {
      /* Best effort visible layer; the mandatory layer remains active. */
    }
  }

  async function applyRoleSwitch(roleName: string): Promise<{ ok: boolean; message: string }> {
    const current = roleState.manifest;
    if (!current) {
      return { ok: false, message: 'Error: role system not armed (no manifest; bare pi sessions cannot switch roles)' };
    }
    const name = roleName.trim();
    if (name === '') return { ok: false, message: 'Error: role name is required (see /piher-role with no argument)' };
    if (name === current.role) return { ok: true, message: `role is already ${name}` };
    let next: RuntimeRoleManifest;
    let mounted: boolean;
    try {
      // Resolve against the spawn-inherited base, matching the initial manifest composition.
      const composed = composeForRole(name, [], { loadRoleOpts: { baseDir: roleBase } });
      next = toRuntimeManifest(composed);
      mounted = composed.role.manifest.delegate !== undefined;
    } catch (err) {
      return { ok: false, message: `Error: role "${name}" unavailable: ${(err as Error).message}` };
    }
    // S1/S2/S10: the mount is a fact of the process, not of the manifest, so a switch that
    // contradicts it is refused instead of leaving a tree nobody's manifest accounts for.
    const mount = planMountSwitch({
      mountsMaster: d.mountsMaster,
      targetRole: name,
      targetDeclares: mounted,
    });
    if (mount.ok === false) return { ok: false, message: `Error: ${mount.reason}` };
    const plan = planRoleSwitch(current.tools, next.tools);
    // Universe = ALL registered tools: a switch may re-admit tools an earlier
    // prune removed, which intersection semantics would lose.
    const registered = pi.getAllTools().map((t) => t.name);
    const nextActive = planSwitchActiveTools(next.tools, registered, {
      unknownTools: next.unknownTools,
      permissions: next.permissions,
    });
    pi.setActiveTools(nextActive);
    roleState.manifest = next;
    catalog = null; // A switch is the recompute point for the role menu (S20).
    roleState.origin = 'switch';
    roleState.switchedBy = 'human';
    roleState.switchedAt = Date.now();
    try {
      pi.appendEntry(ROLE_MANIFEST_CUSTOM_TYPE, {
        version: 1,
        role: next.role,
        manifestVersion: next.version,
        tools: next.tools,
        permissions: next.permissions,
        unknownTools: next.unknownTools ?? 'deny',
        ...(next.guidelines?.length ? { guidelines: next.guidelines } : {}),
        ...(next.delegate ? { delegate: next.delegate } : {}),
        origin: 'switch' as const,
        switchedBy: 'human',
        ts: Date.now(),
      });
    } catch {
    }
    const diff = [
      plan.added.length ? `+${plan.added.join(', ')}` : null,
      plan.removed.length ? `-${plan.removed.join(', ')}` : null,
    ]
      .filter(Boolean)
      .join(' ');
    return {
      ok: true,
      message: `role ${current.role} → ${next.role}${diff ? ` (${diff})` : ''}; active tools: ${nextActive.length}`,
    };
  }

  /* Mandatory gate: a tool the manifest does not permit blocks and terminates the batch. */
  pi.on('tool_call', async (event: { toolName?: string }) => {
    const manifest = roleState.manifest;
    if (!manifest) return;
    const tool = typeof event?.toolName === 'string' ? event.toolName : '';
    const gate = planToolGate(tool, manifest);
    if (gate.kind === 'deny') {
      return { block: true, reason: gate.reason, terminate: true };
    }
    return undefined;
  });

  pi.registerCommand('piher-role', {
    description:
      'Show the current role + available role names, or switch: /piher-role <name> (widening beyond the current toolset asks for confirmation)',
    handler: async (args: unknown, ctx: unknown) => {
      const ui = (ctx as { ui?: { notify?: (t: string, l?: string) => void; confirm?: (t: string, m: string) => Promise<boolean> } }).ui;
      const notify = (text: string, level: 'info' | 'error') => ui?.notify?.(text, level) ?? console.error(text);
      const current = roleState.manifest;
      if (!current) {
        notify('Role system not armed (no manifest).', 'error');
        return;
      }
      const name = typeof args === 'string' ? args.trim() : '';
      if (name === '') {
        const names = new Set<string>(RESERVED_ROLE_NAMES);
        for (const n of listRoleNames(roleBase)) names.add(n);
        const all = [...names].sort();
        // S1/S2/S10: the menu offers exactly what the guard accepts. A name this process could not
        // switch into is not advertised, and every one left out carries the reason a person needs:
        // a declaration that disagrees with this mount, or a file that cannot be used at all.
        const menu = planSwitchMenu({
          mountsMaster: d.mountsMaster,
          names: all,
          inspect: (n) => {
            const inspected = inspectRole(n);
            return {
              declares: inspected.problem === null ? inspected.declared !== undefined : null,
              problem: inspected.problem,
            };
          },
        });
        // S6: the depth the catalog declares, measured from its files right here — only a process that
        // can spawn has a use for it, and only here can it be read before anything spawns.
        const depth = d.mountsMaster ? `\n${catalogDepthLine(all)}` : '';
        const hiddenLine = menu.hidden.length > 0
          ? `\nHidden (${menu.hidden.length}): ${menu.hidden.map((h) => `${h.name} — ${h.reason}`).join('; ')}`
          : '';
        notify(
          `Current role: ${current.role} (origin: ${roleState.origin}). Available: `
          + `${menu.available.join(', ') || '(none)'}`
          + hiddenLine
          + depth,
          'info',
        );
        return;
      }
      try {
        const composed = composeForRole(name, [], { loadRoleOpts: { baseDir: roleBase } });
        const preview = toRuntimeManifest(composed);
        // The mount is fixed at start: say so before asking about tools the switch can never grant.
        const mount = planMountSwitch({
          mountsMaster: d.mountsMaster,
          targetRole: name,
          targetDeclares: composed.role.manifest.delegate !== undefined,
        });
        if (mount.ok === false) {
          notify(`Error: ${mount.reason}`, 'error');
          return;
        }
        const plan = planRoleSwitch(current.tools, preview.tools);
        // Q2: humans may widen after confirm — the human is the final authority in the pane.
        if (plan.widening && ui?.confirm) {
          const okToWiden = await ui.confirm(
            'Widen role toolset',
            `Role "${name}" adds tools beyond the current set (${plan.added.join(', ')}). Switch anyway?`,
          );
          if (!okToWiden) {
            notify('Role switch cancelled.', 'info');
            return;
          }
        }
      } catch (err) {
        notify(`Error: role "${name}" unavailable: ${(err as Error).message}`, 'error');
        return;
      }
      const res = await applyRoleSwitch(name);
      notify(res.message, res.ok ? 'info' : 'error');
    },
  });

  /* Per-role guidelines and instructions ride the before_agent_start prompt-section diff; writing
   * the same string each turn is a no-op (pi diffs sections), removal cleans up. */
  pi.on('before_agent_start', async (event) => {
    const sections = event.systemPromptOptions?.sections;
    if (!sections) return;
    const m = roleState.manifest;
    const blocks: string[] = [];
    if (m?.guidelines?.length) blocks.push(m.guidelines.map((g) => `- ${g}`).join('\n'));
    if (m?.instructions) blocks.push(m.instructions.trim());
    if (m && blocks.length > 0) {
      const text = `Role "${m.role}" operating constraints:\n${blocks.join('\n\n')}`;
      if (sections['piher-role'] !== text) sections['piher-role'] = text;
    } else {
      delete sections['piher-role'];
    }
    // S20: the menu is a separate section from my own constraints, so neither reads as the other.
    const menu = roleCatalog();
    if (menu === null) {
      delete sections['piher-roles'];
    } else if (sections['piher-roles'] !== menu) {
      sections['piher-roles'] = menu;
    }
  });

  return {
    state: roleState,
    syncFromBranch,
    applyRoleSwitch,
  };
}
