/**
 * P5 correction findings: cancelled terminal facts are never owed, row ids are unique per fact,
 * terminal replay never flushes settlement debts alone, and terminal facts are deduped by durable
 * identity across adoption/replay.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TerminalInfo } from '../src/core-client.ts';
import { createNoticeService } from '../src/notice-service.ts';
import { fakeCore, fakePi, mountTerminal, runTerminal, terminalInfo, type FakePi } from './test-utils.ts';

async function waitFor(cond: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function tempRepo(): { path: string; dispose: () => void } {
  const path = mkdtempSync(join(tmpdir(), 'piher-notice-correction-'));
  mkdirSync(join(path, '.git'));
  return { path, dispose: () => rmSync(path, { recursive: true, force: true }) };
}

function sentText(pi: FakePi): string[] {
  return [
    ...pi.sent.map((entry) => String(entry.msg.content ?? '')),
    ...pi.userSent.map((entry) => entry.content),
  ];
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

test('a cancelled terminal fact with a body is never owed or delivered after kill/rm', async () => {
  const repo = tempRepo();
  try {
    const pi = fakePi();
    let busy = true;
    const service = createNoticeService({
      pi,
      client: fakeCore(),
      getSessionId: () => 'sess-cancel-owed',
      getCwd: () => repo.path,
      isBusy: () => busy,
      cardsRendered: true,
    });
    service.publishTerminal({
      kind: 'exit', terminalId: 't7', startedAt: 900, key: 'exit:t7:900',
      content: 'Terminal build@t7 exited with code 0.',
      details: { handle: 'build@t7' },
      wake: true,
      row: { id: 'build@t7#exit:t7:900', description: 'make', outcome: 'exited', body: 'tail line' },
    });
    service.cancelTerminal({ id: 't7', startedAt: 900 });
    busy = false;
    await service.flush('followUp');
    assert.deepEqual(sentText(pi), [], 'the cancelled terminal notice and its body are never sent');
    await service.flush('followUp');
    assert.deepEqual(sentText(pi), [], 'a later flush does not resurrect the cancelled body');
  } finally {
    repo.dispose();
  }
});

test('a batch with check-in then exit keeps unique row ids and preserves the withheld exit body', async () => {
  const repo = tempRepo();
  const terminals: TerminalInfo[] = [];
  let version = 0;
  const waiters = new Set<() => void>();
  const watch = {
    connected: true,
    ready: async () => true,
    get: (id: string) => terminals.find((terminal) => terminal.id === id),
    list: () => [...terminals],
    version: () => version,
    changed: async (_id: string, since: number) => {
      if (version > since) return true;
      await new Promise<void>((resolve) => { waiters.add(resolve); });
      return true;
    },
    close: () => {},
  };
  const bump = (): void => {
    version += 1;
    for (const resolve of waiters) resolve();
    waiters.clear();
  };
  try {
    const pi = fakePi();
    let busy = true;
    const clientOverrides = {
      placementLabels: async () => ({}),
      run: async (opts: { cwd?: string; labels?: Record<string, string> }) => {
        const info = terminalInfo({ id: 't77', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id: string) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watch,
      setLabels: async (labels: Record<string, string | null>, terminalId?: string) => {
        const target = terminals.find((terminal) => terminal.id === terminalId);
        if (!target) return;
        for (const [key, value] of Object.entries(labels)) {
          if (value === null) delete target.labels[key];
          else target.labels[key] = value;
        }
      },
    };
    const notice = createNoticeService({
      pi,
      client: fakeCore(clientOverrides),
      getSessionId: () => 'sess-duplicate-ids',
      getCwd: () => repo.path,
      isBusy: () => busy,
      cardsRendered: true,
      bodyBudgetBytes: 40,
    });
    const mounted = await mountTerminal({
      pi,
      client: clientOverrides,
      deps: {
        notice,
        getSessionId: () => 'sess-duplicate-ids',
        getCwd: () => repo.path,
        policy: { minTimeoutS: 0 },
      },
    });
    try {
      const started = await runTerminal(pi, {
        action: 'run', command: 'make', name: 'build', cwd: '/repo', timeout_s: 0,
      });
      const logPath = (started.details as { logPath?: string }).logPath;
      assert.ok(logPath, 'the run reports its log path');
      writeFileSync(logPath!, 'still here\n');
      await waitFor(() => notice.ledger.terminalEvents().length === 1);

      writeFileSync(logPath!, `${'x'.repeat(80)}\n`);
      terminals[0] = { ...terminals[0]!, state: 'finished', exitCode: 0 };
      bump();
      await waitFor(() => notice.ledger.terminalEvents().length === 2);

      busy = false;
      await notice.flush('followUp');
      const first = sentText(pi);
      assert.equal(first.length, 1, 'one batch was delivered');
      assert.match(first[0]!, /build@t77#checkin:t77:\d+ · make · check-in/);
      assert.match(first[0]!, /build@t77#exit:t77:\d+ · make · exited/);
      assert.match(first[0]!, /still here/, 'the small check-in body travelled inline');
      assert.doesNotMatch(first[0]!, /x{80}/, 'the exit body was withheld');
      assert.match(first[0]!, /withheld above/, 'and the promise names it as owed');

      await notice.flush('followUp');
      const second = sentText(pi);
      assert.equal(second.length, 2, 'the withheld exit body arrives by itself');
      assert.match(second[1]!, /build@t77#exit:t77:\d+ · terminal output sent earlier/);
      assert.match(second[1]!, /x{80}/);
    } finally {
      await mounted.root.fiber.dispose();
    }
  } finally {
    repo.dispose();
  }
});

test('terminal replay with no terminal facts does not flush an unread settlement debt alone', async () => {
  const repo = tempRepo();
  try {
    const pi = fakePi();
    const service = createNoticeService({
      pi,
      client: fakeCore({
        docGet: async (name) => name === 'piher.rep.p2'
          ? { value: { taskId: 'task-a', turn: 1, stopReason: 'stop', session: null, text: 'REPORT: do not send yet', at: 1000 }, version: 1 }
          : { value: null, version: 0 },
      }),
      getSessionId: () => 'sess-reload-debt',
      getCwd: () => repo.path,
      isBusy: () => false,
      cardsRendered: true,
    });
    service.ledger.append({
      at: 1_000, taskId: 'task-a', pane: 'p2', turn: 1, kind: 'settled', payloadRef: 'piher.rep.p2',
    });
    assert.deepEqual(sentText(pi), []);

    // A reload: the terminal plugin runs first and has no terminal facts of its own.
    const reloadedPi = fakePi();
    const reloaded = createNoticeService({
      pi: reloadedPi,
      client: fakeCore({
        docGet: async (name) => name === 'piher.rep.p2'
          ? { value: { taskId: 'task-a', turn: 1, stopReason: 'stop', session: null, text: 'REPORT: do not send yet', at: 1000 }, version: 1 }
          : { value: null, version: 0 },
      }),
      getSessionId: () => 'sess-reload-debt',
      getCwd: () => repo.path,
      isBusy: () => false,
      cardsRendered: true,
    });
    await reloaded.replayUnreadTerminal();
    assert.deepEqual(sentText(reloadedPi), [], 'the unread settlement row/body stays for replaySettlements');
    assert.equal(reloaded.ledger.deliveredSeq(), 0, 'and no cursor moved');
  } finally {
    repo.dispose();
  }
});

test('a terminal fact accepted above an unread settlement is not replayed again', async () => {
  const repo = tempRepo();
  try {
    const pi = fakePi();
    const service = createNoticeService({
      pi,
      client: fakeCore(),
      getSessionId: () => 'sess-accepted-gap',
      getCwd: () => repo.path,
      isBusy: () => false,
      cardsRendered: true,
    });
    // Earlier unread settlement holds the contiguous cursor at zero.
    service.ledger.append({ at: 1_000, taskId: 'task-a', pane: 'p2', turn: 1, kind: 'settled' });
    service.publishTerminal({
      kind: 'blocked', terminalId: 't7', startedAt: 900, key: 'blocked:t7:900:1:trust:',
      content: 'Terminal build@t7 is blocked.', details: { handle: 'build@t7', blocked: true }, wake: true,
      row: { id: 'build@t7#blocked:t7:900:1:trust:', description: 'make', outcome: 'blocked', body: null },
    });
    await tick();
    assert.equal(sentText(pi).length, 1, 'the terminal fact went out once');
    assert.equal(service.ledger.deliveredSeq(), 0, 'the earlier settlement still holds the prefix');
    service.publishTerminal({
      kind: 'blocked', terminalId: 't7', startedAt: 900, key: 'blocked:t7:900:1:trust:',
      content: 'Terminal build@t7 is blocked.', details: { handle: 'build@t7', blocked: true }, wake: true,
      row: { id: 'build@t7#blocked:t7:900:1:trust:', description: 'make', outcome: 'blocked', body: null },
    });
    await service.replayUnreadTerminal();
    await tick();
    assert.equal(sentText(pi).length, 1, 'its own acceptance dedupes the re-publish and replay');
  } finally {
    repo.dispose();
  }
});

test('a reloaded unread terminal fact is queued once across adopt/re-publish and replay', async () => {
  const repo = tempRepo();
  try {
    const firstPi = fakePi();
    const first = createNoticeService({
      pi: firstPi,
      client: fakeCore(),
      getSessionId: () => 'sess-reload-dup',
      getCwd: () => repo.path,
      isBusy: () => true,
      cardsRendered: true,
    });
    const input = {
      kind: 'exit' as const, terminalId: 't7', startedAt: 900, key: 'exit:t7:900',
      content: 'Terminal build@t7 finished.', details: { handle: 'build@t7' }, wake: true,
      row: { id: 'build@t7#exit:t7:900', description: 'make', outcome: 'exited' as const, body: null },
    };
    first.publishTerminal(input);
    assert.deepEqual(sentText(firstPi), [], 'the unread fact stayed buffered before the reload');

    const secondPi = fakePi();
    const second = createNoticeService({
      pi: secondPi,
      client: fakeCore(),
      getSessionId: () => 'sess-reload-dup',
      getCwd: () => repo.path,
      isBusy: () => false,
      cardsRendered: true,
    });
    // Reload: adoption re-observes the finished terminal and re-publishes the same fact, then the
    // terminal plugin replays the ledger's unread terminal facts.
    second.publishTerminal(input);
    await second.replayUnreadTerminal();
    await tick();
    assert.equal(sentText(secondPi).length, 1, 'the durable fact is delivered once, not twice');
  } finally {
    repo.dispose();
  }
});

test('terminal replay does not pay an unread settlement body ahead of its row', async () => {
  const repo = tempRepo();
  try {
    const firstPi = fakePi();
    const first = createNoticeService({
      pi: firstPi,
      client: fakeCore(),
      getSessionId: () => 'sess-replay-order',
      getCwd: () => repo.path,
      isBusy: () => true,
      cardsRendered: true,
    });
    first.ledger.append({
      at: 1_000, taskId: 'task-a', pane: 'p2', turn: 1, kind: 'settled', payloadRef: 'piher.rep.p2',
    });
    first.publishTerminal({
      kind: 'exit', terminalId: 't7', startedAt: 900, key: 'exit:t7:900',
      content: 'Terminal build@t7 finished.', details: { handle: 'build@t7' }, wake: true,
      row: { id: 'build@t7#exit:t7:900', description: 'make', outcome: 'exited', body: null },
    });
    const docGet = async (name: string) => name === 'piher.rep.p2'
      ? { value: { taskId: 'task-a', turn: 1, stopReason: 'stop', session: null, text: 'REPORT: row first', at: 1000 }, version: 1 }
      : { value: null, version: 0 };
    const secondPi = fakePi();
    const second = createNoticeService({
      pi: secondPi,
      client: fakeCore({ docGet }),
      getSessionId: () => 'sess-replay-order',
      getCwd: () => repo.path,
      isBusy: () => false,
      cardsRendered: true,
    });
    await second.replayUnreadTerminal();
    await tick();
    const sent = sentText(secondPi);
    assert.equal(sent.length, 1, 'only the terminal fact is delivered by terminal replay');
    assert.match(sent[0]!, /Terminal build@t7 finished\./);
    assert.doesNotMatch(sent[0]!, /REPORT: row first/, 'the unread settlement body waits for its row');
    assert.equal(second.ledger.deliveredSeq(), 0, 'the earlier settlement still holds the row cursor');
  } finally {
    repo.dispose();
  }
});

test('terminal replay at seq 4 does not skip withheld settlement bodies 2-3', async () => {
  const repo = tempRepo();
  try {
    const first = createNoticeService({
      pi: fakePi(),
      client: fakeCore(),
      getSessionId: () => 'sess-replay-gap',
      getCwd: () => repo.path,
      isBusy: () => true,
      cardsRendered: true,
    });
    for (const i of [1, 2, 3]) {
      first.ledger.append({
        at: i * 1_000, taskId: `task-${i}`, pane: `p${i}`, turn: 1, kind: 'settled', payloadRef: `piher.rep.p${i}`,
      });
    }
    for (const seq of [1, 2, 3]) first.ledger.markDelivered(seq);
    first.ledger.markBodiesDelivered(1);
    first.publishTerminal({
      kind: 'exit', terminalId: 't7', startedAt: 900, key: 'exit:t7:900',
      content: 'Terminal build@t7 finished.', details: { handle: 'build@t7' }, wake: true,
      row: { id: 'build@t7#exit:t7:900', description: 'make', outcome: 'exited', body: null },
    });
    assert.equal(first.ledger.deliveredSeq(), 3);
    assert.equal(first.ledger.bodiesDeliveredSeq(), 1);

    const docGet = async (name: string) => {
      const match = /^piher\.rep\.p([123])$/.exec(name);
      if (!match) return { value: null, version: 0 };
      const i = Number(match[1]);
      return {
        value: {
          taskId: `task-${i}`, turn: 1, stopReason: 'stop', session: null,
          text: `REPORT: report ${i}`, at: i * 1_000,
        },
        version: 1,
      };
    };
    const secondPi = fakePi();
    const second = createNoticeService({
      pi: secondPi,
      client: fakeCore({ docGet }),
      getSessionId: () => 'sess-replay-gap',
      getCwd: () => repo.path,
      isBusy: () => false,
      cardsRendered: true,
    });
    await second.replayUnreadTerminal();
    await tick();
    assert.equal(sentText(secondPi).length, 1, 'the terminal notice is delivered');
    assert.equal(second.ledger.deliveredSeq(), 4, 'its row is accepted');
    assert.equal(second.ledger.bodiesDeliveredSeq(), 1, 'the body cursor cannot jump over unpaid bodies 2-3');
    assert.equal(second.ledger.isBodyDelivered(2), false);
    assert.equal(second.ledger.isBodyDelivered(3), false);

    await second.flush('followUp');
    const sent = sentText(secondPi);
    assert.equal(sent.length, 2, 'the withheld settlement bodies arrive later');
    assert.match(sent[1]!, /REPORT: report 2/);
    assert.match(sent[1]!, /REPORT: report 3/);
    assert.equal(second.ledger.isBodyDelivered(2), true);
    assert.equal(second.ledger.isBodyDelivered(3), true);
  } finally {
    repo.dispose();
  }
});
