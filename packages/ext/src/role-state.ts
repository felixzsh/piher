/**
 * P0 (RFC docs/rfc-pi-0.86-dynamic-tools.md §4): mutable role state for mid-session switching. pi
 * 0.86 records `setActiveTools` deltas in the transcript, so a switch survives resume and branch
 * navigation; this module owns piher's half — replaying the gate manifest from the last
 * `piher.role-manifest` entry and planning the active-set transition.
 */
import type { PermissionAction, UnknownToolStance } from './role-manifest.ts';
import { sanitizeDelegateDeclaration } from './role-manifest.ts';
import type { RuntimeRoleManifest } from './tool-gate.ts';
import { filterToolsByStance } from './tool-gate.ts';

/** Shape persisted in ROLE_MANIFEST_CUSTOM_TYPE entries: the runtime manifest plus the payload version and
 *  the switch provenance. `version` is the payload discriminator and `manifestVersion` the manifest semver
 *  — replay must not confuse the two. */
export type RoleManifestRecord = Omit<RuntimeRoleManifest, 'version'> & {
  version: 1;
  manifestVersion?: string;
  /** 'switch' records a mid-session switch; the session_start anchor write omits it (env origin). */
  origin?: 'switch';
  switchedBy?: string;
  ts?: number;
};

/** State carried across a process for the armed role system; manifest==null means unarmed (bare pi). */
export interface RoleState {
  manifest: RuntimeRoleManifest | null;
  origin: 'env' | 'switch';
  switchedBy: string | null;
  switchedAt: number | null;
}

export function initialRoleState(manifest: RuntimeRoleManifest | null): RoleState {
  return { manifest, origin: 'env', switchedBy: null, switchedAt: null };
}

/** Last `piher.role-manifest` record on the branch, or null. Session entries are pi JSONL objects
 *  ({ type: 'custom', customType, data }); unknown shapes are skipped, not fatal — replay must never break
 *  session startup. */
export function latestRoleManifestRecord(entries: readonly unknown[]): RoleManifestRecord | null {
  let found: RoleManifestRecord | null = null;
  for (const raw of entries) {
    const entry = raw as { type?: unknown; customType?: unknown; data?: unknown };
    if (entry?.type !== 'custom' || entry.customType !== 'piher.role-manifest') continue;
    const data = entry.data as Partial<RoleManifestRecord> | undefined;
    if (
      !data ||
      typeof data.role !== 'string' ||
      !Array.isArray(data.tools) ||
      !data.tools.every((t) => typeof t === 'string')
    ) {
      continue;
    }
    const guidelines = Array.isArray(data.guidelines)
      ? data.guidelines.filter((g): g is string => typeof g === 'string')
      : [];
    const rawPermissions = data.permissions;
    // S4: the declaration the session held rides the record too, so a replayed role keeps exactly the
    // edges it was switched into — a role file edited since cannot widen or narrow it silently.
    const delegate = sanitizeDelegateDeclaration(data.delegate);
    found = {
      version: 1,
      role: data.role,
      manifestVersion: typeof data.manifestVersion === 'string' ? data.manifestVersion : undefined,
      tools: data.tools as string[],
      permissions:
        rawPermissions && typeof rawPermissions === 'object' && !Array.isArray(rawPermissions)
          ? (rawPermissions as RuntimeRoleManifest['permissions'])
          : {},
      unknownTools: data.unknownTools === 'allow' ? 'allow' : 'deny',
      guidelines: guidelines.length > 0 ? guidelines : undefined,
      ...(delegate ? { delegate } : {}),
      origin: data.origin === 'switch' ? 'switch' : undefined,
      switchedBy: typeof data.switchedBy === 'string' ? data.switchedBy : undefined,
      ts: typeof data.ts === 'number' ? data.ts : undefined,
    };
  }
  return found;
}

export function manifestFromRecord(rec: RoleManifestRecord): RuntimeRoleManifest {
  return {
    role: rec.role,
    version: rec.manifestVersion,
    tools: rec.tools,
    permissions: rec.permissions,
    unknownTools: rec.unknownTools,
    ...(rec.guidelines && rec.guidelines.length > 0 ? { guidelines: rec.guidelines } : {}),
    ...(rec.delegate ? { delegate: rec.delegate } : {}),
  };
}

/** Whether the record differs from the state that would be written now (drives change-only writes). */
export function roleRecordDiffers(rec: RoleManifestRecord | null, state: RoleState): boolean {
  const m = state.manifest;
  if (!m) return false;
  if (!rec) return true;
  return rec.role !== m.role
    || JSON.stringify(rec.tools) !== JSON.stringify(m.tools)
    || JSON.stringify(rec.delegate ?? null) !== JSON.stringify(m.delegate ?? null);
}

/** Switch plan: widening (needs human confirm when driven by /piher-role) + diff summary. */
export interface RoleSwitchPlan {
  widening: boolean;
  added: string[];
  removed: string[];
}

export function planRoleSwitch(oldTools: readonly string[], newTools: readonly string[]): RoleSwitchPlan {
  const oldSet = new Set(oldTools);
  const newSet = new Set(newTools);
  const added = newTools.filter((t) => !oldSet.has(t));
  const removed = oldTools.filter((t) => !newSet.has(t));
  return { widening: added.length > 0, added, removed };
}

/** Active set for a switch, over ALL registered tools rather than the current active set: a switch may
 *  re-admit tools an earlier session_start prune removed, which intersection semantics would lose. Stance
 *  handling is shared with planActiveTools (tool-gate.ts); the empty result is NOT a no-op here — a switch
 *  to a role with no overlap is a legitimate shrink. */
export function planSwitchActiveTools(
  manifestTools: readonly string[],
  registeredToolNames: readonly string[],
  opts?: { unknownTools?: UnknownToolStance; permissions?: Record<string, PermissionAction> },
): string[] {
  return filterToolsByStance(manifestTools, registeredToolNames, opts);
}

/**
 * Whether a role switch is allowed to happen at all (S1, S2, S10).
 *
 * *I may delegate* is a fact of the process, decided when it started: the mount registers the master
 * tree once and a role switch only moves the manifest. So a target that disagrees with the mount is
 * refused in either direction — a worker cannot switch into a role that declares `delegate` (it has
 * no tree to mount), and a process that has a tree cannot switch into a role that declares none (its
 * pollers, task store and live subtree would keep running behind a manifest that hides the tool that
 * reaches them). The refusal names the reason; changing the fact costs a restart in that role.
 */
export function planMountSwitch(input: {
  /** Does THIS process mount the master tree (fixed at start)? */
  mountsMaster: boolean;
  targetRole: string;
  /** Does the target role's file declare `delegate`? */
  targetDeclares: boolean;
}): { ok: true } | { ok: false; reason: string } {
  if (input.targetDeclares === input.mountsMaster) return { ok: true };
  const role = `role "${input.targetRole}"`;
  const consequence = input.targetDeclares
    ? 'this process mounts no master tree, so it could not spawn from it and its role catalog would '
      + 'advertise a surface it does not have'
    : 'this process mounts a master tree, and its pollers, task store and live subtree would keep '
      + 'running behind a manifest that hides the tool that reaches them';
  return {
    ok: false,
    reason:
      `${role} ${input.targetDeclares ? 'declares' : 'declares no'} \`delegate\`, but ${consequence}. `
      + 'Whether this process may delegate is fixed when it starts: restart pi in that role to switch.',
  };
}

/**
 * The names a switch could actually accept: the menu that offers a name and the guard that refuses
 * it read the same fact (`planMountSwitch`). Offering a role the switch then refuses is a surface
 * that disagrees with itself, and it is what a person reads before typing the command.
 *
 * A role whose file cannot be read is left out: it cannot be switched to either, and the switch names
 * the error.
 */
export function switchableRoleNames(
  mountsMaster: boolean,
  names: readonly string[],
  declaresDelegate: (name: string) => boolean | null,
): string[] {
  return names.filter((name) => declaresDelegate(name) === mountsMaster);
}

/**
 * Whether a replayed role record is adopted (S1, S2, S10).
 *
 * A resume or a branch navigation replays the role the session had at that point, and the file that
 * recorded it is not the process: the mount is. So the record is adopted only when its role agrees
 * with the mount already registered — otherwise the mount wins, the record is not adopted, and the
 * reason is stated (once, by the caller) instead of being swallowed. An unreadable role file cannot
 * be verified at all, which is the same answer for the same reason.
 */
export function planReplayAdoption(input: {
  mountsMaster: boolean;
  recordRole: string;
  /** Does the record's role declare `delegate`? null when its file cannot be read. */
  recordDeclares: boolean | null;
}): { adopt: true } | { adopt: false; reason: string } {
  if (input.recordDeclares === null) {
    return {
      adopt: false,
      reason:
        `replayed role "${input.recordRole}" could not be read, so it cannot be checked against `
        + 'this process\'s delegation; the mounted role stands',
    };
  }
  const mount = planMountSwitch({
    mountsMaster: input.mountsMaster,
    targetRole: input.recordRole,
    targetDeclares: input.recordDeclares,
  });
  if (mount.ok === true) return { adopt: true };
  return { adopt: false, reason: `replayed role not adopted (the mount wins): ${mount.reason}` };
}
