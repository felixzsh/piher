/**
 * S18: settlements and terminal notices are one mechanism. One ledger records both facts, one
 * buffer delivers them, and a batch holding both carries one row per notice. Identity is never
 * budgeted; report/tail bodies are, and a withheld body is owed to the next delivery.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeCore, fakePi, type FakePi } from './test-utils.ts';
import { createNoticeService } from '../src/notice-service.ts';
import { settlementLedgerPath, parseSettlementCursor, formatSettlementEvent } from '../src/settlement-ledger.ts';
import { readFileSync } from 'node:fs';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function tempRepo(): { path: string; dispose: () => void } {
  const path = mkdtempSync(join(tmpdir(), 'piher-notice-service-'));
  mkdirSync(join(path, '.git'));
  return { path, dispose: () => rmSync(path, { recursive: true, force: true }) };
}

function sentText(pi: FakePi): string[] {
  return [
    ...pi.sent.map((entry) => String(entry.msg.content ?? '')),
    ...pi.userSent.map((entry) => entry.content),
  ];
}

test('a batch holding a settlement and a terminal notice prints both rows', async () => {
  const repo = tempRepo();
  try {
    const pi = fakePi();
    let busy = true;
    const service = createNoticeService({
      pi,
      client: fakeCore(),
      getSessionId: () => 'sess-mixed',
      getCwd: () => repo.path,
      isBusy: () => busy,
      cardsRendered: true,
    });
    // Both facts share one ledger: a settlement fact and a terminal fact.
    const settlement = service.ledger.append({
      at: 1_000, taskId: 'task-a', pane: 'p2', turn: 1, kind: 'settled', payloadRef: 'piher.rep.p2',
    });
    const terminal = service.publishTerminal({
      kind: 'exit',
      terminalId: 't7',
      startedAt: 900,
      key: 'exit:t7:900',
      content: 'Terminal build@t7 exited with code 3.\nCommand: make\nLast output:\nerror line\nFull output: /tmp/build.log',
      details: { handle: 'build@t7', status: 'finished', exitCode: 3, durationMs: 100, logPath: '/tmp/build.log' },
      wake: true,
      row: {
        id: 'build@t7',
        description: 'make',
        outcome: 'exited',
        body: 'error line',
        note: 'log: /tmp/build.log — read a bounded slice with terminal {action: "read", terminal: "build@t7"}',
      },
    });
    assert.equal(settlement.seq, 1);
    assert.equal(terminal.seq, 2);
    assert.deepEqual(service.ledger.events().map((e) => e.seq), [1]);
    assert.deepEqual(service.ledger.terminalEvents().map((e) => e.seq), [2]);

    await service.deliverNotice(
      'Background subagent p2 (ship it) finished.',
      'p2',
      null,
      () => service.ledger.markDelivered(settlement.seq),
      { id: 'p2', description: 'ship it', outcome: 'settled', body: 'REPORT: done' },
      { kind: 'settled', blocking: true },
    );
    busy = false;
    await service.flush('followUp');

    const texts = sentText(pi);
    assert.equal(texts.length, 1, 'one collapsed batch was delivered');
    assert.match(texts[0]!, /p2 · ship it · settled/, 'the settlement row is printed');
    assert.match(texts[0]!, /build@t7 · make · exited/, 'the terminal row is printed');
    assert.match(texts[0]!, /REPORT: done/);
    assert.match(texts[0]!, /error line/);
    assert.match(texts[0]!, /log: \/tmp\/build\.log/);
    assert.equal(service.ledger.deliveredSeq(), 2, 'both facts were accepted in one step');

    const ledgerPath = settlementLedgerPath(repo.path, 'sess-mixed')!;
    const cursor = parseSettlementCursor(readFileSync(`${ledgerPath}.seq`, 'utf8'));
    assert.equal(cursor, 2);
  } finally {
    repo.dispose();
  }
});

test('the shared ledger reads facts written before the process restarted', () => {
  const repo = tempRepo();
  try {
    const pi = fakePi();
    const service = createNoticeService({
      pi,
      client: fakeCore(),
      getSessionId: () => 'sess-reopen',
      getCwd: () => repo.path,
      isBusy: () => false,
      cardsRendered: true,
    });
    const facts = [
      formatSettlementEvent({ seq: 1, at: 1_000, taskId: 'task-a', pane: 'p2', turn: 1, kind: 'settled' }),
    ];
    const path = settlementLedgerPath(repo.path, 'sess-reopen')!;
    // Write the first fact through the service, then reopen and append a terminal fact.
    service.ledger.append({ at: 1_000, taskId: 'task-a', pane: 'p2', turn: 1, kind: 'settled' });
    const reopened = createNoticeService({
      pi,
      client: fakeCore(),
      getSessionId: () => 'sess-reopen',
      getCwd: () => repo.path,
      isBusy: () => false,
      cardsRendered: true,
    });
    assert.deepEqual(reopened.ledger.events().map((e) => e.seq), [1], `one ledger at ${path} (${facts.length})`);
    reopened.publishTerminal({
      kind: 'checkin', terminalId: 't7', startedAt: 500, key: 'checkin:t7:500',
      content: 'Terminal still running.', details: {}, wake: false,
    });
    assert.deepEqual(reopened.ledger.terminalEvents().map((e) => e.seq), [2]);
  } finally {
    repo.dispose();
  }
});
