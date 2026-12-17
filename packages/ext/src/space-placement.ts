/**
 * S1/S2/S5: a child's pane belongs to the space of the directory it runs in — not to the space of
 * whoever delegated it. The app is the only authority on that: it says which terminals each space
 * holds, the core says where each of those runs, and the join decides. Names are never matched
 * (names repeat, ids do not), and a directory in no space answers nothing at all.
 *
 * Two spaces can own one directory — the same repo kept in two workspaces of the same window. When
 * they do, the tie is broken towards the caller: its own space, then a space of its own workspace,
 * then the lowest id, so a spawn never lands in a workspace the person is not looking at.
 *
 * The rule is pure so it can be tested from a fixture: no app, socket or process enters here.
 */
import { isPathUnder } from './subagent-core.ts';

/** A tab of an app space, and the core addresses of the terminals inside it. */
export interface AppTab {
  id: string;
  terminals: readonly string[];
}

/** One space as the app reports it (`herdr-app ls`): its id and the tabs it holds. */
export interface AppSpace {
  id: string;
  tabs: readonly AppTab[];
}

/** Where a spawned pane belongs: the space that owns its cwd, and the tab it joins there. */
export interface AppPlacement {
  spaceId: string;
  /** The space's own first tab; empty when it has none, so the app makes one from the label. */
  tabId: string;
}

/** The app's space list, behind the app boundary: the one read a placement needs (S6). */
export interface AppSpaces {
  /** null when the app did not answer: a closed window is no placement, never a failed spawn (S5). */
  list(): Promise<readonly AppSpace[] | null>;
}

/** The app's workspaces, behind the same boundary: a workspace is the app's grouping of spaces, and
 *  piher reads it for one thing only — which of two spaces that own the same directory belongs to the
 *  caller (S2). */
export interface AppWorkspaces {
  /** The space ids of the workspace that keeps `spaceId`; null when the app cannot say. */
  spacesOf(spaceId: string): Promise<readonly string[] | null>;
}

/** How many directories deep a path is: the more of them, the more specific the space. */
function depthOf(path: string): number {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).length;
}

/** The deepest directory of this space that holds the spawn's cwd, or null when none does. */
function matchDepth(
  space: AppSpace,
  cwd: string,
  terminalCwds: ReadonlyMap<string, string>,
): number | null {
  let depth: number | null = null;
  for (const tab of space.tabs) {
    for (const id of tab.terminals) {
      const dir = terminalCwds.get(id);
      if (!dir || !isPathUnder(cwd, dir)) continue;
      const found = depthOf(dir);
      if (depth === null || found > depth) depth = found;
    }
  }
  return depth;
}

/** S1/S2: the space a spawned pane belongs in, and the tab it joins there; null when none owns the
 *  directory. A deeper match is the more specific space; at the same depth the caller's own space
 *  wins, then the lowest id, so a repeated spawn never alternates between two spaces. */
export function resolveAppPlacement(opts: {
  cwd: string;
  spaces: readonly AppSpace[];
  /** Core address → the directory that terminal runs in: the join that decides. */
  terminalCwds: ReadonlyMap<string, string>;
  /** The caller's own space, the winner of a tie; absent at a caller that has no pane. */
  ownSpaceId?: string | null;
  /** The spaces of the workspace the caller sits in: the tie after the caller's own space, and the
   *  reason a repo kept in two workspaces lands in the caller's, not in the lowest id's. */
  workspaceSpaceIds?: ReadonlySet<string> | null;
}): AppPlacement | null {
  const own = opts.ownSpaceId ?? '';
  const workspace = opts.workspaceSpaceIds ?? NO_WORKSPACE;
  let best: { space: AppSpace; depth: number } | null = null;
  for (const space of opts.spaces) {
    const depth = matchDepth(space, opts.cwd, opts.terminalCwds);
    if (depth === null) continue;
    if (best === null || wins(space, depth, best, own, workspace)) best = { space, depth };
  }
  if (best === null) return null;
  return { spaceId: best.space.id, tabId: best.space.tabs[0]?.id ?? '' };
}

/** The order two candidate spaces are compared in: deeper first, then the caller's own, then the
 *  caller's workspace, then the lowest id. */
function wins(
  space: AppSpace,
  depth: number,
  best: { space: AppSpace; depth: number },
  own: string,
  workspace: ReadonlySet<string>,
): boolean {
  if (depth !== best.depth) return depth > best.depth;
  if ((space.id === own) !== (best.space.id === own)) return space.id === own;
  const keepsMine = workspace.has(space.id);
  if (keepsMine !== workspace.has(best.space.id)) return keepsMine;
  return space.id < best.space.id;
}

const NO_WORKSPACE: ReadonlySet<string> = new Set();

/**
 * S32: whether a child opens a visible pane at all. A pane beside the person who is working
 * is contamination: a leaf (an agent that may not delegate) whose directory lands in the
 * caller's own space opens none — it lives pane-less in core and appears in the app's agents
 * view nested under its parent, `peek` on demand. Three cases do open one: a lead (its agent
 * may delegate), a child of either kind whose directory belongs to a different space than
 * the caller's, and — for a lead only — an explicit `tab` with no `cwd` to resolve. An
 * explicit tab never overrides the leaf rule: it is model-supplied habit far more often than
 * a person's ask, and the overlay is where a leaf is watched. A caller space that cannot be
 * proven (`null`) never counts as the same space.
 */
export interface ChildPaneVisibilityInput {
  /** The space owning the child's `cwd`; null when no space does, or no `cwd` was named. */
  childSpaceId: string | null;
  /** The space the caller speaks from; null when it cannot be proven. */
  callerSpaceId: string | null;
  /** The child's agent declares `delegate`: it is a lead, with a subtree of its own. */
  mayDelegate: boolean;
  /** The caller named a `tab` on the spawn. */
  explicitTab: boolean;
  /** The caller named a `cwd` (S5): a directory decides its own space, never the caller's. */
  cwdNamed: boolean;
}

export function planChildPaneVisibility(input: ChildPaneVisibilityInput): boolean {
  // With no `cwd` to resolve, the only landing a pane could take is the caller's own tab.
  const landingSpaceId = input.cwdNamed ? input.childSpaceId : null;
  if (input.mayDelegate) {
    return landingSpaceId !== null || (!input.cwdNamed && input.explicitTab);
  }
  if (landingSpaceId === null) return false;
  return input.callerSpaceId === null || landingSpaceId !== input.callerSpaceId;
}

/** The space that holds a given terminal: how a caller carrying no placement label — a person's own
 *  terminal — still finds the space it speaks from, and with it the workspace it keeps. */
export function spaceOfTerminal(spaces: readonly AppSpace[], terminalId: string): string | null {
  for (const space of spaces) {
    for (const tab of space.tabs) if (tab.terminals.includes(terminalId)) return space.id;
  }
  return null;
}
