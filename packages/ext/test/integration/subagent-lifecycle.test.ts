/** Subagent lifecycle: task restore, orphan recovery, explicit retire/interrupt and subtree reaps. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fire, mountSubagent, runSubagent, runSubagentRejects, seedTaskDocuments,
  taskRow, terminalInfo, type TaskSeed,
} from '../test-utils.ts';
import type { CoreClientLike } from '../../src/core-client.ts';
import type { TerminalInfo } from '../../src/core-client.ts';
import { subtreeOf } from '../../src/core-client.ts';
import { interruptSubtree, planOrphanRecovery, reapSubtree } from '../../src/subagent-lifecycle.ts';
import type { SubtreeCounts } from '../../src/task-row.ts';
import { readTaskRecord, recordSpawn, repoTasksDir, spawnIndexPath, taskRecordPath, writeTaskRecord } from '../../src/task-store.ts';
import { planNoticeWake } from '../../src/settle-wake-core.ts';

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

test('reapSubtree: the whole subtree goes, deepest first, and the retire is confirmed by a fresh read (S17)', async () => {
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

test('reapSubtree: a worker has no descendants, so its retire is exactly what it was', async () => {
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

test('orphan recovery: a settlement nobody consumed is named, a finished one is not (D)', () => {
  const spawns = [
    { taskId: 'waiting', paneId: 'p1', description: 'lead' },
    { taskId: 'known', paneId: 'p2', description: 'mine' },
    { taskId: 'read', paneId: 'p3', description: 'consumed' },
    { taskId: 'silent', paneId: 'p4', description: 'never reported' },
    { taskId: 'over', paneId: 'p5', description: 'retired' },
  ];
  const waiting = taskRow({ taskId: 'waiting', paneId: 'p1', description: 'lead', reportDelivered: { fingerprint: 'f', at: 1 } });
  const read = taskRow({ taskId: 'read', paneId: 'p3', description: 'consumed', consumedAt: 5, reportDelivered: { fingerprint: 'f', at: 1 } });
  const silent = taskRow({ taskId: 'silent', paneId: 'p4', description: 'never reported' });
  const over = taskRow({ taskId: 'over', paneId: 'p5', description: 'retired', retiredAt: 9, reportDelivered: { fingerprint: 'f', at: 1 } });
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
    assert.ok(said.includes(taskRecordPath(repoTasksDir(child), taskId)), `names the record path: ${said}`);
  } finally {
    await root.fiber.dispose();
    rmSync(spawnIndexPath(master), { force: true });
    rmSync(master, { recursive: true, force: true });
    rmSync(child, { recursive: true, force: true });
  }
});

test('ownSubtreeCounts: the account means the same thing before and after a restart (S15)', async () => {
  // Memory holds the live rows, but a restore deliberately drops a retired one, and a previous run's
  // rows arrive from the records. A level whose child was retired before the restart must still count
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
    // One child that reported and was retired, one that is still open and settled.
    { taskId: 'task-done', paneId: 'p2', description: 'finished and retired', cwd, consumedAt: 1_000, outcome: 'settled' },
    { taskId: 'task-open', paneId: 'p3', description: 'settled, still open', cwd, consumedAt: 2_000, outcome: 'settled' },
  ];
  seedTaskDocuments(sessionFile, seeds);
  const retired = { ...seeds[0]!, retiredAt: 3_000 };
  seedTaskDocuments(sessionFile, [retired, seeds[1]!]);

  const read = async (withMemory: boolean): Promise<SubtreeCounts | null> => {
    const { root, pi, port } = await mountSubagent({
      client: client(),
      ...(withMemory ? { tasks: [taskRow(retired), taskRow(seeds[1]!)] } : {}),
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
  assert.deepEqual(after, before, 'the restored process reports the same account, retired child included');
});

test('restore: a row whose pane is gone is observed dead and does not hold the wake frontier', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'restore-gone-'));
  mkdirSync(join(cwd, '.git'), { recursive: true });
  const sessionFile = join(cwd, 'sess-gone.jsonl');
  const taskId = 'task-stale-review';
  seedTaskDocuments(sessionFile, [{
    taskId, paneId: 'p-stale', tabId: '', tabName: '', cwd, description: 'stale reviewer',
    lifecycle: 'one-shot', sessionFile: null, createdAt: 1_000,
  }]);
  const { root, pi, port } = await mountSubagent({
    deps: { getCwd: () => cwd, getSessionFile: () => sessionFile },
  });
  try {
    await fire(pi, 'session_start', { reason: 'reload' }, {});
    assert.equal(readTaskRecord(cwd, taskId)?.gen.consumedAt ?? null, null, 'a gone pane is resume work, not a new settlement');
    const counts = port.current?.pendingWakeCounts?.(new Set()) ?? { barrierPending: -1, totalPending: -1 };
    assert.deepEqual(counts, { barrierPending: 0, totalPending: 0 }, 'a dead-pane row is not a barrier');
    assert.deepEqual(
      planNoticeWake({ info: { kind: 'settled', blocking: true }, barrierPendingAfter: counts.barrierPending, totalPendingAfter: counts.totalPending }),
      { wake: true },
      'so the next live settlement wakes the master instead of storing silently',
    );
    assert.deepEqual(port.current?.listRunningSubs(), [], 'a dead row does not read as running');
  } finally {
    await root.fiber.dispose();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('pending wake counts and the running list ignore an observed dead pane, keeping live siblings', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'dead-pane-pending-'));
  mkdirSync(join(cwd, '.git'), { recursive: true });
  const stale = taskRow({
    taskId: 'task-stale', paneId: 'p-stale', cwd, description: 'stale reviewer', lifecycle: 'one-shot',
  });
  const live = taskRow({
    taskId: 'task-live', paneId: 'p-live', cwd, description: 'live worker', lifecycle: 'persistent', blocking: true,
  });
  const { root, pi, port } = await mountSubagent({
    client: {
      getTerminal: async (id) => id === 'p-live'
        ? terminalInfo({ id, state: 'live', status: 'working' })
        : null,
    },
    deps: { initialTasks: [stale, live], getCwd: () => cwd, getSessionFile: () => null },
  });
  try {
    const listed = (await runSubagent(pi, { action: 'list' }, cwd)).content[0]!.text;
    assert.match(listed, /p-stale \[no pane [^\]]+\]/, 'the dead row is still listed, never dropped');
    assert.deepEqual(
      port.current?.listRunningSubs().map((s) => s.paneId),
      ['p-live'],
      'only the live sibling still reads as running',
    );
    assert.deepEqual(
      port.current?.pendingWakeCounts?.(new Set()),
      { barrierPending: 1, totalPending: 1 },
      'the dead pane is not a barrier; the live sibling still is',
    );
    assert.deepEqual(
      port.current?.pendingWakeCounts?.(new Set(['p-live'])),
      { barrierPending: 0, totalPending: 0 },
      'so a live worker\'s settlement closes the frontier instead of storing silently',
    );
  } finally {
    await root.fiber.dispose();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('tasks: a worker whose pane is gone is listed as actionable, not dropped', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'pane-gone-zombie-'));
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
    assert.match(text, /pZombie \[no pane [^\]]+\] \(task · persistent\) zombie worker/);
  } finally {
    await root.fiber.dispose();
  }
});

test('retire: a delegating agent\'s retire leaves no descendant pane running (S17)', async () => {
  // One root, its delegating child, and two workers below that child — the smallest chain where a
  // retire has to travel two levels and cannot rely on the core's cascade reporting itself.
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
    const retired = await runSubagent(pi, { action: 'retire', agentId: 'p-owner' }, cwd);
    // Bottom-up: a worker never outlives the parent the enumeration walked through, and another tree's
    // worker is not this retire's business.
    assert.deepEqual(killed, ['p-w1', 'p-w2', 'p-owner']);
    assert.deepEqual([...live.keys()], ['p-other'], 'no pane below it is running');
    assert.match(retired.content[0]!.text,
      /Its subtree went with it: 2 workers retired, and read 2 of its subtree found nothing below it\./);
    assert.match(retired.content[0]!.text, /retire is final/);
    assert.deepEqual(retired.details?.subtreeRetired, ['p-w1', 'p-w2'], 'the answer names what it reaped');
  } finally {
    await root.fiber.dispose();
  }
});

test('retire: a descendant the core will not retire is reported, never assumed gone (S17)', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'retire-stuck-'));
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
    const retired = await runSubagent(pi, { action: 'retire', agentId: 'p-owner' }, cwd);
    assert.match(retired.content[0]!.text,
      /1 worker still listed below it after the retire \(p-stuck\): the retire did not reach them\./);
  } finally {
    await root.fiber.dispose();
  }
});

test('interrupt: a delegating agent\'s interrupt reaches every turn below it (S17)', async () => {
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

test('retire: a subtree that kept producing workers is never announced as gone (S17)', async () => {
  // The claim in the answer must be earned by a read, not by a count of kills: the same reap that
  // closes three workers says the tree was not confirmed empty when no read found it so.
  const cwd = mkdtempSync(join(tmpdir(), 'retire-unconfirmed-'));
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
    const retired = await runSubagent(pi, { action: 'retire', agentId: 'p-owner' }, cwd);
    const text = retired.content[0]!.text;
    assert.doesNotMatch(text, /Its subtree went with it/, 'a count of kills is not evidence the tree is empty');
    assert.match(text, /Its subtree is not confirmed gone: 3 reads of it still found workers/);
    assert.match(text, /anything below it now is outside what this retire could see/);
  } finally {
    await root.fiber.dispose();
  }
});
