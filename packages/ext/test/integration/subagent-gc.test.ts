/** Board hygiene: gc-core decision tables (task tabs, terminals) and the plugin-level GC pass. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fakeWatch, fire, listTaskRecords, mountSubagent, runSubagent, runSubagentRejects, seedTaskDocuments,
  taskRow, terminalInfo, type TaskSeed,
} from '../test-utils.ts';
import type { TaskEntry } from '../../src/task-row.ts';
import { checkoutSpaceId } from '../../src/worktree.ts';
import type { CoreClientLike } from '../../src/core-client.ts';
import type { TerminalInfo } from '../../src/core-client.ts';
import { subtreeOf } from '../../src/core-client.ts';
import { interruptSubtree, planOrphanRecovery, reapSubtree } from '../../src/subagent-gc.ts';
import type { SubtreeCounts } from '../../src/task-row.ts';
import {
  decideCheckoutSpaces, formatIdleCheckoutNotice, shouldClosePane, shouldCloseTaskTab,
  type CheckoutRowLike, type GcEntryLike,
} from '../../src/gc-core.ts';
import * as gcCore from '../../src/gc-core.ts';
import { recordSpawn, spawnIndexPath, writeTaskRecord } from '../../src/task-store.ts';

const NOW = 1_000_000;
const TTL = 600_000;
const work = (over: Partial<GcEntryLike> = {}): GcEntryLike => ({
  kind: 'task',
  consumedAt: NOW - TTL - 1000,
  ...over,
});

test('shouldCloseTaskTab: closes only when every work pane finished and the grace TTL elapsed', () => {
  const tab = (over: Partial<GcEntryLike>, paneStatuses: string[], ms = TTL, now = NOW) =>
    shouldCloseTaskTab({ entries: [work(over)], paneStatuses, ttlMs: ms, now });
  assert.equal(tab({}, ['idle', 'unknown']), true);
  assert.equal(shouldCloseTaskTab({ entries: [], paneStatuses: ['idle'], ttlMs: TTL, now: NOW }), false, 'the main tab never closes');
  assert.equal(tab({ consumedAt: null }, ['working']), false, 'an undelivered report holds it');
  assert.equal(tab({ consumedAt: NOW - 1000 }, ['idle']), false, 'grace period');
  assert.equal(tab({ closedAt: NOW - TTL - 1000 }, ['idle']), true, 'a closed task needs no grace');
  assert.equal(tab({ kind: 'advisor', consumedAt: null }, ['working']), false);
  assert.equal(tab({}, ['blocked']), false, 'a human gate keeps the tab');
  assert.equal(tab({}, ['working']), false);
});

test('shouldClosePane: only a one-shot pane is reclaimed; a persistent worker is the master\'s', () => {
  const pane = (over: Partial<Parameters<typeof shouldClosePane>[0]> = {}) =>
    shouldClosePane({ prevTurnStart: NOW, consumedAt: NOW - 1000, status: 'idle', lifecycle: 'one-shot', ...over });
  // The same row as a persistent worker is never reclaimed: killing it buys nothing and costs a
  // cold start on the next `send`, reviving a conversation that was never over.
  assert.equal(pane({ lifecycle: 'persistent' }), false);
  assert.equal(pane({ lifecycle: undefined }), false);
  assert.equal(pane(), true);
  assert.equal(pane({ status: 'done' }), true);
  assert.equal(pane({ status: 'error' }), true);
  assert.equal(pane({ status: 'working' }), false);
  assert.equal(pane({ status: 'blocked' }), false);
  assert.equal(pane({ status: 'unknown' }), false);
  assert.equal(pane({ consumedAt: NOW + 500 }), false, 'consumed this turn keeps the notice visible');
  assert.equal(pane({ consumedAt: null }), false);
  const unlisted = pane({ consumedAt: null, status: undefined });
  assert.equal(unlisted, false, 'an unlisted terminal is not ours to close');
});

/* ── S17: reaping a subtree ─────────────────────────────────────── */

/** A fake board: terminals that exist, with the children of `id` walked the way the client does. */
function board(terminals: TerminalInfo[]) {
  const live = new Map(terminals.map((t) => [t.id, { ...t }]));
  const killed: string[] = [];
  /** Panes a kill leaves behind for one snapshot: what the confirmation must not paper over. */
  let stubborn: ReadonlySet<string> = new Set();
  const client = {
    descendants: async (id: string) => subtreeOf([...live.values()], id),
    listTerminals: async () => [...live.values()].filter((t) => t.state === 'live'),
    kill: async (id: string) => {
      killed.push(id);
      if (stubborn.has(id)) return; // the core accepted it and the pane is still there
      live.delete(id);
    },
    remove: async (id: string) => { if (!stubborn.has(id)) live.delete(id); },
  };
  return { client, killed, live, beStubborn: (ids: string[]) => { stubborn = new Set(ids); } };
}

const parent = (id: string, of: string | null) => terminalInfo({ id, parent: of, status: 'working' });

test('reapSubtree: the whole subtree goes, deepest first, and the close is confirmed by a fresh read (S17)', async () => {
  const b = board([
    parent('mid', 't0'), parent('w1', 'mid'), parent('w2', 'mid'), parent('g1', 'w1'), parent('elsewhere', 'other'),
  ]);
  const reap = await reapSubtree(b.client, 'mid');
  assert.deepEqual(reap, { killed: ['g1', 'w1', 'w2'], stillRunning: [], emptiedInRead: 2, reads: 2, unverified: false },
    'the second read found the subtree empty: that read is the evidence the answer rests on');
  assert.deepEqual(b.killed, ['g1', 'w1', 'w2', 'mid'],
    'deepest first, and the target last: a child never outlives the parent the walk went through');
  assert.deepEqual([...b.live.keys()], ['elsewhere'], 'nothing below it is running, and nothing else was touched');
});

test('reapSubtree: a worker has no descendants, so its close is exactly what it was', async () => {
  const b = board([parent('w1', 't0')]);
  assert.deepEqual(await reapSubtree(b.client, 'w1'),
    { killed: [], stillRunning: [], emptiedInRead: 1, reads: 1, unverified: false });
  assert.deepEqual(b.killed, ['w1']);
});

test('reapSubtree: the cascade is never trusted — a pane still running is retried, then reported', async () => {
  const b = board([parent('mid', 't0'), parent('w1', 'mid')]);
  b.beStubborn(['w1']);
  const reap = await reapSubtree(b.client, 'mid');
  assert.deepEqual(reap.killed, ['w1']);
  assert.deepEqual(reap.stillRunning, ['w1'], 'every round found it alive, so the last read states it');
  assert.equal(reap.unverified, false, 'a read that answered is a fact, not a guess');
  assert.ok(b.killed.filter((id) => id === 'w1').length <= 3, 'bounded rounds, not a loop');
});

test('reapSubtree: an unreadable subtree is unverified, and never reported as clean', async () => {
  const b = board([parent('mid', 't0'), parent('w1', 'mid')]);
  const blind = { ...b.client, descendants: async () => { throw new Error('core unreachable'); } };
  const reap = await reapSubtree(blind, 'mid');
  assert.deepEqual(reap, { killed: [], stillRunning: [], emptiedInRead: null, reads: 0, unverified: true },
    'the target is still retired, and what was below it is stated as unknown');
  assert.equal(reap.emptiedInRead, null, 'a blind reaper has no read to rest a claim on');
  assert.ok(b.killed.includes('mid'), 'the row\'s own pane is still closed');
});

test('reapSubtree: a child spawned inside the window is re-enumerated and closed, not missed (S17)', async () => {
  // An id list fixed before the first kill would neither close nor mention a worker that appears
  // while the reap runs, and would still report a clean tree. The reaper reads the subtree again after
  // every round, so what it closes is what it saw, and the last read is the evidence it reports.
  const b = board([parent('mid', 't0'), parent('w1', 'mid')]);
  const reads: string[][] = [];
  const client = {
    ...b.client,
    descendants: async (id: string) => {
      // The spawn that happens while the reap is closing what it found in the first round: it lands
      // before the second read, which is what must see it.
      if (reads.length === 1) b.live.set('w2-late', { ...parent('w2-late', 'mid') });
      const seen = await b.client.descendants(id);
      reads.push(seen.map((t) => t.id));
      return seen;
    },
  };
  const reap = await reapSubtree(client, 'mid');
  assert.deepEqual(reap.killed, ['w1', 'w2-late'], 'the late child is closed in the round that saw it');
  assert.deepEqual(reap.stillRunning, [], 'and the last listing finds nothing left');
  assert.equal(reap.emptiedInRead, 3, 'the read that came back empty is the one the answer may rest on');
  assert.deepEqual([...b.live.keys()], [], 'nothing below it is running, including what appeared mid-reap');
  assert.ok(reads.length >= 3, 'the reaper re-reads after its kills instead of trusting the first list');
});

test('reapSubtree: a subtree that keeps producing workers is never reported as gone (S17, U1)', async () => {
  // A cascade's completion is not observable from the call that causes it, so a count of kills is not
  // evidence that the tree is empty. A parent whose children keep appearing must leave the answer
  // saying it could not confirm the tree — never "its subtree went with it".
  const b = board([parent('mid', 't0')]);
  let spawned = 0;
  const client = {
    ...b.client,
    descendants: async (id: string) => {
      // One fresh worker per read: the bound runs out while reads still find somebody.
      spawned += 1;
      b.live.set(`w${spawned}`, { ...parent(`w${spawned}`, 'mid') });
      return b.client.descendants(id);
    },
  };
  const reap = await reapSubtree(client, 'mid');
  assert.equal(reap.emptiedInRead, null, 'no read found the subtree empty');
  assert.equal(reap.reads, 3, 'and the bound is what stopped it, not a clean tree');
  assert.equal(reap.killed.length, 3, 'every worker a read found was closed along the way');
});

test('interruptSubtree: every turn below stops, and no pane is taken away (S17)', async () => {
  const interrupted: string[] = [];
  const client = {
    descendants: async (id: string) => subtreeOf([
      terminalInfo({ id: 't0' }), terminalInfo({ id: 'mid', parent: 't0' }),
      terminalInfo({ id: 'w1', parent: 'mid' }), terminalInfo({ id: 'w2', parent: 'mid' }),
    ], id),
    interrupt: async (id: string) => { interrupted.push(id); return 'stopped' as const; },
  };
  assert.deepEqual(await interruptSubtree(client, 'mid'), { interrupted: ['w1', 'w2'], unverified: false });
  assert.deepEqual(interrupted, ['w1', 'w2'], 'the target\'s own turn is the caller\'s interrupt');

  const blind = { ...client, descendants: async () => { throw new Error('core unreachable'); } };
  assert.deepEqual(await interruptSubtree(blind, 'mid'), { interrupted: [], unverified: true });
});

/* ── plugin-level GC ────────────────────────────────────────────── */

const pane = (id: string): TerminalInfo => terminalInfo({ id, status: 'idle', labels: { 'herdr.tab': 'tMAIN' } });
const seedData = (paneId: string, cwd: string, over: TaskSeed = {}): TaskSeed => ({
  paneId, taskId: `task-${paneId}`, tabId: 'tMAIN', tabName: 'main', cwd, description: 'pane-gc regression',
  consumedAt: Date.now() - 120_000, createdAt: Date.now() - 150_000,
  lifecycle: 'one-shot', ...over,
});
const consumed = (paneId: string, cwd: string, over: TaskSeed = {}): TaskEntry =>
  taskRow(seedData(paneId, cwd, over));

/** Seeds `tasks`, runs one GC pass with `liveTerminals` in the children watch (and core's list),
 * then reports the retired terminal ids and the live board. */
async function gcPass(
  liveTerminals: string[],
  tasks: TaskEntry[],
): Promise<{ closed: string[] }> {
  const closed: string[] = [];
  const { root, pi } = await mountSubagent({
    client: {
      placementLabels: async () => ({ 'herdr.tab': 'tMAIN' }),
      listTerminals: async () => liveTerminals.map(pane),
      watchChildren: () => fakeWatch({ terminals: () => liveTerminals.map(pane) }),
      kill: async (id) => { closed.push(id); },
    },
    tasks,
  });
  try {
    await fire(pi, 'turn_start');
    return { closed };
  } finally {
    await root.fiber.dispose();
  }
}

test('orphan recovery: a settlement nobody consumed is named, a finished one is not (D)', () => {
  const spawns = [
    { taskId: 'waiting', paneId: 'p1', description: 'lead' },
    { taskId: 'known', paneId: 'p2', description: 'mine' },
    { taskId: 'read', paneId: 'p3', description: 'consumed' },
    { taskId: 'silent', paneId: 'p4', description: 'never reported' },
    { taskId: 'over', paneId: 'p5', description: 'closed' },
  ];
  const waiting = taskRow({ taskId: 'waiting', paneId: 'p1', description: 'lead', reportDelivered: { fingerprint: 'f', at: 1 } });
  const read = taskRow({ taskId: 'read', paneId: 'p3', description: 'consumed', consumedAt: 5, reportDelivered: { fingerprint: 'f', at: 1 } });
  const silent = taskRow({ taskId: 'silent', paneId: 'p4', description: 'never reported' });
  const over = taskRow({ taskId: 'over', paneId: 'p5', description: 'closed', closedAt: 9, reportDelivered: { fingerprint: 'f', at: 1 } });
  const rows = new Map([[waiting.taskId, waiting], [read.taskId, read], [silent.taskId, silent], [over.taskId, over]]);
  // `known` is this session's own row; the rest are the four ways a pointer is not a lost settlement.
  assert.deepEqual(planOrphanRecovery(spawns, rows, new Set(['known'])), [
    { taskId: 'waiting', paneId: 'p1', description: 'lead' },
  ]);
});

test('orphan recovery: session start names a settlement the previous session never consumed (D)', async () => {
  const master = mkdtempSync(join(tmpdir(), 'orphan-master-'));
  const child = mkdtempSync(join(tmpdir(), 'orphan-child-'));
  mkdirSync(join(master, '.git'), { recursive: true });
  mkdirSync(join(child, '.git'), { recursive: true });
  const taskId = 'orphan-1';
  // The worker reported after its master's session ended: the record holds a delivered report and
  // no consumed settlement, and the index is what tells the next session where that record lives.
  writeTaskRecord(child, taskRow({
    taskId, paneId: 'p-orphan', cwd: child, description: 'lead orphan',
    reportDelivered: { fingerprint: 'f', at: 1 },
  }));
  recordSpawn(master, taskId, { master, cwd: child, paneId: 'p-orphan', description: 'lead orphan', at: 1_000 });
  const { root, pi } = await mountSubagent({
    client: { listTerminals: async () => [] },
    deps: { getCwd: () => master, getSessionFile: () => null },
  });
  try {
    await fire(pi, 'session_start', { reason: 'startup' }, {});
    const said = pi.userSent.map((m) => String(m.content)).join('\n');
    assert.match(said, /Settlements never consumed in this workspace \(1\)/);
    assert.match(said, new RegExp(taskId));
    assert.match(said, /p-orphan/);
    assert.match(said, /orphan-child/);
  } finally {
    await root.fiber.dispose();
    rmSync(spawnIndexPath(master), { force: true });
    rmSync(master, { recursive: true, force: true });
    rmSync(child, { recursive: true, force: true });
  }
});

test('ownSubtreeCounts: the account means the same thing before and after a restart (S15)', async () => {
  // Memory holds the live rows, but a restore deliberately drops a closed one, and a previous run's
  // rows arrive from the records. A level whose child was closed before the restart must still count
  // it afterwards, or the same level reports 2 children in one process and 1 in the next.
  const cwd = mkdtempSync(join(tmpdir(), 'subtree-restart-'));
  mkdirSync(join(cwd, '.git'), { recursive: true });
  const paneGone = new Set<string>();
  const client = (): Partial<CoreClientLike> => ({
    getTerminal: async (id) => (paneGone.has(id) ? null : terminalInfo({ id, status: 'idle' })),
    listTerminals: async () => [...paneGone].map((id) => terminalInfo({ id, state: 'finished' })),
  });
  const sessionFile = join(cwd, 'sess-mid.jsonl');
  const seeds: TaskSeed[] = [
    // One child that reported and was closed, one that is still open and settled.
    { taskId: 'task-done', paneId: 'p2', description: 'finished and closed', cwd, consumedAt: 1_000, outcome: 'settled' },
    { taskId: 'task-open', paneId: 'p3', description: 'settled, still open', cwd, consumedAt: 2_000, outcome: 'settled' },
  ];
  seedTaskDocuments(sessionFile, seeds);
  const closed = { ...seeds[0]!, closedAt: 3_000 };
  seedTaskDocuments(sessionFile, [closed, seeds[1]!]);

  const read = async (withMemory: boolean): Promise<SubtreeCounts | null> => {
    const { root, pi, port } = await mountSubagent({
      client: client(),
      ...(withMemory ? { tasks: [taskRow(closed), taskRow(seeds[1]!)] } : {}),
      deps: { getSessionFile: () => sessionFile, getCwd: () => cwd },
    });
    try {
      // The second mount is a restart: no memory, one `session_start` that restores from the view.
      if (!withMemory) await fire(pi, 'session_start', {}, {});
      return port.current?.ownSubtreeCounts?.() ?? null;
    } finally {
      await root.fiber.dispose();
    }
  };
  const before = await read(true);
  const after = await read(false);
  assert.deepEqual(before, { spawned: 2, settled: 2, failed: 0, unaccounted: 0 });
  assert.deepEqual(after, before, 'the restored process reports the same account, closed child included');
});

test('GC pass: panes are reclaimed, tasks are not closed', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'pane-gc-'));
  const seeds = [seedData('pAlive', cwd), seedData('pGone', cwd)];
  mkdirSync(join(cwd, '.git'), { recursive: true });
  seedTaskDocuments(null, seeds);
  const before = listTaskRecords(cwd);
  const { closed } = await gcPass(['pAlive'], seeds.map(taskRow));
  assert.deepEqual(closed, ['pAlive'], 'the pane is retired');
  // Housekeeping frees panes but writes no rows: only `close` ends a task.
  assert.deepEqual(listTaskRecords(cwd), before);
});

test('GC pass: the master terminal is never collected, whatever the registry claims', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'pane-gc-self-'));
  const seeds = [seedData('t0', cwd)];
  mkdirSync(join(cwd, '.git'), { recursive: true });
  seedTaskDocuments(null, seeds);
  const before = listTaskRecords(cwd);
  const { closed } = await gcPass(['t0'], seeds.map(taskRow)); // t0 is the master itself
  assert.deepEqual(closed, [], 'kill must never target the master');
  assert.deepEqual(listTaskRecords(cwd), before, 'the row is left alone');
});

test('tasks: a worker whose pane is gone is listed as actionable, not dropped', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'pane-gc-zombie-'));
  const { root, pi } = await mountSubagent({
    client: { listTerminals: async () => [] },
    tasks: [taskRow({
      paneId: 'pZombie', taskId: 'task-zombie', cwd, description: 'zombie worker',
    })],
  });
  try {
    // No sweep settles it anymore: a vanished pane is unfinished work, shown as `no pane` until
    // the master closes it or sends it back to life.
    const text = (await runSubagent(pi, { action: 'list' }, cwd)).content[0]!.text;
    assert.match(text, /pZombie \[no pane\] \(task · persistent\) zombie worker/);
  } finally {
    await root.fiber.dispose();
  }
});

test('close: a delegating role\'s close leaves no descendant pane running (S17)', async () => {
  // One root, its delegating child, and two workers below that child — the smallest chain where a
  // close has to travel two levels and cannot rely on the core's cascade reporting itself.
  const cwd = mkdtempSync(join(tmpdir(), 'close-subtree-'));
  mkdirSync(join(cwd, '.git'), { recursive: true });
  const live = new Map([
    ['p-owner', terminalInfo({ id: 'p-owner', parent: 't0', status: 'idle' })],
    ['p-w1', terminalInfo({ id: 'p-w1', parent: 'p-owner', status: 'working' })],
    ['p-w2', terminalInfo({ id: 'p-w2', parent: 'p-owner', status: 'working' })],
    ['p-other', terminalInfo({ id: 'p-other', parent: 't-elsewhere', status: 'working' })],
  ]);
  const killed: string[] = [];
  const { root, pi } = await mountSubagent({
    client: {
      getTerminal: async (id) => live.get(id) ?? null,
      listTerminals: async () => [...live.values()].filter((t) => t.state === 'live'),
      kill: async (id) => { killed.push(id); live.delete(id); },
      remove: async (id) => { live.delete(id); },
    },
    tasks: [taskRow({
      paneId: 'p-owner', taskId: 'task-owner', cwd, kind: 'project-owner', description: 'the owner',
      consumedAt: Date.now(), outcome: 'settled', subtree: { kind: 'unaccounted' },
    })],
  });
  try {
    const closed = await runSubagent(pi, { action: 'close', agentId: 'p-owner' }, cwd);
    // Bottom-up: a worker never outlives the parent the enumeration walked through, and another tree's
    // worker is not this close's business.
    assert.deepEqual(killed, ['p-w1', 'p-w2', 'p-owner']);
    assert.deepEqual([...live.keys()], ['p-other'], 'no pane below it is running');
    assert.match(closed.content[0]!.text,
      /Its subtree went with it: 2 workers closed, and read 2 of its subtree found nothing below it\./);
    assert.match(closed.content[0]!.text, /close is final/);
    assert.deepEqual(closed.details?.subtreeClosed, ['p-w1', 'p-w2'], 'the answer names what it reaped');
  } finally {
    await root.fiber.dispose();
  }
});

test('close: a descendant the core will not close is reported, never assumed gone (S17)', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'close-stuck-'));
  mkdirSync(join(cwd, '.git'), { recursive: true });
  const live = new Map([
    ['p-owner', terminalInfo({ id: 'p-owner', parent: 't0', status: 'idle' })],
    ['p-stuck', terminalInfo({ id: 'p-stuck', parent: 'p-owner', status: 'working' })],
  ]);
  const { root, pi } = await mountSubagent({
    client: {
      getTerminal: async (id) => live.get(id) ?? null,
      listTerminals: async () => [...live.values()].filter((t) => t.state === 'live'),
      // A kill the core accepts and does not carry out: the pane is still listed afterwards.
      kill: async (id) => { if (id === 'p-owner') live.delete(id); },
      remove: async (id) => { if (id === 'p-owner') live.delete(id); },
    },
    tasks: [taskRow({
      paneId: 'p-owner', taskId: 'task-owner', cwd, kind: 'project-owner', description: 'the owner',
      consumedAt: Date.now(), outcome: 'settled',
    })],
  });
  try {
    const closed = await runSubagent(pi, { action: 'close', agentId: 'p-owner' }, cwd);
    assert.match(closed.content[0]!.text,
      /1 worker still listed below it after the close \(p-stuck\): the close did not reach them\./);
  } finally {
    await root.fiber.dispose();
  }
});

test('interrupt: a delegating role\'s interrupt reaches every turn below it (S17)', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'interrupt-subtree-'));
  const interrupted: string[] = [];
  const live = new Map([
    ['p-owner', terminalInfo({ id: 'p-owner', parent: 't0', status: 'working' })],
    ['p-w1', terminalInfo({ id: 'p-w1', parent: 'p-owner', status: 'working' })],
  ]);
  const { root, pi } = await mountSubagent({
    client: {
      getTerminal: async (id) => live.get(id) ?? null,
      listTerminals: async () => [...live.values()],
      interrupt: async (id) => { interrupted.push(id); return 'stopped' as const; },
    },
    tasks: [taskRow({
      paneId: 'p-owner', taskId: 'task-owner', cwd, kind: 'project-owner', description: 'the owner',
    })],
  });
  try {
    const out = await runSubagent(pi, { action: 'interrupt', agentId: 'p-owner' }, cwd);
    // Deepest first: the workers stop before the level that would otherwise see them keep working.
    assert.deepEqual(interrupted, ['p-w1', 'p-owner'], 'the turns below it, then the target');
    assert.deepEqual([...live.keys()], ['p-owner', 'p-w1'], 'interrupt is not cancel: no pane is taken away');
    assert.match(out.content[0]!.text, /Interrupted 1 worker below it as well\./);
  } finally {
    await root.fiber.dispose();
  }
});

test('interrupt: an idle delegating level still reaches the workers running below it (S17)', async () => {
  // The case the promise exists for: the level's own turn is over and its workers are still going. A
  // refusal first would leave exactly that tree running behind a message saying there is nothing to
  // stop, so the cascade runs and the refusal (about the target's own turn) says what it reached.
  const cwd = mkdtempSync(join(tmpdir(), 'interrupt-idle-'));
  const interrupted: string[] = [];
  const live = new Map([
    ['p-owner', terminalInfo({ id: 'p-owner', parent: 't0', status: 'idle' })],
    ['p-w1', terminalInfo({ id: 'p-w1', parent: 'p-owner', status: 'working' })],
    ['p-w2', terminalInfo({ id: 'p-w2', parent: 'p-owner', status: 'working' })],
  ]);
  const { root, pi } = await mountSubagent({
    client: {
      getTerminal: async (id) => live.get(id) ?? null,
      listTerminals: async () => [...live.values()],
      interrupt: async (id) => { interrupted.push(id); return 'stopped' as const; },
    },
    tasks: [taskRow({
      paneId: 'p-owner', taskId: 'task-owner', cwd, kind: 'project-owner', description: 'the owner',
    })],
  });
  try {
    const refusal = await runSubagentRejects(pi, { action: 'interrupt', agentId: 'p-owner' }, cwd);
    assert.match(refusal, /has no running turn \(its agent reports idle\)/,
      'the target itself had nothing to stop, and that is still a refusal');
    assert.deepEqual(interrupted, ['p-w1', 'p-w2'],
      'but the two workers below it were stopped: the refusal came after the cascade');
    assert.match(refusal, /Interrupted 2 workers below it as well\./,
      'and the refusal states what it reached instead of hiding it');
    assert.deepEqual([...live.keys()], ['p-owner', 'p-w1', 'p-w2'], 'no pane is taken away by an interrupt');
  } finally {
    await root.fiber.dispose();
  }
});

test('close: a subtree that kept producing workers is never announced as gone (S17)', async () => {
  // The claim in the answer must be earned by a read, not by a count of kills: the same reap that
  // closes three workers says the tree was not confirmed empty when no read found it so.
  const cwd = mkdtempSync(join(tmpdir(), 'close-unconfirmed-'));
  mkdirSync(join(cwd, '.git'), { recursive: true });
  let spawned = 0;
  const live = new Map([
    ['p-owner', terminalInfo({ id: 'p-owner', parent: 't0', status: 'idle' })],
  ]);
  const { root, pi } = await mountSubagent({
    client: {
      getTerminal: async (id) => live.get(id) ?? null,
      listTerminals: async () => [...live.values()].filter((t) => t.state === 'live'),
      // A worker appears for every read of the subtree, and every kill takes it down — so nothing is
      // left running, and still no read ever saw the tree empty.
      descendants: async (id: string) => {
        if (id === 'p-owner') {
          spawned += 1;
          live.set(`p-w${spawned}`, terminalInfo({ id: `p-w${spawned}`, parent: 'p-owner' }));
        }
        return subtreeOf([...live.values()].filter((t) => t.state === 'live'), id);
      },
      kill: async (id) => { live.delete(id); },
      remove: async (id) => { live.delete(id); },
    },
    tasks: [taskRow({
      paneId: 'p-owner', taskId: 'task-owner', cwd, kind: 'project-owner', description: 'the owner',
      consumedAt: Date.now(), outcome: 'settled',
    })],
  });
  try {
    const closed = await runSubagent(pi, { action: 'close', agentId: 'p-owner' }, cwd);
    const text = closed.content[0]!.text;
    assert.doesNotMatch(text, /Its subtree went with it/, 'a count of kills is not evidence the tree is empty');
    assert.match(text, /Its subtree is not confirmed gone: 3 reads of it still found workers/);
    assert.match(text, /anything below it now is outside what this close could see/);
  } finally {
    await root.fiber.dispose();
  }
});

test('planChannelCheck: gone with the private socket', () => {
  // P5 deleted the ping this planned: a follow-up is a document write now (spec S15), so there is no
  // per-worker channel to lose and no heartbeat to announce it.
  assert.equal('planChannelCheck' in gcCore, false);
  assert.equal('formatDeadChannelNotice' in gcCore, false);
});

test('decideCheckoutSpaces: an empty window closes, a finished-but-open one only gets a reminder', () => {
  const path = '/home/u/.herdr/worktrees/piher/probe';
  const row = (over: Partial<GcEntryLike> = {}): CheckoutRowLike => ({ ...work(over), worktreePath: path });
  const decide = (rows: ReturnType<typeof row>[], remindedAt?: Map<string, number>) =>
    decideCheckoutSpaces({ rows, ttlMs: TTL, now: NOW, remindedAt });

  // Every row closed → the space is an empty window: cleanup, no reminder.
  const shut = { closedAt: NOW - TTL - 1000 };
  assert.deepEqual(decide([row(shut), row(shut)]), { close: [path], remind: [] });
  // A finished row nobody closed keeps its window: a reminder, never a close.
  assert.deepEqual(decide([row()]), { close: [], remind: [{ path, since: NOW - TTL - 1000 }] });
  // One live sibling is enough to hold both decisions.
  assert.deepEqual(decide([row(shut), row({ consumedAt: null })]), { close: [], remind: [] });
  // The grace window still runs.
  assert.deepEqual(decide([row({ consumedAt: NOW - 1000 })]), { close: [], remind: [] });
  // One reminder per settlement: the same `since` never fires twice.
  const once = new Map([[path, NOW - TTL - 1000]]);
  assert.deepEqual(decide([row()], once), { close: [], remind: [] });
  // A revive that settles again is new activity, so it may remind again.
  assert.deepEqual(decide([row({ consumedAt: NOW - TTL - 500 })], once).remind.length, 1);
  // Rows with no checkout take no part in the sweep.
  assert.deepEqual(decide([{ ...work(), worktreePath: null }]), { close: [], remind: [] });
  assert.equal(decideCheckoutSpaces({ rows: [row()], ttlMs: 0, now: NOW }).remind.length, 0, 'ttl 0 disables the reminder');

  const notice = formatIdleCheckoutNotice({ name: 'probe', minutes: 10, panes: ['p2', 'p3'] });
  assert.match(notice, /checkout probe has had no running subagent for 10 min \(p2, p3\)/);
  assert.match(notice, /stays open/);
  assert.match(notice, /subagent action:"close"/);
});

/** A checkout sweep pass: one row per worker, all in the same checkout. */
async function checkoutPass(tasks: TaskEntry[], passes = 1): Promise<{
  closed: string[]; notices: string[];
}> {
  const closed: string[] = [];
  const notices: string[] = [];
  const { root, pi } = await mountSubagent({
    client: {
      placementLabels: async () => ({ 'herdr.tab': 'tMAIN' }),
      listTerminals: async () => [],
      watchChildren: () => fakeWatch({ terminals: () => [] }),
      kill: async () => {},
    },
    deps: {
      checkoutSpace: { close: async (id: string) => { closed.push(id); return null; } },
      // Pushing the text IS the master reading it, so the fake says pi accepted the message.
      deliverNotice: async (content: string, _paneId?: string, _card?: unknown, onAccepted?: () => void) => {
        notices.push(content);
        onAccepted?.();
      },
    },
    tasks,
  });
  try {
    for (let i = 0; i < passes; i += 1) await fire(pi, 'turn_start');
    return { closed, notices };
  } finally {
    await root.fiber.dispose();
  }
}

test('GC pass: a checkout with a finished-but-open worker is reminded once and kept', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'checkout-gc-'));
  const path = join(cwd, 'probe');
  const wt = { path, branch: 'probe' };
  const old = Date.now() - 700_000;
  const rows = [
    consumed('p2', path, { tabId: '', worktree: wt, consumedAt: old }),
    consumed('p3', path, { tabId: '', taskId: 'task-p3', worktree: wt, consumedAt: old }),
  ];
  const { closed, notices } = await checkoutPass(rows, 2);
  assert.deepEqual(closed, [], 'an idle worker keeps its window: space.close ends its terminal');
  assert.equal(notices.length, 1, 'the reminder is delivered once, not every tick');
  assert.match(notices[0]!, /checkout probe has had no running subagent for 10 min/);
});

test('GC pass: a checkout whose workers are all closed has its space closed', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'checkout-gc-closed-'));
  const path = join(cwd, 'probe');
  const wt = { path, branch: 'probe' };
  const rows = [consumed('p2', path, { tabId: '', worktree: wt, closedAt: Date.now() - 600_000 })];
  const { closed, notices } = await checkoutPass(rows);
  assert.deepEqual(closed, [checkoutSpaceId(path)], 'an empty window is cleanup, not a decision');
  assert.deepEqual(notices, []);
});
