import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSpawnSerializer } from '../src/spawn-queue.ts';

/** A clock that only moves when the serializer sleeps, so the test asserts the spacing itself. */
function fakeClock(): {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  sleeps: number[];
  advance: (ms: number) => void;
} {
  let t = 0;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    sleeps,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

const tick = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

test('a burst of starts is spaced by the interval, not by how long each one takes', async () => {
  const clock = fakeClock();
  const started: number[] = [];
  const q = createSpawnSerializer(2000, { now: clock.now, sleep: clock.sleep });
  const spawn = (takes: number): Promise<void> =>
    q.run(async () => {
      started.push(clock.now());
      clock.advance(takes);
    });
  await Promise.all([spawn(100), spawn(100), spawn(100)]);
  assert.deepEqual(started, [0, 2000, 4000], 'each start waits for the interval since the last');
});

test('a spawn does not queue behind another spawn still running: the gap is about starts', async () => {
  // The admission rule this protects: a spawn may not wait out another spawn's readiness budget.
  const clock = fakeClock();
  const started: string[] = [];
  const q = createSpawnSerializer(1000, { now: clock.now, sleep: clock.sleep });
  let finishSlow!: () => void;
  const slow = q.run(async () => {
    started.push('slow');
    await new Promise<void>((resolve) => { finishSlow = resolve; });
    started.push('slow-done');
  });
  await tick();
  const fast = q.run(async () => { started.push('fast'); });
  await fast;
  assert.deepEqual(started, ['slow', 'fast'], 'the second start did not wait for the first to finish');
  finishSlow();
  await slow;
  assert.deepEqual(started, ['slow', 'fast', 'slow-done']);
});

test('a spawn that throws fails alone: the queue survives and the next one starts on schedule', async () => {
  const clock = fakeClock();
  const q = createSpawnSerializer(1000, { now: clock.now, sleep: clock.sleep });
  const failed = q.run(async () => {
    throw new Error('the pane never came up');
  });
  await assert.rejects(failed, /pane never came up/);
  assert.equal(await q.run(async () => 'ok'), 'ok', 'and the next spawn runs');
  assert.deepEqual(clock.sleeps, [1000], 'spaced from the failed start, not wedged behind it');
});

test('interval 0 runs spawns back to back: the knob can turn the spacing off', async () => {
  const clock = fakeClock();
  const order: string[] = [];
  const q = createSpawnSerializer(0, { now: clock.now, sleep: clock.sleep });
  await Promise.all([
    q.run(async () => { order.push('a'); }),
    q.run(async () => { order.push('b'); }),
  ]);
  assert.deepEqual(order, ['a', 'b']);
  assert.deepEqual(clock.sleeps, [], 'no waiting at all');
});

test('one spawn pays no wait: the first start is never delayed', async () => {
  const clock = fakeClock();
  const q = createSpawnSerializer(5000, { now: clock.now, sleep: clock.sleep });
  assert.equal(await q.run(async () => clock.now()), 0);
  assert.deepEqual(clock.sleeps, []);
});
