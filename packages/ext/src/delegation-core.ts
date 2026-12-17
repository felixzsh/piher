/**
 * Delegation identity (RFC docs/rfc-delegation-identity.md Phase 1): a worker pane knows who
 * delegated it, and for what task, on every surface it already touches — the system prompt section
 * and the session custom entry (first-frame card).
 * Pure builders only; the composition root owns the side effects.
 */

import type { Lifecycle } from './agent-manifest.ts';

/** Contract env handed to the worker process by the master (PIHER_ prefix per naming rule). */
export const DELEGATION_ENV = 'PIHER_DELEGATION';
/** Worker-session custom entry written once at first boot; replayed on resume. */
export const DELEGATION_CUSTOM_TYPE = 'piher.delegation';

export interface DelegationContext {
  /** Master pane that spawned this worker; '' when the master pane is unknown (tests, RPC). */
  readonly parentPaneId: string;
  /** Master pi session id (cross-locate the parent transcript via /resume). */
  readonly parentSessionId: string;
  /** The session that began the chain (S14): every level below hands the same one down, so a deep
   *  settlement can still name the root it will never reach (S9/N2). '' on records written before it. */
  readonly rootSessionId?: string;
  /** S14: the agents from the root down to this process, the root's own first and this process's last
   *  (the Domain's chain) — so this process's level is `chain.length`. The root's agent is in it, which
   *  is what lets a spawn below refuse a target that repeats ANY agent, the root's included (S5b).
   *  Optional because a record written before the chain existed only knows its own agent. */
  readonly chain?: readonly string[];
  /** S9: the sessions that delegate this process, the root's first — the chain's identity
   *  counterpart, ending with the session that spawned it. Every record lives in one directory per
   *  repository, so this is what lets a listing tell its own children, its subtree and another
   *  session's work apart. Optional: a record written before it existed cannot be attributed, and is
   *  left visible. */
  readonly chainSessions?: readonly string[];
  /** TaskRow.taskId — stable across revives. */
  readonly taskId: string;
  /** Task short label (TaskRow.description). */
  readonly description: string;
  /** Agent manifest name active at spawn. */
  readonly agent: string;
  /** Agent-declared lifetime (S9/S54): `one-shot` settles, reports and then exits; default `persistent`. */
  readonly lifecycle: Lifecycle;
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** Non-empty strings only: a record field that names nothing is dropped, never half-kept. */
function strList(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string' && v !== '')
    : undefined;
}

/** Validate a parsed delegation record (env JSON, marker JSON or custom-entry data); null when malformed. */
export function delegationFromRecord(parsed: unknown): DelegationContext | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const rec = parsed as Record<string, unknown>; // shape-checked field by field below
  const taskId = str(rec.taskId);
  const description = str(rec.description);
  if (!taskId || !description) return null;
  const chain = strList(rec.chain);
  const chainSessions = strList(rec.chainSessions);
  return {
    parentPaneId: str(rec.parentPaneId) ?? '',
    parentSessionId: str(rec.parentSessionId) ?? '',
    // Absent, not '', on a record written before the chain existed: the writer omits what it cannot
    // name, so an old marker reads back exactly as it was written.
    ...(str(rec.rootSessionId) ? { rootSessionId: str(rec.rootSessionId)! } : {}),
    ...(chain && chain.length > 0 ? { chain } : {}),
    ...(chainSessions && chainSessions.length > 0 ? { chainSessions } : {}),
    taskId,
    description,
    agent: str(rec.agent) ?? 'worker-default',
    lifecycle: rec.lifecycle === 'one-shot' ? 'one-shot' : 'persistent',
  };
}

/** Parse the spawn env; null when absent or structurally invalid (taskId/description mandatory). */
export function parseDelegationContext(raw: string | undefined | null): DelegationContext | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    return delegationFromRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** env map for spawnPaneInTaskTab/createTab; JSON like the agent manifest next to it. */
export function delegationEnv(ctx: DelegationContext): Record<string, string> {
  return { [DELEGATION_ENV]: JSON.stringify(ctx) };
}

/**
 * S14/S5b/S6: the chain a spawn would create — the agents from the root down, the child last. The
 * root's own agent is the first element (a child's record already starts with it), so the chain a spawn
 * is judged by is exactly the chain it hands down, and a repeat of any agent — the root's included — is
 * visible to the repeated-agent rule.
 */
export function childChainOf(parent: DelegationContext | null, caller: string, agent: string): string[] {
  // A record written before the chain existed knows only its own agent: the chain restarts from it.
  return [...(parent ? parent.chain ?? [parent.agent] : [caller]), agent];
}

/**
 * S6: this process's level — how far it sits from the beginning, the root being 1. The chain carries
 * the root's agent and this process's, so its length IS the level.
 */
export function levelOf(parent: DelegationContext | null): number {
  return parent?.chain && parent.chain.length > 0 ? parent.chain.length : 1;
}

/**
 * The child's delegation record, built the same way at every spawn (a fresh spawn and a revive): the
 * identity of the delegating pane, plus the chain that produced the child (S14). `parent` is the
 * spawning process's own record — null at the root — so the chain grows by one per level, the root's
 * session is handed down unchanged, and a revive re-derives both from the agent and the reviving
 * process instead of trusting a launch.
 */
export function childDelegation(input: {
  parent: DelegationContext | null;
  /** The spawning process's own agent: at a root it is the chain's first element (S14). */
  caller: string;
  parentPaneId: string;
  parentSessionId: string;
  taskId: string;
  description: string;
  agent: string;
  lifecycle: Lifecycle;
}): DelegationContext {
  // S9: the sessions that delegate the child — the chain's identity, root first, ending with the
  // session doing this spawn. A record from before this existed contributes nothing to hide behind.
  const inheritedSessions = input.parent?.chainSessions ?? [];
  const root = input.parent ? input.parent.rootSessionId || input.parent.parentSessionId : input.parentSessionId;
  return {
    parentPaneId: input.parentPaneId,
    parentSessionId: input.parentSessionId,
    ...(root ? { rootSessionId: root } : {}),
    chain: childChainOf(input.parent, input.caller, input.agent),
    ...(input.parentSessionId
      ? { chainSessions: [...inheritedSessions, input.parentSessionId] }
      : inheritedSessions.length > 0 ? { chainSessions: [...inheritedSessions] } : {}),
    taskId: input.taskId,
    description: input.description,
    agent: input.agent,
    lifecycle: input.lifecycle,
  };
}

/** Fold `piher.delegation` branch entries (last one wins) — the /resume replay source. */
export function foldDelegation(
  entries: ReadonlyArray<{ type?: string; customType?: string; data?: unknown }>,
): DelegationContext | null {
  let found: DelegationContext | null = null;
  for (const entry of entries) {
    if (entry.type !== 'custom' || entry.customType !== DELEGATION_CUSTOM_TYPE) continue;
    const next = delegationFromRecord(entry.data);
    if (next) found = next;
  }
  return found;
}

/**
 * System-prompt section text: identity + delivery contract in one stable wording, so the master
 * model does not have to restate it in every spawn prompt (pi-subagent-manager idea A+F).
 */
export function buildDelegationSection(ctx: DelegationContext, ownPaneId: string): string {
  const parent = ctx.parentPaneId || 'unknown pane';
  const session = ctx.parentSessionId || 'unknown session';
  const self = ownPaneId ? ` You are pane ${ownPaneId} (agentId "${ownPaneId}") — cite it when asking questions or reporting errors.`
    : '';
  // S9/N2: a chain longer than one delegation says so once, so a middle level does not expect the
  // root to answer it and the root is not asked to read below its child.
  const depth = ctx.chain && ctx.chain.length > 2
    ? [`You are level ${ctx.chain.length} of this chain (the root is level 1): ${ctx.chain.join(' → ')}. Your settlement reaches the pane that spawned you, one level up, and never past it.`]
    : [];
  return [
    `You are a delegated subagent of the master pane ${parent} (session ${session}); you were not started by a human.`,
    `Task: ${ctx.description}. Agent: ${ctx.agent}.${self}`,
    ...depth,
    'Contract: the master collects your answer from this pane\'s settlement, so end the turn in one of two ways — state the answer plainly, or, if you cannot finish, stop and make the first line `BLOCKED: <the decision or resource you need>`. Do not ask who requested the work and do not guess silently.',
  ].join('\n');
}

