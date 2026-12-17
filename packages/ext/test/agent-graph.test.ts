/** The agent graph domain (spec/delegation-depth S3–S6): edges, cycles, height, and the edge an
 * authorization reads. Every case names its input, so a regression points at the exact rule that
 * broke. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DelegateDeclaration, AgentManifest } from '../src/agent-manifest.ts';
import { childChainOf } from '../src/delegation-core.ts';
import {
  describeCatalogDepth,
  planCatalogDepth,
  planLevelCeiling,
  planAgentGraph,
  planSpawnEdge,
  planSpawnLevel,
  type AgentGraphRead,
} from '../src/agent-graph.ts';

/** An agent file as the loader would hand it over: tools and the declaration, nothing else. */
function agent(name: string, delegate?: DelegateDeclaration): AgentManifest {
  return {
    name,
    version: '1.0.0',
    manifest: {
      tools: delegate ? ['read', 'subagent'] : ['read'],
      ...(delegate ? { delegate } : {}),
    },
  };
}

/** The catalog a `read` answers from — and, for a name it does not hold, the loader's own reason.
 *  Every agent it holds names its own file: an agent name resolves in three layers, so the file is the
 *  fact a fault message has to carry. */
function catalog(agents: readonly AgentManifest[], opts?: { broken?: string[] }): (name: string) => AgentGraphRead {
  return (name) => {
    if (opts?.broken?.includes(name)) {
      return { ok: false, reason: `agent "${name}" (.piher/agents/${name}.json) failed validation: tools must not be empty` };
    }
    const found = agents.find((r) => r.name === name);
    return found
      ? { ok: true, manifest: found, file: `/ws/.piher/agents/${name}.json` }
      : { ok: false, reason: `agent "${name}" not found (searched workspace → user → builtin)` };
  };
}

test('planAgentGraph: height and path are what the declarations below an agent measure (S5)', () => {
  const agents = [
    agent('project-owner', { spawn: ['tech-lead', 'reviewer'] }),
    agent('tech-lead', { spawn: ['worker'] }),
    agent('reviewer'),
    agent('worker'),
  ];
  const graph = planAgentGraph({ manifest: agents[0]!, file: '/ws/.piher/agents/project-owner.json', read: catalog(agents) });
  assert.equal(graph.kind, 'ok');
  if (graph.kind !== 'ok') return;
  assert.equal(graph.root.height, 3, 'the tallest chain below it, itself counted');
  assert.deepEqual(graph.root.chain, ['project-owner', 'tech-lead', 'worker'], 'the path the number belongs to');
  assert.equal(graph.nodes.size, 4, 'the closure reachable from the root, and nothing else');
  assert.equal(graph.nodes.get('worker')!.height, 1, 'a worker is a leaf');
  assert.equal(graph.nodes.get('reviewer')!.height, 1);
  assert.equal(graph.nodes.get('tech-lead')!.height, 2);
});

test('planAgentGraph: an open declaration names nothing, so the walk never leaves it (S3, S5)', () => {
  // A root that declares `delegate: {}` accepts whatever resolves AT SPAWN. Reading the catalog there
  // would let one broken user file stop a boot, so the walk must not even try.
  const read = (): AgentGraphRead => {
    throw new Error('an open declaration must not be walked into');
  };
  const graph = planAgentGraph({ manifest: agent('master', {}), file: '/src/agents/master.json', read });
  assert.equal(graph.kind, 'ok');
  if (graph.kind !== 'ok') return;
  assert.equal(graph.root.open, true);
  assert.equal(graph.root.delegate, true, 'it may spawn: that is what the key says');
  assert.deepEqual(graph.root.spawn, [], 'but it names no target');
  assert.equal(graph.root.height, 1, 'no chain is written down, so nothing is measured below it');
});

test('planAgentGraph: an edge to an agent no catalog resolves is refused, naming the file and the entry (S5)', () => {
  const agents = [agent('project-owner', { spawn: ['tech-lead', 'ghost'] }), agent('tech-lead')];
  const graph = planAgentGraph({
    manifest: agents[0]!,
    file: '/ws/.piher/agents/project-owner.json',
    read: catalog(agents),
  });
  assert.equal(graph.kind, 'error');
  if (graph.kind !== 'error') return;
  assert.equal(graph.code, 'AGENT_GRAPH_UNRESOLVED');
  assert.match(graph.message, /"\/ws\/\.piher\/agents\/project-owner\.json"/, 'the file that wrote the entry');
  assert.match(graph.message, /entry "ghost"/, 'the entry itself');
  assert.match(graph.message, /no catalog layer resolves that agent/, 'and the fact that makes it a fault');
});

test('planAgentGraph: a broken file stops the branch that names it and nothing else (S5)', () => {
  const agents = [agent('project-owner', { spawn: ['half-broken'] }), agent('reviewer')];
  const read = catalog(agents, { broken: ['half-broken'] });
  const broken = planAgentGraph({ manifest: agents[0]!, read });
  assert.equal(broken.kind, 'error');
  if (broken.kind !== 'error') return;
  assert.equal(broken.code, 'AGENT_GRAPH_UNRESOLVED');
  assert.match(broken.message, /entry "half-broken"/, 'the entry that names the broken branch');
  assert.match(broken.message, /tools must not be empty/, 'and the reason the loader gave, verbatim');
  // The other branch is untouched: resolving an agent never validates a catalog.
  const other = planAgentGraph({ manifest: agents[1]!, read });
  assert.equal(other.kind, 'ok', 'a worker composes even while another file is broken');
});

test('planAgentGraph: an edge a NESTED agent declares is refused naming that agent\'s file (S5)', () => {
  // The fault sits two files deep: the root is fine, the agent it names is the one that names nobody.
  const agents = [agent('project-owner', { spawn: ['tech-lead'] }), agent('tech-lead', { spawn: ['ghost'] })];
  const graph = planAgentGraph({
    manifest: agents[0]!,
    file: '/ws/.piher/agents/project-owner.json',
    read: catalog(agents),
  });
  assert.equal(graph.kind, 'error');
  if (graph.kind !== 'error') return;
  assert.equal(graph.code, 'AGENT_GRAPH_UNRESOLVED');
  assert.match(graph.message, /"\/ws\/\.piher\/agents\/tech-lead\.json"/,
    'the file that WROTE the entry, not the file the walk started from');
  assert.match(graph.message, /entry "ghost"/);
  assert.doesNotMatch(graph.message, /project-owner\.json/, 'and not a file that declared nothing of the sort');
});

test('planAgentGraph: a cycle across agent files is refused with its path and its files (S5)', () => {
  const agents = [
    agent('a', { spawn: ['b'] }),
    agent('b', { spawn: ['c'] }),
    agent('c', { spawn: ['a'] }),
  ];
  const graph = planAgentGraph({ manifest: agents[0]!, file: '/ws/.piher/agents/a.json', read: catalog(agents) });
  assert.equal(graph.kind, 'error');
  if (graph.kind !== 'error') return;
  assert.equal(graph.code, 'AGENT_GRAPH_CYCLE');
  assert.match(graph.message, /a → b → c → a/, 'the path that closes the cycle');
  for (const name of ['a', 'b', 'c']) {
    assert.ok(graph.message.includes(`/ws/.piher/agents/${name}.json`), `${name}.json is named: ${graph.message}`);
  }
  assert.match(graph.message, /no finite height/, 'and why a cycle is a load fault at all');
});

test('planAgentGraph: an agent that reaches itself through one file is a cycle too', () => {
  const graph = planAgentGraph({ manifest: agent('self', { spawn: ['self'] }), read: catalog([]) });
  assert.equal(graph.kind, 'error');
  if (graph.kind !== 'error') return;
  assert.equal(graph.code, 'AGENT_GRAPH_CYCLE');
  assert.match(graph.message, /self → self/);
});

test('planCatalogDepth: the catalog’s own height, its open agents, and what it could not count', () => {
  const agents = [
    agent('master', {}),
    agent('project-owner', { spawn: ['tech-lead'] }),
    agent('tech-lead', { spawn: ['worker'] }),
    agent('worker'),
    agent('half-broken'),
  ];
  const depth = planCatalogDepth(
    ['master', 'project-owner', 'tech-lead', 'worker', 'half-broken'],
    catalog(agents, { broken: ['half-broken'] }),
  );
  assert.equal(depth.height, 3);
  assert.deepEqual(depth.chain, ['project-owner', 'tech-lead', 'worker']);
  assert.deepEqual(depth.open, ['master'], 'the agents whose chain is decided at spawn, not here');
  assert.deepEqual(depth.skipped, ['half-broken'], 'and the ones that could not be counted');

  const text = describeCatalogDepth(depth);
  assert.match(text, /^Depth: 3 agents declared — project-owner → tech-lead → worker/);
  assert.match(text, /master reports height 1 instead/, 'S5 says exactly that about an open agent');
  assert.match(text, /decided at spawn against this catalog/, 'its chain is not written down');
  assert.match(text, /level ceiling defaults to none/, 'and the belt may not read that 1 as a bound');
  assert.match(text, /1 agent\(s\) could not be counted/);
});

test('describeCatalogDepth: with nothing declared it says so instead of inventing a number (S5, S6)', () => {
  const depth = planCatalogDepth(['worker', 'reviewer'], catalog([agent('worker'), agent('reviewer')]));
  assert.equal(depth.height, 1);
  assert.deepEqual(depth.chain, []);
  const text = describeCatalogDepth(depth);
  assert.match(text, /no chain is declared/, 'the honest answer, not a 1 dressed up as a depth');
  assert.doesNotMatch(text, /agents declared/);
});

test('planSpawnEdge: the caller’s own declaration authorizes the edge, and nothing else (S4)', () => {
  const open = planSpawnEdge({ caller: 'master', delegate: {}, target: 'anything', source: 'read from /src/agents/master.json' });
  assert.equal(open.ok, true, '`delegate: {}` accepts any agent the catalog resolves');

  const narrowed = planSpawnEdge({
    caller: 'project-owner',
    delegate: { spawn: ['tech-lead', 'reviewer'] },
    target: 'tech-lead',
    source: 'read from /ws/.piher/agents/project-owner.json',
  });
  assert.equal(narrowed.ok, true, 'a listed target is authorized');

  const refused = planSpawnEdge({
    caller: 'project-owner',
    delegate: { spawn: ['tech-lead', 'reviewer'] },
    target: 'worker-default',
    source: 'read from /ws/.piher/agents/project-owner.json',
  });
  assert.equal(refused.ok, false);
  if (refused.ok !== false) return;
  assert.match(refused.reason, /agent "project-owner"/, 'the caller');
  assert.match(refused.reason, /spawn "worker-default"/, 'the target');
  assert.match(refused.reason, /read from \/ws\/\.piher\/agents\/project-owner\.json/, 'the entry that was read');
  assert.match(refused.reason, /names tech-lead, reviewer/, 'and what it does authorize');
});

/* ── the belt (S6) and the cycle the load walk cannot see (S5b) ────────── */

test('planLevelCeiling: the operator’s number wins, and an open declaration leaves no derived bound (S6)', () => {
  const closed = [agent('project-owner', { spawn: ['tech-lead'] }), agent('tech-lead', { spawn: ['worker'] }), agent('worker')];
  const read = catalog(closed);

  const operator = planLevelCeiling({ configured: 5, agent: closed[0]!, level: 1, read });
  assert.deepEqual([operator.ceiling, operator.source], [5, 'operator'], 'a number the operator wrote is the ceiling');

  const derived = planLevelCeiling({ configured: null, agent: closed[0]!, level: 1, read });
  assert.deepEqual([derived.ceiling, derived.source], [3, 'graph'], 'else the height the files declare');

  // The same declaration at level 2 bounds levels 2..4: the number is absolute, not the height alone.
  const deeper = planLevelCeiling({ configured: null, agent: closed[0]!, level: 2, read });
  assert.deepEqual([deeper.ceiling, deeper.source], [4, 'graph'], 'a middle level adds its own level to the height below');

  // The shipped root is the case the rule exists for: `{}` names no target, so nothing here is bounded.
  const openRoot = planLevelCeiling({ configured: null, agent: agent('master', {}), level: 1, read: catalog([agent('master', {})]) });
  assert.deepEqual([openRoot.ceiling, openRoot.source], [null, 'none'],
    'an open declaration reports height 1, and 1 must never become the belt');

  // An open agent the root can reach is the same fact one level down: the closed part is not a bound.
  const reachable = planLevelCeiling({
    configured: null,
    agent: agent('project-owner', { spawn: ['coordinator'] }),
    level: 1,
    read: catalog([agent('project-owner', { spawn: ['coordinator'] }), agent('coordinator', {})]),
  });
  assert.deepEqual([reachable.ceiling, reachable.source], [null, 'none'], 'one open declaration on the walk is enough');

  // A worker's own height is 1, which bounds nothing below it — and a worker spawns nothing anyway.
  const worker = planLevelCeiling({ configured: null, agent: agent('worker'), level: 1, read: catalog([agent('worker')]) });
  assert.deepEqual([worker.ceiling, worker.source], [1, 'graph']);
});

test('planLevelCeiling: a graph that cannot be walked invents no bound (S5, S6)', () => {
  const broken = [agent('project-owner', { spawn: ['ghost'] })];
  const plan = planLevelCeiling({ configured: null, agent: broken[0]!, level: 1, read: catalog(broken) });
  assert.deepEqual([plan.ceiling, plan.source], [null, 'none']);
  assert.equal(plan.graph?.kind, 'error', 'the fault is carried, not swallowed');
});

test('planSpawnLevel: a level is the chain’s length, and the ceiling is absolute (S6)', () => {
  const cases: Array<{ what: string; chain: string[]; ceiling: number | null; expect: number | false }> = [
    // S14: the chain carries the root's agent, so the child of a root joins two names and sits at level 2.
    { what: 'the root’s first child', chain: ['master', 'worker'], ceiling: null, expect: 2 },
    { what: 'a second level', chain: ['master', 'lead', 'worker'], ceiling: null, expect: 3 },
    { what: 'exactly at the ceiling', chain: ['master', 'lead', 'worker'], ceiling: 3, expect: 3 },
    { what: 'one past the ceiling', chain: ['master', 'lead', 'mid', 'worker'], ceiling: 3, expect: false },
    { what: 'no ceiling bounds nothing', chain: ['master', 'lead', 'mid', 'worker'], ceiling: null, expect: 4 },
  ];
  for (const c of cases) {
    const plan = planSpawnLevel({ caller: c.chain.at(-2) ?? 'master', chain: c.chain, ceiling: c.ceiling });
    if (c.expect === false) {
      assert.equal(plan.ok, false, c.what);
      if (plan.ok === false) {
        assert.match(plan.reason, /level 4/, 'the level it would create');
        assert.match(plan.reason, /level ceiling is 3/, 'the ceiling that refused it');
        assert.match(plan.reason, /lead → mid → worker/, 'the chain so far, target included');
        assert.match(plan.reason, /PIHER_MAX_LEVEL/, 'and the number that would allow it');
      }
    } else {
      assert.deepEqual(plan, { ok: true, level: c.expect }, c.what);
    }
  }
});

test('planSpawnLevel: an agent the chain already carries is refused with no ceiling set at all (S5b)', () => {
  // The cycle the load walk cannot see: `b` declares `{}`, so nothing in the files forbids `b` naming `a`.
  const plan = planSpawnLevel({ caller: 'b', chain: ['a', 'b', 'a'], ceiling: null });
  assert.equal(plan.ok, false);
  if (plan.ok === false) {
    assert.match(plan.reason, /agent "b" may not spawn "a"/, 'naming the caller and the target');
    assert.match(plan.reason, /already appears in the chain this spawn would join \(a → b → a\)/, 'naming the chain');
    assert.doesNotMatch(plan.reason, /ceiling/, 'a rule with no number in it');
  }
  // The same target is fine when the chain does not already carry it.
  assert.deepEqual(planSpawnLevel({ caller: 'b', chain: ['a', 'b', 'c'], ceiling: null }), { ok: true, level: 3 });
});

test('planSpawnLevel: the ROOT’s own agent is in the chain, so a spawn below it cannot repeat it (S5b, S14)', () => {
  // The loop the first generation used to miss: root `master` → coordinator → master. The chain starts
  // at the root, so `master` is already there and this spawn would close the loop.
  const plan = planSpawnLevel({ caller: 'coordinator', chain: ['master', 'coordinator', 'master'], ceiling: null });
  assert.equal(plan.ok, false, 'a target equal to the root agent is refused like any other repeat');
  if (plan.ok === false) {
    assert.match(plan.reason, /agent "coordinator" may not spawn "master"/);
    assert.match(plan.reason, /master → coordinator → master/, 'the chain names the root');
  }
  // One level up, the same rule stops the root from spawning an agent equal to its own name.
  const self = childChainOf(null, 'master', 'master');
  assert.deepEqual(self, ['master', 'master']);
  assert.equal(planSpawnLevel({ caller: 'master', chain: self, ceiling: null }).ok, false);
});

test('planSpawnLevel: the cycle is refused before the ceiling, so a loop never reads as a level fault (S5b)', () => {
  const plan = planSpawnLevel({ caller: 'b', chain: ['a', 'b', 'a'], ceiling: 1 });
  assert.equal(plan.ok, false);
  if (plan.ok === false) assert.match(plan.reason, /never ends/, 'the chain fact, not the number');
});

test('planSpawnEdge: no declaration, no edge — whatever the rules allow (S4)', () => {
  const refused = planSpawnEdge({
    caller: 'loud-worker',
    delegate: undefined,
    target: 'worker-default',
    source: 'read from /ws/.piher/agents/loud-worker.json',
  });
  assert.equal(refused.ok, false);
  if (refused.ok !== false) return;
  assert.match(refused.reason, /agent "loud-worker" may not spawn "worker-default"/);
  assert.match(refused.reason, /no `delegate` is declared/);
  assert.match(refused.reason, /read from /, 'and where it looked');
});
