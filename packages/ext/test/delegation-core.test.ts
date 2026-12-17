/** Delegation identity pure chain: env → context → prompt section, plus the branch fold
 * and the record validator shared by the marker and the custom entry. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DELEGATION_CUSTOM_TYPE,
  DELEGATION_ENV,
  buildDelegationSection,
  childChainOf,
  childDelegation,
  delegationEnv,
  delegationFromRecord,
  foldDelegation,
  levelOf,
  parseDelegationContext,
} from '../src/delegation-core.ts';

const CTX = {
  parentPaneId: 'wD:p1',
  parentSessionId: 'a1b2c3d4',
  taskId: 't-9',
  description: 'refactor auth flow',
  agent: 'reviewer',
  lifecycle: 'persistent' as const,
};

test('delegationEnv ↔ parseDelegationContext: JSON roundtrip, contract env name', () => {
  const env = delegationEnv(CTX);
  assert.deepEqual(Object.keys(env), [DELEGATION_ENV]);
  assert.deepEqual(parseDelegationContext(env[DELEGATION_ENV]), CTX);
});

test('parseDelegationContext: absent/torn/malformed input degrades to null', () => {
  for (const bad of [undefined, null, '', '{', '[]', '"text"', '{"taskId":"t"}', '{"description":"d"}'])
    assert.equal(parseDelegationContext(bad), null, JSON.stringify(bad));
});

test('parseDelegationContext: empty parent ids are tolerated (tests/RPC), agent defaults', () => {
  const parsed = parseDelegationContext(JSON.stringify({ parentPaneId: '', parentSessionId: '', taskId: 't', description: 'd' }));
  assert.deepEqual(parsed, { parentPaneId: '', parentSessionId: '', taskId: 't', description: 'd', agent: 'worker-default', lifecycle: 'persistent' });
});

test('parseDelegationContext: the lifetime is total — only `one-shot` survives, anything else is persistent', () => {
  const oneShot = parseDelegationContext(JSON.stringify({ ...CTX, lifecycle: 'one-shot' }));
  assert.equal(oneShot?.lifecycle, 'one-shot');
  for (const bad of ['forever', '', 7, null, undefined]) {
    const parsed = parseDelegationContext(JSON.stringify({ ...CTX, lifecycle: bad }));
    assert.equal(parsed?.lifecycle, 'persistent', JSON.stringify(bad));
  }
});

test('delegationFromRecord: non-object records are null, not an error', () => {
  for (const bad of [null, undefined, 'x', 7, []]) assert.equal(delegationFromRecord(bad), null);
  assert.deepEqual(delegationFromRecord({ ...CTX }), CTX);
});

test('buildDelegationSection: identity, self pane, and the delivery contract are all present', () => {
  const text = buildDelegationSection(CTX, 'wD:p2');
  assert.match(text, /master pane wD:p1 \(session a1b2c3d4\)/);
  assert.match(text, /Task: refactor auth flow\. Agent: reviewer\./);
  assert.match(text, /pane wD:p2 \(agentId "wD:p2"\)/);
  assert.match(text, /state the answer plainly/);
  assert.match(text, /`BLOCKED: <the decision or resource you need>`/);
  assert.doesNotMatch(text, /say exactly what blocks you/);
  // Unknown parent ids degrade to placeholders instead of empty strings.
  const bare = buildDelegationSection({ ...CTX, parentPaneId: '', parentSessionId: '' }, '');
  assert.match(bare, /master pane unknown pane \(session unknown session\)/);
  assert.doesNotMatch(bare, /agentId/);
});

test('foldDelegation: last branch entry wins; foreign/torn entries are skipped', () => {
  const entries = [
    { type: 'custom', customType: DELEGATION_CUSTOM_TYPE, data: { ...CTX, description: 'first' } },
    { type: 'custom', customType: 'piher.subs', data: { subs: [] } },
    { type: 'user', content: 'hi' },
    { type: 'custom', customType: DELEGATION_CUSTOM_TYPE, data: { taskId: 't-9', description: 'second', agent: 'coder' } },
    { type: 'custom', customType: DELEGATION_CUSTOM_TYPE, data: { broken: true } },
  ];
  assert.deepEqual(foldDelegation(entries), { parentPaneId: '', parentSessionId: '', taskId: 't-9', description: 'second', agent: 'coder', lifecycle: 'persistent' });
  assert.equal(foldDelegation([]), null);
  assert.equal(foldDelegation([{ type: 'custom', customType: DELEGATION_CUSTOM_TYPE, data: { broken: true } }]), null);
});

test('parseDelegationContext: the env delegationEnv builds roundtrips field for field', () => {
  const env = delegationEnv(CTX);
  assert.deepEqual(parseDelegationContext(env[DELEGATION_ENV]), CTX);
});

/* ── S14: the chain travels with the spawn, one level at a time ───────────── */
test('childChainOf: the chain a spawn is judged by is the chain it hands the child (S5b, S6)', () => {
  // One builder, so a spawn cannot be measured against a chain different from the one it passes down.
  // S14: the chain is the agents from the ROOT down, so a root's child joins two names: the root's own.
  assert.deepEqual(childChainOf(null, 'master', 'project-owner'), ['master', 'project-owner'],
    'the root is level 1 and its agent is the chain\u2019s first element');
  assert.equal(levelOf(null), 1, 'the root is level 1');
  const mid = { ...CTX, agent: 'tech-lead', chain: ['master', 'project-owner', 'tech-lead'] };
  assert.deepEqual(childChainOf(mid, 'tech-lead', 'worker-default'),
    ['master', 'project-owner', 'tech-lead', 'worker-default']);
  assert.equal(levelOf(mid), 3, 'a chain carries the root and this process, so its length IS the level');
  const viaDelegation = childDelegation({
    parent: mid, caller: 'tech-lead', parentPaneId: 't2', parentSessionId: 'mid-sess',
    taskId: 't-3', description: 'implement', agent: 'worker-default', lifecycle: 'persistent',
  });
  assert.deepEqual(viaDelegation.chain, childChainOf(mid, 'tech-lead', 'worker-default'),
    'the record carries exactly that chain');
  assert.equal(levelOf(viaDelegation), 4);
});

test('childDelegation: the root hands one chain and one root session down; each level adds one', () => {
  const rootSession = 'root-sess';
  // The root is not a child: its own session is the chain's beginning, and its agent the chain's first.
  const first = childDelegation({
    parent: null, caller: 'master', parentPaneId: 't1', parentSessionId: rootSession,
    taskId: 't-1', description: 'own a project', agent: 'project-owner', lifecycle: 'persistent',
  });
  assert.deepEqual(first.chain, ['master', 'project-owner'], 'the root\u2019s agent, then the child: level 2');
  assert.equal(levelOf(first), 2);
  assert.equal(first.rootSessionId, rootSession);
  assert.equal(first.agent, 'project-owner');

  // The delegating child spawns a worker: same root session, the chain grows by exactly one.
  const second = childDelegation({
    parent: first, caller: 'project-owner', parentPaneId: 't2', parentSessionId: 'mid-sess',
    taskId: 't-2', description: 'implement', agent: 'worker-default', lifecycle: 'one-shot',
  });
  assert.deepEqual(second.chain, ['master', 'project-owner', 'worker-default']);
  assert.equal(levelOf(second), 3);
  assert.equal(second.rootSessionId, rootSession, 'the root is named at every depth, never re-derived');
  assert.equal(second.parentSessionId, 'mid-sess', 'the pane that delegated it is its own parent, not the root');
  assert.equal(second.lifecycle, 'one-shot');

  // A record written before the chain existed still grows a correct one: its own agent is the parent.
  const legacy = childDelegation({
    parent: { ...CTX, parentSessionId: rootSession }, caller: 'project-owner',
    parentPaneId: 't3', parentSessionId: 'mid-sess',
    taskId: 't-3', description: 'review', agent: 'reviewer', lifecycle: 'persistent',
  });
  assert.deepEqual(legacy.chain, ['reviewer', 'reviewer'], 'one arrow per delegation, even from an old record');
  assert.equal(legacy.rootSessionId, rootSession, 'the old record’s parent session stands in for the root');

  // Nothing to name: a host that reports no session puts no empty key on the record.
  const anonymous = childDelegation({
    parent: null, caller: 'master', parentPaneId: '', parentSessionId: '',
    taskId: 't-4', description: 'x', agent: 'worker-default', lifecycle: 'persistent',
  });
  assert.equal('rootSessionId' in anonymous, false);
});

test('chain: it survives the env roundtrip, and a record without one reads back without one', () => {
  const ctx = childDelegation({
    parent: null, caller: 'master', parentPaneId: 't1', parentSessionId: 'root-sess',
    taskId: 't-9', description: 'refactor auth flow', agent: 'reviewer', lifecycle: 'persistent',
  });
  const env = delegationEnv(ctx);
  assert.deepEqual(parseDelegationContext(env[DELEGATION_ENV]), ctx);
  assert.deepEqual(parseDelegationContext(env[DELEGATION_ENV])?.chain, ['master', 'reviewer']);
  // A one-level chain says nothing extra: the pre-depth prompt section stays byte-identical.
  assert.doesNotMatch(buildDelegationSection(ctx, 'wD:p2'), /You are level/);
  const legacy = parseDelegationContext(JSON.stringify({
    parentPaneId: ctx.parentPaneId, parentSessionId: ctx.parentSessionId,
    taskId: ctx.taskId, description: ctx.description, agent: ctx.agent, lifecycle: ctx.lifecycle,
  }))!;
  assert.equal(buildDelegationSection(ctx, 'wD:p2'), buildDelegationSection(legacy, 'wD:p2'),
    'a record with no chain renders exactly the wording it always did');
});

test('buildDelegationSection: a chain longer than one level states the level and the one-way closure', () => {
  const deep = childDelegation({
    parent: null, caller: 'master', parentPaneId: 't1', parentSessionId: 'root-sess',
    taskId: 't-1', description: 'own a project', agent: 'project-owner', lifecycle: 'persistent',
  });
  const worker = childDelegation({
    parent: deep, caller: 'project-owner', parentPaneId: 't2', parentSessionId: 'mid-sess',
    taskId: 't-2', description: 'implement', agent: 'worker-default', lifecycle: 'persistent',
  });
  const text = buildDelegationSection(worker, 'wD:p9');
  assert.match(text, /You are level 3 of this chain \(the root is level 1\): master → project-owner → worker-default/);
  assert.match(text, /reaches the pane that spawned you, one level up, and never past it/);
  // ...and the delivery contract still follows it.
  assert.match(text, /state the answer plainly/);
});
