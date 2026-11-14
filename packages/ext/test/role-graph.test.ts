/** The role graph domain (spec/delegation-depth S3–S6): edges, cycles, height, and the edge an
 * authorization reads. Every case names its input, so a regression points at the exact rule that
 * broke. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DelegateDeclaration, RoleManifest } from '../src/role-manifest.ts';
import {
  describeCatalogDepth,
  planCatalogDepth,
  planRoleGraph,
  planSpawnEdge,
  type RoleGraphRead,
} from '../src/role-graph.ts';

/** A role file as the loader would hand it over: tools and the declaration, nothing else. */
function role(name: string, delegate?: DelegateDeclaration): RoleManifest {
  return {
    role: name,
    version: '1.0.0',
    manifest: {
      tools: delegate ? ['read', 'subagent'] : ['read'],
      ...(delegate ? { delegate } : {}),
    },
  };
}

/** The catalog a `read` answers from — and, for a name it does not hold, the loader's own reason. */
function catalog(roles: readonly RoleManifest[], opts?: { broken?: string[] }): (name: string) => RoleGraphRead {
  return (name) => {
    if (opts?.broken?.includes(name)) {
      return { ok: false, reason: `role "${name}" (.piher/roles/${name}.json) failed validation: tools must not be empty` };
    }
    const found = roles.find((r) => r.role === name);
    return found
      ? { ok: true, manifest: found }
      : { ok: false, reason: `role "${name}" not found (searched workspace → user → builtin)` };
  };
}

test('planRoleGraph: height and path are what the declarations below a role measure (S5)', () => {
  const roles = [
    role('project-owner', { spawn: ['tech-lead', 'reviewer'] }),
    role('tech-lead', { spawn: ['worker'] }),
    role('reviewer'),
    role('worker'),
  ];
  const graph = planRoleGraph({ manifest: roles[0]!, file: '/ws/.piher/roles/project-owner.json', read: catalog(roles) });
  assert.equal(graph.kind, 'ok');
  if (graph.kind !== 'ok') return;
  assert.equal(graph.root.height, 3, 'the tallest chain below it, itself counted');
  assert.deepEqual(graph.root.chain, ['project-owner', 'tech-lead', 'worker'], 'the path the number belongs to');
  assert.equal(graph.nodes.size, 4, 'the closure reachable from the root, and nothing else');
  assert.equal(graph.nodes.get('worker')!.height, 1, 'a worker is a leaf');
  assert.equal(graph.nodes.get('reviewer')!.height, 1);
  assert.equal(graph.nodes.get('tech-lead')!.height, 2);
});

test('planRoleGraph: an open declaration names nothing, so the walk never leaves it (S3, S5)', () => {
  // A root that declares `delegate: {}` accepts whatever resolves AT SPAWN. Reading the catalog there
  // would let one broken user file stop a boot, so the walk must not even try.
  const read = (): RoleGraphRead => {
    throw new Error('an open declaration must not be walked into');
  };
  const graph = planRoleGraph({ manifest: role('master', {}), file: '/src/roles/master.json', read });
  assert.equal(graph.kind, 'ok');
  if (graph.kind !== 'ok') return;
  assert.equal(graph.root.open, true);
  assert.equal(graph.root.delegate, true, 'it may spawn: that is what the key says');
  assert.deepEqual(graph.root.spawn, [], 'but it names no target');
  assert.equal(graph.root.height, 1, 'no chain is written down, so nothing is measured below it');
});

test('planRoleGraph: an edge to a role no catalog resolves is refused, naming the file and the entry (S5)', () => {
  const roles = [role('project-owner', { spawn: ['tech-lead', 'ghost'] }), role('tech-lead')];
  const graph = planRoleGraph({
    manifest: roles[0]!,
    file: '/ws/.piher/roles/project-owner.json',
    read: catalog(roles),
  });
  assert.equal(graph.kind, 'error');
  if (graph.kind !== 'error') return;
  assert.equal(graph.code, 'ROLE_GRAPH_UNRESOLVED');
  assert.match(graph.message, /"\/ws\/\.piher\/roles\/project-owner\.json"/, 'the file that wrote the entry');
  assert.match(graph.message, /entry "ghost"/, 'the entry itself');
  assert.match(graph.message, /no catalog layer resolves that role/, 'and the fact that makes it a fault');
});

test('planRoleGraph: a broken file stops the branch that names it and nothing else (S5)', () => {
  const roles = [role('project-owner', { spawn: ['half-broken'] }), role('reviewer')];
  const read = catalog(roles, { broken: ['half-broken'] });
  const broken = planRoleGraph({ manifest: roles[0]!, read });
  assert.equal(broken.kind, 'error');
  if (broken.kind !== 'error') return;
  assert.equal(broken.code, 'ROLE_GRAPH_UNRESOLVED');
  assert.match(broken.message, /entry "half-broken"/, 'the entry that names the broken branch');
  assert.match(broken.message, /tools must not be empty/, 'and the reason the loader gave, verbatim');
  // The other branch is untouched: resolving a role never validates a catalog.
  const other = planRoleGraph({ manifest: roles[1]!, read });
  assert.equal(other.kind, 'ok', 'a worker composes even while another file is broken');
});

test('planRoleGraph: a cycle across role files is refused with its path (S5)', () => {
  const roles = [
    role('a', { spawn: ['b'] }),
    role('b', { spawn: ['c'] }),
    role('c', { spawn: ['a'] }),
  ];
  const graph = planRoleGraph({ manifest: roles[0]!, file: '/ws/.piher/roles/a.json', read: catalog(roles) });
  assert.equal(graph.kind, 'error');
  if (graph.kind !== 'error') return;
  assert.equal(graph.code, 'ROLE_GRAPH_CYCLE');
  assert.match(graph.message, /a → b → c → a/, 'the path that closes the cycle');
  assert.match(graph.message, /no finite height/, 'and why a cycle is a load fault at all');
});

test('planRoleGraph: a role that reaches itself through one file is a cycle too', () => {
  const graph = planRoleGraph({ manifest: role('self', { spawn: ['self'] }), read: catalog([]) });
  assert.equal(graph.kind, 'error');
  if (graph.kind !== 'error') return;
  assert.equal(graph.code, 'ROLE_GRAPH_CYCLE');
  assert.match(graph.message, /self → self/);
});

test('planCatalogDepth: the catalog’s own height, its open roles, and what it could not count', () => {
  const roles = [
    role('master', {}),
    role('project-owner', { spawn: ['tech-lead'] }),
    role('tech-lead', { spawn: ['worker'] }),
    role('worker'),
    role('half-broken'),
  ];
  const depth = planCatalogDepth(
    ['master', 'project-owner', 'tech-lead', 'worker', 'half-broken'],
    catalog(roles, { broken: ['half-broken'] }),
  );
  assert.equal(depth.height, 3);
  assert.deepEqual(depth.chain, ['project-owner', 'tech-lead', 'worker']);
  assert.deepEqual(depth.open, ['master'], 'the roles whose chain is decided at spawn, not here');
  assert.deepEqual(depth.skipped, ['half-broken'], 'and the ones that could not be counted');

  const text = describeCatalogDepth(depth);
  assert.match(text, /^Depth: 3 roles declared — project-owner → tech-lead → worker/);
  assert.match(text, /master declares `delegate: \{\}`, so what it starts is decided at spawn/);
  assert.match(text, /1 role\(s\) could not be counted/);
});

test('describeCatalogDepth: with nothing declared it says so instead of inventing a number (S5, S6)', () => {
  const depth = planCatalogDepth(['worker', 'reviewer'], catalog([role('worker'), role('reviewer')]));
  assert.equal(depth.height, 1);
  assert.deepEqual(depth.chain, []);
  const text = describeCatalogDepth(depth);
  assert.match(text, /no chain is declared/, 'the honest answer, not a 1 dressed up as a depth');
  assert.doesNotMatch(text, /roles declared/);
});

test('planSpawnEdge: the caller’s own declaration authorizes the edge, and nothing else (S4)', () => {
  const open = planSpawnEdge({ caller: 'master', delegate: {}, target: 'anything', source: 'read from /src/roles/master.json' });
  assert.equal(open.ok, true, '`delegate: {}` accepts any role the catalog resolves');

  const narrowed = planSpawnEdge({
    caller: 'project-owner',
    delegate: { spawn: ['tech-lead', 'reviewer'] },
    target: 'tech-lead',
    source: 'read from /ws/.piher/roles/project-owner.json',
  });
  assert.equal(narrowed.ok, true, 'a listed target is authorized');

  const refused = planSpawnEdge({
    caller: 'project-owner',
    delegate: { spawn: ['tech-lead', 'reviewer'] },
    target: 'worker-default',
    source: 'read from /ws/.piher/roles/project-owner.json',
  });
  assert.equal(refused.ok, false);
  if (refused.ok !== false) return;
  assert.match(refused.reason, /role "project-owner"/, 'the caller');
  assert.match(refused.reason, /spawn "worker-default"/, 'the target');
  assert.match(refused.reason, /read from \/ws\/\.piher\/roles\/project-owner\.json/, 'the entry that was read');
  assert.match(refused.reason, /names tech-lead, reviewer/, 'and what it does authorize');
});

test('planSpawnEdge: no declaration, no edge — whatever the rules allow (S4)', () => {
  const refused = planSpawnEdge({
    caller: 'loud-worker',
    delegate: undefined,
    target: 'worker-default',
    source: 'read from /ws/.piher/roles/loud-worker.json',
  });
  assert.equal(refused.ok, false);
  if (refused.ok !== false) return;
  assert.match(refused.reason, /role "loud-worker" may not spawn "worker-default"/);
  assert.match(refused.reason, /no `delegate` is declared/);
  assert.match(refused.reason, /read from /, 'and where it looked');
});
