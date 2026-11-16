/**
 * S1/S2/S5: a child's pane belongs to the space of the directory it runs in — not to the space of
 * whoever delegated it. The app is the only authority on that: it says which terminals each space
 * holds, the core says where each of those runs, and the join decides. Names are never matched
 * (names repeat, ids do not), and a directory in no space answers nothing at all.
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
}): AppPlacement | null {
  const own = opts.ownSpaceId ?? '';
  let best: { space: AppSpace; depth: number } | null = null;
  for (const space of opts.spaces) {
    const depth = matchDepth(space, opts.cwd, opts.terminalCwds);
    if (depth === null) continue;
    if (best === null || wins(space, depth, best, own)) best = { space, depth };
  }
  if (best === null) return null;
  return { spaceId: best.space.id, tabId: best.space.tabs[0]?.id ?? '' };
}

/** The order two candidate spaces are compared in: deeper first, then the caller's own, then the
 *  lowest id. */
function wins(
  space: AppSpace,
  depth: number,
  best: { space: AppSpace; depth: number },
  own: string,
): boolean {
  if (depth !== best.depth) return depth > best.depth;
  if ((space.id === own) !== (best.space.id === own)) return space.id === own;
  return space.id < best.space.id;
}
