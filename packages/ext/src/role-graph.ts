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

/** One injected read: the manifest, or the reason nobody could have it (reported verbatim). `file` is
 *  where that manifest was read, so a fault declared by a role the walk reached names the file a user
 *  has to edit — a role name resolves in three layers, so the name alone is not that fact. */
export type RoleGraphRead =
  | { ok: true; manifest: RoleManifest; file?: string | null }
  | { ok: false; reason: string };

/**
 * What the walk needs from the role it starts at: its name and its own declaration. A role file's
 * `RoleManifest` and a process's live `RuntimeRoleManifest` both fit, so a spawn can measure the ceiling
 * from the declaration the process holds NOW instead of from a copy frozen when it started.
 */
export interface GraphRoot {
  readonly name: string;
  readonly manifest: { readonly delegate?: DelegateDeclaration };
}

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
  /** The root's role, already read by the caller (a worker is answered with no further read). */
  manifest: GraphRoot;
  /** Where that manifest was read, so a fault names a file rather than a name. */
  file?: string | null;
  /** Resolve one role name at the same layers the root came from. */
  read: (name: string) => RoleGraphRead;
}): RoleGraphPlan {
  const nodes = new Map<string, RoleGraphNode>();
  const stack: Array<{ role: string; file: string | null }> = [];

  const visit = (manifest: GraphRoot, file: string | null): RoleGraphNode | RoleGraphFault => {
    const done = nodes.get(manifest.name);
    if (done) return done;
    stack.push({ role: manifest.name, file });
    const declared = manifest.manifest.delegate;
    const spawn = declared?.spawn ?? [];
    const open = declared !== undefined && spawn.length === 0;
    let height = 1;
    let chain: readonly string[] = [manifest.name];
    for (const target of spawn) {
      // A name already on the way down is a cycle: the catalog would then declare a chain with no end.
      const at = stack.findIndex((frame) => frame.role === target);
      if (at >= 0) {
        const read = input.read(target);
        const frames = [
          ...stack.slice(at),
          { role: target, file: read.ok ? read.file ?? null : null },
        ];
        const files = [...new Set(frames.map((frame) => frame.file).filter((f): f is string => typeof f === 'string'))];
        return {
          code: 'ROLE_GRAPH_CYCLE',
          message:
            `role graph: a cycle across role files — ${frames.map((frame) => frame.role).join(' → ')} `
            + `(read from ${files.length > 0 ? files.join(', ') : 'the roles above'}). A catalog that `
            + 'reaches a role again has no finite height, so no chain here could be bounded: break the '
            + 'cycle in one of those files.',
        };
      }
      const read = input.read(target);
      if (read.ok === false) {
        return {
          code: 'ROLE_GRAPH_UNRESOLVED',
          message:
            `role graph: ${where(file, manifest.name)} declares \`delegate.spawn\` entry "${target}", `
            + `and no catalog layer resolves that role (${read.reason}). `
            + 'Either add the role it names or remove the entry.',
        };
      }
      const child = visit(read.manifest, read.file ?? null);
      if ('code' in child) return child;
      if (child.height + 1 > height) {
        height = child.height + 1;
        chain = [manifest.name, ...child.chain];
      }
    }
    stack.pop();
    const node: RoleGraphNode = { role: manifest.name, delegate: declared !== undefined, open, spawn, height, chain };
    nodes.set(manifest.name, node);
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

/**
 * S6: the deepest level a spawn may create. The operator's number wins whenever it is set; otherwise
 * the height of the written graph below this role — except that an open declaration (`"delegate": {}`)
 * names no target, so the files bound nothing there and reading its reported height (1) as a ceiling
 * would forbid exactly the spawns the key exists to allow. The default is then no ceiling at all.
 */
export interface LevelCeiling {
  /** The ceiling, or null when nothing bounds this process. */
  readonly ceiling: number | null;
  /** Where the number came from: the operator's knob, the written graph, or nowhere. */
  readonly source: 'operator' | 'graph' | 'none';
  /** The graph it measured, when it had to walk one. */
  readonly graph?: RoleGraphPlan;
}

export function planLevelCeiling(input: {
  /** The operator's number (`PIHER_MAX_LEVEL`), or null when it is unset. */
  configured: number | null;
  /** The role this process runs NOW: the ceiling is over the subtree it may start. */
  role: GraphRoot;
  /** This process's own level (1 at a root): the number is absolute, so the bound is this level plus
   *  the height below it, not the height alone. */
  level: number;
  file?: string | null;
  read: (name: string) => RoleGraphRead;
}): LevelCeiling {
  if (input.configured !== null) return { ceiling: input.configured, source: 'operator' };
  const graph = planRoleGraph({ manifest: input.role, file: input.file ?? null, read: input.read });
  // A graph fault is refused when the role loads; nothing here may measure a bound out of it.
  if (graph.kind === 'error') return { ceiling: null, source: 'none', graph };
  if ([...graph.nodes.values()].some((node) => node.open)) return { ceiling: null, source: 'none', graph };
  return { ceiling: Math.max(input.level, 1) - 1 + graph.root.height, source: 'graph', graph };
}

/**
 * S5b and S6, in the order they bind: a chain that reaches a role twice is refused first (and with no
 * ceiling set at all — that is the case the rule exists for), then a spawn whose level the ceiling
 * does not allow. `chain` is the chain the spawn WOULD create — the roles from the root down, the
 * target last — so its length IS the level the child would sit at.
 */
export function planSpawnLevel(input: {
  /** The role asking for the spawn. */
  caller: string;
  /** The chain this spawn would join, the target last (see `childChainOf`). */
  chain: readonly string[];
  ceiling: number | null;
}): { ok: true; level: number } | { ok: false; reason: string } {
  const target = input.chain[input.chain.length - 1] ?? '';
  const seen = input.chain.indexOf(target);
  if (seen >= 0 && seen < input.chain.length - 1) {
    return {
      ok: false,
      reason:
        `Error: role "${input.caller}" may not spawn "${target}": that role already appears in the chain `
        + `this spawn would join (${input.chain.join(' → ')}). A chain that reaches a role twice never `
        + 'ends: name a role the chain does not already carry, or shorten the chain.',
    };
  }
  const level = input.chain.length;
  if (input.ceiling !== null && level > input.ceiling) {
    return {
      ok: false,
      reason:
        `Error: role "${input.caller}" may not spawn "${target}" at level ${level}: the level ceiling `
        + `is ${input.ceiling}, and this spawn would join ${input.chain.join(' → ')}. Raise `
        + 'PIHER_MAX_LEVEL, or spawn a shorter chain.',
    };
  }
  return { ok: true, level };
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
      `${depth.open.join(', ')} ${depth.open.length === 1 ? 'reports' : 'report'} height 1 instead: `
      + `\`delegate: {}\` names no role, so what ${they} is decided at spawn against this catalog — no `
      + 'number here bounds it, and the level ceiling defaults to none',
    );
  }
  if (depth.skipped.length > 0) {
    parts.push(`${depth.skipped.length} role(s) could not be counted (their file or graph could not be read)`);
  }
  return `${parts.join('; ')}.`;
}
