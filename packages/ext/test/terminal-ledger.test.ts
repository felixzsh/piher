/** The terminal notice ledger: append-only facts, cursor written only after acceptance, tolerant read. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatTerminalNoticeFact,
  openTerminalNoticeLedger,
  parseTerminalNoticeCursor,
  parseTerminalNoticeCursorFile,
  parseTerminalNoticeLedger,
  terminalNoticeLedgerPath,
  type TerminalNoticeFact,
} from '../src/terminal-ledger.ts';

function fact(over: Partial<TerminalNoticeFact> = {}): TerminalNoticeFact {
  return {
    seq: 1,
    at: 1_000,
    key: 'exit:t7:1000',
    terminalId: 't7',
    kind: 'exit',
    content: 'Terminal build@t7 exited with code 3.',
    details: { handle: 'build@t7', exitCode: 3 },
    wake: true,
    ...over,
  };
}

function tempFile(): { path: string; dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'piher-terminal-ledger-'));
  return { path: join(dir, 'terminal-session.jsonl'), dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

test('terminal ledger format: one line per fact, fixed field order, tolerant parser', () => {
  const line = formatTerminalNoticeFact(fact());
  assert.equal(
    line,
    '{"seq":1,"at":1000,"key":"exit:t7:1000","terminalId":"t7","kind":"exit","content":"Terminal build@t7 exited with code 3.","details":{"handle":"build@t7","exitCode":3},"wake":true}',
  );
  const text = [
    line,
    'garbage',
    formatTerminalNoticeFact(fact({ seq: 2, key: 'checkin:t7:1000', kind: 'checkin', wake: false })),
    formatTerminalNoticeFact(fact({ seq: 2, key: 'duplicate-seq' })),
    formatTerminalNoticeFact(fact({ seq: 1, key: 'backwards' })),
    formatTerminalNoticeFact(fact({ seq: 3, key: 'blocked:t7:1', kind: 'blocked', content: 'blocked' })),
    '{"seq":4,"at":2000',
  ].join('\n');
  const parsed = parseTerminalNoticeLedger(text);
  assert.deepEqual(parsed.events.map((entry) => entry.seq), [1, 2, 3]);
  assert.equal(parsed.lastSeq, 3);
  assert.equal(parsed.torn, true, 'a line without terminator is dropped and earlier facts survive');
});

test('terminal ledger cursor: absent, torn or foreign reads 0; cancelled seqs are kept', () => {
  assert.equal(parseTerminalNoticeCursor('{"version":1,"deliveredSeq":7}'), 7);
  assert.equal(parseTerminalNoticeCursor('{"version":2,"deliveredSeq":7}'), 0);
  assert.equal(parseTerminalNoticeCursor('{"version":1,"deliveredSeq":'), 0);
  assert.deepEqual(parseTerminalNoticeCursorFile('{"version":1,"deliveredSeq":2,"cancelled":[4,9]}'), {
    deliveredSeq: 2,
    cancelled: [4, 9],
    cancelledTerminals: [],
  });
});

test('terminal ledger: facts survive, append is idempotent by key, cursor advances only when accepted', () => {
  const tmp = tempFile();
  try {
    const ledger = openTerminalNoticeLedger({ file: tmp.path });
    const first = ledger.append({
      at: 1_000, key: 'exit:t7:1000', terminalId: 't7', kind: 'exit',
      content: 'exit 3', details: { handle: 'b@t7' }, wake: true,
    });
    assert.equal(first.seq, 1);
    const retry = ledger.append({
      at: 1_500, key: 'exit:t7:1000', terminalId: 't7', kind: 'exit',
      content: 'exit 3', details: { handle: 'b@t7' }, wake: true,
    });
    assert.equal(retry.seq, 1, 'a retried notice reuses its fact');
    assert.equal(ledger.append({
      at: 2_000, key: 'checkin:t7:1000', terminalId: 't7', kind: 'checkin',
      content: 'still running', details: { handle: 'b@t7' }, wake: false,
    }).seq, 2);
    assert.equal(ledger.deliveredSeq(), 0, 'nothing accepted yet');

    ledger.markDelivered(2);
    assert.equal(ledger.deliveredSeq(), 0, 'a gap below keeps the delivered cursor still');
    ledger.markDelivered(1);
    assert.equal(ledger.deliveredSeq(), 2, 'closing the gap advances over both');

    const reopened = openTerminalNoticeLedger({ file: tmp.path });
    assert.equal(reopened.events().length, 2);
    assert.equal(reopened.deliveredSeq(), 2);
    assert.equal(reopened.isDelivered(1), true);
    assert.equal(reopened.isDelivered(2), true);
    assert.equal(reopened.append({
      at: 3_000, key: 'exit:t8:3000', terminalId: 't8', kind: 'exit',
      content: 'exit 0', details: { handle: 'c@t8' }, wake: true,
    }).seq, 3, 'seq continues across a reload');
  } finally {
    tmp.dispose();
  }
});

test('terminal ledger: a cancelled fact stays suppressed across a reload even above a gap', () => {
  const tmp = tempFile();
  try {
    const ledger = openTerminalNoticeLedger({ file: tmp.path });
    ledger.append({
      at: 1_000, key: 'exit:t7:1000', terminalId: 't7', kind: 'exit',
      content: 'exit 3', details: {}, wake: true,
    });
    ledger.append({
      at: 2_000, key: 'exit:t8:2000', terminalId: 't8', kind: 'exit',
      content: 'exit 0', details: {}, wake: true,
    });
    ledger.cancel(2);
    assert.equal(ledger.isDelivered(2), true);
    assert.equal(ledger.deliveredSeq(), 0, 'seq 1 is still unread');

    const reopened = openTerminalNoticeLedger({ file: tmp.path });
    assert.equal(reopened.isDelivered(1), false, 'the other terminal still owes its notice');
    assert.equal(reopened.isDelivered(2), true, 'the removed terminal never notifies after a reload');
    reopened.markDelivered(1);
    assert.equal(reopened.deliveredSeq(), 2, 'delivering the gap advances over the cancelled fact');
    const again = openTerminalNoticeLedger({ file: tmp.path });
    const after = readFileSync(`${tmp.path}.seq`, 'utf8');
    assert.deepEqual(parseTerminalNoticeCursorFile(after).cancelled, []);
    assert.equal(again.deliveredSeq(), 2);
  } finally {
    tmp.dispose();
  }
});

test('terminal ledger: a cancelled terminal identity survives reopen and suppresses facts', () => {
  const tmp = tempFile();
  try {
    const ledger = openTerminalNoticeLedger({ file: tmp.path });
    ledger.append({
      at: 1_000, key: 'exit:t7:1000', terminalId: 't7', kind: 'exit',
      content: 'exit 3', details: {}, wake: true,
    });
    ledger.cancelTerminal('t7', 1_000);
    assert.equal(ledger.isTerminalCancelled('t7', 1_000), true);
    assert.equal(ledger.isTerminalCancelled('t7', 2_000), false);
    assert.equal(ledger.isFactCancelled(ledger.events()[0]!), true);

    const reopened = openTerminalNoticeLedger({ file: tmp.path });
    assert.equal(reopened.isTerminalCancelled('t7', 1_000), true, 'the identity survives a reload');
    assert.equal(reopened.isFactCancelled(reopened.events()[0]!), true);
    const cursor = readFileSync(`${tmp.path}.seq`, 'utf8');
    assert.deepEqual(parseTerminalNoticeCursorFile(cursor).cancelledTerminals, ['t7:1000']);
  } finally {
    tmp.dispose();
  }
});

test('terminal ledger path is named by session id and null without one', () => {
  assert.equal(terminalNoticeLedgerPath('/repo', ''), null);
  assert.match(terminalNoticeLedgerPath('/repo', 'sess-1') ?? '', /[\\/]tasks[\\/]terminal-sess-1\.jsonl$/);
});
