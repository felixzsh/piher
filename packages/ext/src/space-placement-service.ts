/**
 * S10: the one placement lookup every pane shares. It joins the app's spaces to core's live terminal
 * folders and answers a space+tab for a directory, or nothing when no space owns it. The app is
 * reached best effort: a closed window, an unreachable core or a missing directory is no placement,
 * never a failed run.
 */
import type { TerminalInfo } from './core-client.ts';
import { withoutPlacement } from './subagent-core.ts';
import {
  resolveAppPlacement,
  spaceOfTerminal,
  type AppPlacement,
  type AppSpace,
  type AppSpaces,
  type AppWorkspaces,
} from './space-placement.ts';

export interface PlacementObservation {
  readonly selfId?: string;
  listTerminals(opts?: { all?: boolean }): Promise<TerminalInfo[]>;
  placementLabels(): Promise<Record<string, string>>;
}

export interface PlacementContext {
  observation: PlacementObservation;
  appSpaces?: AppSpaces;
  appWorkspaces?: AppWorkspaces;
}

/** Where a terminal is NOW, not where it was launched: a shell may have walked into a repo. */
export function liveFolder(terminal: TerminalInfo): string {
  return terminal.foreground?.cwd || terminal.cwd;
}

/** S2: the space this process speaks from — its own placement label when it has one, else the space
 *  the app says holds this terminal. A person's own terminal carries no label, so the app answers. */
export async function callerSpaceId(ctx: PlacementContext, spaces: readonly AppSpace[]): Promise<string | null> {
  const labelled = (await ctx.observation.placementLabels())['herdr.space'];
  if (labelled) return labelled;
  const self = ctx.observation.selfId;
  return self ? spaceOfTerminal(spaces, self) : null;
}

/** The tab a space already has, read from a sibling pane there; `prefer` lets a caller pick its own. */
export async function tabInSpace(
  ctx: PlacementContext,
  spaceId: string,
  prefer?: (terminal: TerminalInfo) => boolean,
): Promise<string> {
  try {
    const terminals = await ctx.observation.listTerminals({ all: true });
    const inSpace = terminals.filter((terminal) => terminal.labels['herdr.space'] === spaceId && terminal.labels['herdr.tab']);
    const preferred = prefer ? inSpace.find(prefer) : undefined;
    return (preferred ?? inSpace[0])?.labels['herdr.tab'] ?? '';
  } catch {
    return '';
  }
}

/** S1/S2/S5: the space of a directory, as the app and the core agree on it, or null. */
export async function spaceOfCwd(
  ctx: PlacementContext,
  cwd: string,
): Promise<(AppPlacement & { ownSpaceId: string | null }) | null> {
  if (!ctx.appSpaces) return null;
  try {
    const spaces = await ctx.appSpaces.list();
    if (!spaces) return null;
    const terminals = await ctx.observation.listTerminals({ all: true });
    const terminalCwds = new Map(terminals.map((terminal) => [terminal.id, liveFolder(terminal)]));
    const ownSpaceId = await callerSpaceId(ctx, spaces);
    const workspaceSpaceIds = ownSpaceId && ctx.appWorkspaces
      ? new Set((await ctx.appWorkspaces.spacesOf(ownSpaceId)) ?? [])
      : null;
    const placement = resolveAppPlacement({
      cwd, spaces, terminalCwds, ownSpaceId, workspaceSpaceIds,
    });
    return placement ? { ...placement, ownSpaceId } : null;
  } catch {
    return null;
  }
}

/**
 * The labels a pane created for `cwd` carries: its space and existing tab when one owns the directory;
 * the caller's own labels stripped of placement when none does (S5: no space, no pane, never a fallback).
 */
export async function placementLabelsForCwd(
  ctx: PlacementContext,
  cwd: string,
): Promise<Record<string, string>> {
  let base: Record<string, string> = {};
  try {
    base = await ctx.observation.placementLabels();
  } catch {
    base = {};
  }
  const space = await spaceOfCwd(ctx, cwd);
  if (!space) return withoutPlacement(base);
  const tabId = (await tabInSpace(ctx, space.spaceId)) || space.tabId;
  return {
    ...withoutPlacement(base),
    'herdr.space': space.spaceId,
    ...(tabId ? { 'herdr.tab': tabId } : {}),
  };
}
