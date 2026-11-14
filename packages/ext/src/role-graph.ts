/**
 * The role graph a catalog declares (spec/delegation-depth S3–S6) — pure: every read is injected, so
 * the rules are the same in a test as at a boot, and no number in the code decides depth.
 *
 * Two facts, never one: `delegate` says a role MAY spawn, `delegate.spawn` says WHICH roles. A
 * declaration that names no targets (`"delegate": {}`) is **open**: it is answered at spawn against
 * the catalog, so it contributes no edge to the graph. That is the whole reason the shipped root,
 * which is open, can never break a boot with a role nobody declared — the root names nothing, so the
 * walk never leaves it.
 *
 * The walk covers the closure reachable from the role being resolved, and only that: a broken file
 * stops the branch that names it and nothing else (S5). Height is what the declarations below a role
 * measure, the role itself counted; an open role measures 1, because what it may start is not written
 * down there.
 */
import type { DelegateDeclaration, RoleManifest } from './role-manifest.ts';

/** One injected read: the manifest, or the reason nobody could have it (reported verbatim). */
export type RoleGraphRead =
  | { ok: true; manifest: RoleManifest }
  | { ok: false; reason: string };

export interface RoleGraphNode {
  readonly role: string;
  /** `delegate` present: this role may spawn at all. */
  readonly delegate: boolean;
  /** `delegate: {}`: no target is named, so the graph does not bound what this role starts. */
  readonly open: boolean;
  /** The targets this role's own file names (empty for a worker, empty for an open declaration). */
  readonly spawn: readonly string[];
  /** Tallest chain of spawns declared below it, itself counted: 1 for a worker or an open role. */
  readonly height: number;
  /** That chain, itself first — the path a height number belongs to. */
  readonly chain: readonly string[];
}

export interface RoleGraphFault {
  readonly code: 'ROLE_GRAPH_UNRESOLVED' | 'ROLE_GRAPH_CYCLE';
  /** Says which file named what: the text a user reads to fix one file. */
  readonly message: string;
}

export type RoleGraphPlan =
  | { kind: 'ok'; root: RoleGraphNode; nodes: ReadonlyMap<string, RoleGraphNode> }
  | ({ kind: 'error' } & RoleGraphFault);

/** `"<file>"` where the file is known, else the role it came from — the subject of a fault. */
function where(file: string | null | undefined, role: string): string {
  return file ? `"${file}"` : `role "${role}"`;
}

/**
 * Walk the graph declared below `manifest`, refusing the two faults S5 names: an edge to a role no
 * catalog layer resolves, and a cycle across role files (with its path). Both name the file and the
 * entry that caused them, because that is the one place a user can fix it.
 */
export function planRoleGraph(input: {
  /** The root's manifest, already read by the caller (a worker is answered with no further read). */
  manifest: RoleManifest;
  /** Where that manifest was read, so a fault names a file rather than a name. */
  file?: string | null;
  /** Resolve one role name at the same layers the root came from. */
  read: (name: string) => RoleGraphRead;
}): RoleGraphPlan {
  const nodes = new Map<string, RoleGraphNode>();
  const stack: Array<{ role: string; file: string | null }> = [];

  const visit = (manifest: RoleManifest, file: string | null): RoleGraphNode | RoleGraphFault => {
    const done = nodes.get(manifest.role);
    if (done) return done;
    stack.push({ role: manifest.role, file });
    const declared = manifest.manifest.delegate;
    const spawn = declared?.spawn ?? [];
    const open = declared !== undefined && spawn.length === 0;
    let height = 1;
    let chain: readonly string[] = [manifest.role];
    for (const target of spawn) {
      // A name already on the way down is a cycle: the catalog would then declare a chain with no end.
      const at = stack.findIndex((frame) => frame.role === target);
      if (at >= 0) {
        const path = [...stack.slice(at).map((frame) => frame.role), target];
        return {
          code: 'ROLE_GRAPH_CYCLE',
          message:
            `role graph: a cycle across role files — ${path.join(' → ')} `
            + `(${where(file, manifest.role)} names "${target}"). A catalog that reaches a role again has `
            + 'no finite height, so no chain here could be bounded: break the cycle in one of those files.',
        };
      }
      const read = input.read(target);
      if (read.ok === false) {
        return {
          code: 'ROLE_GRAPH_UNRESOLVED',
          message:
            `role graph: ${where(file, manifest.role)} declares \`delegate.spawn\` entry "${target}", `
            + `and no catalog layer resolves that role (${read.reason}). `
            + 'Either add the role it names or remove the entry.',
        };
      }
      const child = visit(read.manifest, null);
      if ('code' in child) return child;
      if (child.height + 1 > height) {
        height = child.height + 1;
        chain = [manifest.role, ...child.chain];
      }
    }
    stack.pop();
    const node: RoleGraphNode = { role: manifest.role, delegate: declared !== undefined, open, spawn, height, chain };
    nodes.set(manifest.role, node);
    return node;
  };

  const root = visit(input.manifest, input.file ?? null);
  if ('code' in root) return { kind: 'error', ...root };
  return { kind: 'ok', root, nodes };
}

/**
 * S4: the edge is authorized by the caller's OWN declaration, and nothing else. `rules` grants tools,
 * `delegate` grants the right to spawn, and a role with no declaration spawns nothing whatever its
 * rules say. The refusal names the caller, the target, and the entry that was read.
 */
export function planSpawnEdge(input: {
  /** The caller role, as its own composed manifest states it. */
  caller: string;
  /** Its declaration — absent means the role may spawn nothing. */
  delegate: DelegateDeclaration | null | undefined;
  target: string;
  /** Where the declaration was read: the caller's file, or the layers searched for it. */
  source: string;
}): { ok: true } | { ok: false; reason: string } {
  const { caller, delegate, target, source } = input;
  if (!delegate) {
    return {
      ok: false,
      reason:
        `Error: role "${caller}" may not spawn "${target}": no \`delegate\` is declared in its manifest `
        + `(${source}), and only the caller's own declaration authorizes an edge. Add \`"delegate": {}\` `
        + 'to that file to let it spawn any role its catalog resolves.',
    };
  }
  if (delegate.spawn === undefined) return { ok: true };
  if (delegate.spawn.includes(target)) return { ok: true };
  return {
    ok: false,
    reason:
      `Error: role "${caller}" may not spawn "${target}": its \`delegate.spawn\` entry (${source}) names `
      + `${delegate.spawn.join(', ')}. Widen that entry in the role file to authorize another target — `
      + 'a call cannot widen what the file declares.',
  };
}

/** What a catalog's declarations measure, for the surface that reports it before anything spawns. */
export interface CatalogDepth {
  /** Tallest chain the files write down, the top role counted: 1 when no role names a target. */
  readonly height: number;
  /** That chain, its top first. */
  readonly chain: readonly string[];
  /** Roles whose `delegate` names no targets: what they start is decided at spawn, not declared. */
  readonly open: readonly string[];
  /** Roles left out of the count: their own graph could not be walked (an unresolved edge or a cycle). */
  readonly skipped: readonly string[];
}

/**
 * The depth a catalog declares, over the names a reader offers. A role whose graph cannot be walked is
 * skipped rather than hidden — the caller reports the count, so a short number never reads as a small
 * catalog.
 */
export function planCatalogDepth(
  names: readonly string[],
  read: (name: string) => RoleGraphRead,
): CatalogDepth {
  const heights = new Map<string, RoleGraphNode>();
  const skipped: string[] = [];
  const open: string[] = [];
  for (const name of names) {
    const value = read(name);
    if (value.ok === false) {
      skipped.push(name);
      continue;
    }
    const graph = planRoleGraph({ manifest: value.manifest, read });
    if (graph.kind === 'error') {
      skipped.push(name);
      continue;
    }
    for (const [role, node] of graph.nodes) {
      if (!heights.has(role)) heights.set(role, node);
      if (node.open && !open.includes(role)) open.push(role);
    }
  }
  let height = 1;
  let chain: readonly string[] = [];
  for (const node of heights.values()) {
    if (node.height > height) {
      height = node.height;
      chain = node.chain;
    }
  }
  return { height, chain, open, skipped };
}

/**
 * The sentence a person reads before spawning: the tallest chain the files declare, the roles that
 * declare no ceiling, and how many roles could not be counted. No number here is a constant — every
 * one of them was measured from the catalog on this call.
 */
export function describeCatalogDepth(depth: CatalogDepth): string {
  const parts: string[] = [];
  if (depth.chain.length > 1) {
    parts.push(`Depth: ${depth.height} roles declared — ${depth.chain.join(' → ')}`);
  } else {
    parts.push('Depth: no chain is declared — no role file names a `delegate.spawn` target');
  }
  if (depth.open.length > 0) {
    const they = depth.open.length === 1 ? 'it starts' : 'they start';
    parts.push(
      `${depth.open.join(', ')} ${depth.open.length === 1 ? 'declares' : 'declare'} \`delegate: {}\`, so `
      + `what ${they} is decided at spawn against this catalog, not written down`,
    );
  }
  if (depth.skipped.length > 0) {
    parts.push(`${depth.skipped.length} role(s) could not be counted (their file or graph could not be read)`);
  }
  return `${parts.join('; ')}.`;
}
