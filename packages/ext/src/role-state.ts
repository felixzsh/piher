/**
 * P0 (RFC docs/rfc-pi-0.86-dynamic-tools.md §4): mutable role state for mid-session switching. pi
 * 0.86 records `setActiveTools` deltas in the transcript, so a switch survives resume and branch
 * navigation; this module owns piher's half — replaying the gate manifest from the last
 * `piher.role-manifest` entry and planning the active-set transition.
 */
import type { DelegateDeclaration, PermissionAction, UnknownToolStance } from './role-manifest.ts';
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
 * The names a switch could actually accept, and why the rest cannot be offered. The menu that shows a
 * name and the guard that refuses it read the same fact (`planMountSwitch`), and a role that cannot be
 * composed here — an unreadable file, a refused graph — is not offered either: the switch would refuse
 * it one step later, which is a surface disagreeing with itself.
 *
 * The reason is what a person needs to fix the file, so it is the reader's own message when the role
 * cannot be composed, and a one-line statement when the role's declaration is the wrong one for this
 * process's mount.
 */
export interface SwitchMenuPlan {
  readonly available: readonly string[];
  readonly hidden: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
}

/** One reason must fit a notification line: the reader's message is kept, clipped, never paraphrased. */
const MENU_REASON_MAX = 200;

function clipReason(reason: string): string {
  const oneLine = reason.replace(/\s+/g, ' ').trim();
  return oneLine.length > MENU_REASON_MAX ? `${oneLine.slice(0, MENU_REASON_MAX - 1)}…` : oneLine;
}

export function planSwitchMenu(input: {
  mountsMaster: boolean;
  names: readonly string[];
  /** What the role's own file says, and why it cannot be used here (`problem` null when it can). */
  inspect: (name: string) => { declares: boolean | null; problem: string | null };
}): SwitchMenuPlan {
  const available: string[] = [];
  const hidden: Array<{ name: string; reason: string }> = [];
  for (const name of input.names) {
    const { declares, problem } = input.inspect(name);
    if (problem !== null) {
      hidden.push({ name, reason: clipReason(problem) });
    } else if (declares === null) {
      hidden.push({ name, reason: clipReason(`its file cannot be read, so its \`delegate\` cannot be checked`) });
    } else if (declares !== input.mountsMaster) {
      hidden.push({
        name,
        reason: declares
          ? 'declares `delegate`, and this process mounts no master tree'
          : 'declares no `delegate`, and this process mounts a master tree',
      });
    } else {
      available.push(name);
    }
  }
  return { available, hidden };
}

/**
 * S4/S10: what a replayed record leaves this process holding.
 *
 * Adoption already refuses a record whose role disagrees with the mount. The declaration is the second
 * half of the same fact and it travels with the role, so a record written before it travelled carries
 * none: adopted as-is, this process would mount a master tree while its own role declared no spawn
 * authority, and the next spawn would refuse by blaming a role file that does declare it — a state
 * nothing self-heals. The mount is authoritative and the role's own file supplies the missing fact,
 * once, with its reason; a process whose mount allows no spawning is never given one.
 */
export function planReplayedManifest(input: {
  mountsMaster: boolean;
  /** What the record alone would restore. */
  replayed: RuntimeRoleManifest;
  /** The declaration the role's own file carries now; undefined when it carries none. */
  declared: DelegateDeclaration | undefined;
  /** Where that declaration was read, so the one stated line names it. */
  source: string;
}): { manifest: RuntimeRoleManifest; repaired: string | null } {
  if (!input.mountsMaster || input.replayed.delegate || !input.declared) {
    return { manifest: input.replayed, repaired: null };
  }
  return {
    manifest: { ...input.replayed, delegate: input.declared },
    repaired:
      `replayed role "${input.replayed.role}" carried no \`delegate\` record; its file supplied the `
      + `declaration (${input.source}), because this process mounts a master tree and a role that `
      + 'mounts one must be able to spawn from it',
  };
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
  /** Does the record's role declare `delegate`, at a role this process can use at all? null when not. */
  recordDeclares: boolean | null;
  /** Why the role cannot be used, verbatim from the reader: a graph fault names its file and entry,
   *  and hiding that behind "could not be read" sends the user hunting a file that exists. */
  recordProblem?: string | null;
}): { adopt: true } | { adopt: false; reason: string } {
  if (input.recordDeclares === null) {
    const why = (input.recordProblem ?? 'it could not be read').replace(/[.\s]+$/, '');
    return {
      adopt: false,
      reason:
        `replayed role "${input.recordRole}" cannot be used here, so it cannot be checked against `
        + `this process's delegation: ${why}. The mounted role stands.`,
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
