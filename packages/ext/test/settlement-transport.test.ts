/**
 * Transport: how many settlements survive one delivery, and what it costs. Pure functions, no model —
 * this measures the CHANNEL, not the master's judgment. Attention needs the fan-out first: with 3 of
 * 10 delivered, any wrong decision is explained by lost information, not by attention.
 *
 * Sizes are the measured distribution over 187 real settlements in this repo's sessions: median
 * 374 B, p90 8,108 B. Asserted, not printed, so a change in the channel breaks the suite.
 *
 * Every case drives the shipped code: `planNoticeBatch` is what `createNoticeBuffer.flush` calls, and
 * the multi-settlement cases go through the buffer itself, because the batch is the thing under test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createNoticeBuffer,
  noticeBodyBudgetBytes,
  planNoticeBatch,
  NOTICE_BODY_BUDGET_BYTES,
  type NoticeDelivery,
  type NoticeRow,
  type OwedBody,
} from '../src/index-notices.ts';
import { formatSettlementNotice } from '../src/vocab.ts';

/** Median and p90 closing-message sizes, measured over 187 settlements (see plan L9/L10). */
const BODY_MEDIAN = 374;
const BODY_P90 = 8108;

/** A closing message of exactly `size` bytes, prefixed so it is identifiable in a delivery. */
function closingMessage(id: string, size: number): string {
  const head = `${id}: `;
  return head + 'x'.repeat(Math.max(0, size - head.length));
}

/** The notice builders are shared with the live code, so a delivery here is the real one. */
const notice = (id: string, size: number): string =>
  formatSettlementNotice(id, closingMessage(id, size));

const rowFor = (n: number, size: number): NoticeRow => ({
  id: `w${n}`,
  description: `fase ${n}`,
  outcome: 'settled',
  body: closingMessage(`w${n}`, size),
});

/** One buffered delivery of `n` settlements, as the master would receive it after a busy flush. */
async function deliverBatch(n: number, size: number, bodyBudgetBytes?: number) {
  const sent: string[] = [];
  let busy = true;
  const buf = createNoticeBuffer({
    isBusy: () => busy,
    ...(bodyBudgetBytes === undefined ? {} : { bodyBudgetBytes }),
    send: async (content) => { sent.push(content); },
  });
  for (let i = 1; i <= n; i += 1) {
    const body = closingMessage(`w${i}`, size);
    await buf.deliverNotice(formatSettlementNotice(`w${i}`, body), `w${i}`, null, undefined, rowFor(i, size));
  }
  busy = false;
  await buf.flush('followUp');
  assert.equal(sent.length, 1, 'one batch is one message');
  return sent[0]!;
}

/** How many of `bodies` reach the master verbatim, byte for byte. */
const carriedVerbatim = (text: string, bodies: readonly string[]): number =>
  bodies.filter((body) => text.includes(body)).length;

const bodiesFor = (n: number, size: number): string[] =>
  Array.from({ length: n }, (_, i) => closingMessage(`w${i + 1}`, size));

test('a lone settlement keeps the text it has always had, byte for byte', async () => {
  const body = closingMessage('w1', BODY_MEDIAN);
  const content = formatSettlementNotice('w1', body);
  const plan = planNoticeBatch([{ content, row: rowFor(1, BODY_MEDIAN) }])!;
  assert.equal(plan.text, content, 'one settlement is not a batch: no row, no header');
  // And through the buffer, a lone notice is still delivered with its own card.
  const sent: Array<{ content: string; card?: unknown }> = [];
  const card = { name: 'w1', agent: null, outcome: 'settled' as const, elapsedMs: 5 };
  const buf = createNoticeBuffer({ isBusy: () => false, send: async (text, _mode, c) => { sent.push({ content: text, ...(c ? { card: c } : {}) }); } });
  await buf.deliverNotice(content, 'w1', card, undefined, rowFor(1, BODY_MEDIAN));
  assert.deepEqual(sent, [{ content, card }], 'the direct send is unchanged');
});

test('ten settlements in one delivery: ten rows, none missing, every median body inline', async () => {
  const text = await deliverBatch(10, BODY_MEDIAN);
  for (let i = 1; i <= 10; i += 1) {
    assert.ok(text.includes(`w${i} · fase ${i} · settled · ${BODY_MEDIAN} B`), `w${i} has its own row`);
  }
  assert.equal(carriedVerbatim(text, bodiesFor(10, BODY_MEDIAN)), 10, 'all ten median reports travel whole');
  assert.doesNotMatch(text, /full report: subagent/, 'nothing needs a pointer at the median');
  assert.doesNotMatch(text, /withheld/, 'and nothing is withheld');
  assert.ok(Buffer.byteLength(text) < 4 * NOTICE_BODY_BUDGET_BYTES,
    `ten median reports stay inside a small delivery (${Buffer.byteLength(text)} B)`);
});

test('ten p90 settlements: ten rows, no bodies — and the rest promised, not pointed', async () => {
  const text = await deliverBatch(10, BODY_P90);
  for (let i = 1; i <= 10; i += 1) {
    assert.ok(text.includes(`w${i} · fase ${i} · settled · ${BODY_P90} B`), `w${i} is still named`);
  }
  assert.equal(carriedVerbatim(text, bodiesFor(10, BODY_P90)), 0, 'no 8 KB body fits the budget');
  assert.ok(text.includes('10 report bodies withheld above: the next delivery brings them in arrival order'),
    'the withheld bodies name no call: the extension delivers them next');
  assert.ok(!text.includes('action:"reports"'), 'the action that asked for them is gone');
  // Ten pointers would be ten turns: a withheld body gets no per-row call, only the promise.
  assert.ok(!text.includes('full report:'), 'no per-row call for a body the extension owes');
  // The rows are what a delivery is: cheap, complete, and honest about what it left behind.
  assert.ok(Buffer.byteLength(text) < 2000, `ten pointer rows cost ${Buffer.byteLength(text)} B`);
});

test('an owed body bigger than one delivery leaves whole and alone (S28: a rate, not a cap)', () => {
  // The bug this closes: the budget kept such a body out of every batch, and no delivery ever carried
  // it alone, so the promise "the next delivery brings it" was kept by nobody and the master waited
  // forever for a report that had already been written.
  const big = closingMessage('w1', BODY_P90);
  const plan = planNoticeBatch([], 4096, [{ seq: 1, id: 'w1', text: big }])!;
  assert.ok(plan.text.includes(big), 'the whole 8 KB body travels, byte for byte');
  assert.doesNotMatch(plan.text, /withheld/, 'and the queue promises nothing: it just delivered');
  assert.equal(plan.bodiesThrough, 1, 'the cursor moves past the body it carried');
  assert.equal(plan.inlineBytes, Buffer.byteLength(big), 'every byte carried is reported');
});

test('an owed oversize body goes alone; the bodies behind it wait their own delivery', () => {
  const big = closingMessage('w1', BODY_P90);
  const small = closingMessage('w2', BODY_MEDIAN);
  const plan = planNoticeBatch([], 4096, [
    { seq: 1, id: 'w1', text: big },
    { seq: 2, id: 'w2', text: small },
  ])!;
  assert.ok(plan.text.includes(big), 'the oversize body is the delivery');
  assert.ok(!plan.text.includes(small), 'the one behind it does not ride along: the cursor is a prefix');
  assert.doesNotMatch(plan.text, /withheld/, 'an owed body needs no promise: the cursor keeps it');
  assert.equal(plan.bodiesThrough, 1, 'the cursor stops at what travelled');
});

test('a batch never carries a body over the budget: only the debt path takes one alone', () => {
  // Two rows, one oversize: the budget still decides, and nothing oversize enters a batch.
  const pair = planNoticeBatch([
    { content: 'ignored', row: rowFor(1, BODY_P90) },
    { content: 'ignored', row: rowFor(2, BODY_MEDIAN) },
  ])!;
  assert.deepEqual(pair.inline, [], 'no batch text carries eight kilobytes');
  assert.deepEqual(pair.withheld, ['w1', 'w2'], 'the cursor is a prefix: the body behind waits too');
  assert.match(pair.text, /the next delivery brings them/, 'the debt is promised, and the queue keeps it');
});

test('a batch of fifty still names fifty settlements: identity is never budgeted', async () => {
  const text = await deliverBatch(50, BODY_P90);
  const missing = Array.from({ length: 50 }, (_, i) => `w${i + 1}`)
    .filter((id) => !text.includes(`${id} · fase ${id.slice(1)} · settled · ${BODY_P90} B`));
  assert.deepEqual(missing, [], 'not one settlement is dropped, however many arrive');
  const plan = planNoticeBatch(
    Array.from({ length: 50 }, (_, i) => ({ content: 'ignored', row: rowFor(i + 1, BODY_P90) })),
  )!;
  assert.equal(plan.inline.length + plan.withheld.length, 50, 'every settlement is accounted for');
});

test('the body budget is a knob: a smaller one withholds more, and says how many', async () => {
  const text = await deliverBatch(10, BODY_MEDIAN, 5 * BODY_MEDIAN);
  assert.equal(carriedVerbatim(text, bodiesFor(10, BODY_MEDIAN)), 5, 'the budget decides, not the count');
  assert.match(text, /5 report bodies withheld above: the next delivery brings them in arrival order/);
  assert.doesNotMatch(text, /not shown individually|own transcript/, 'and never withholds silently');
});

test('the budget reads its registry default, and the env override wins', () => {
  assert.equal(NOTICE_BODY_BUDGET_BYTES, 4096, 'the measured trade: ten median reports, no p90 one');
  assert.equal(noticeBodyBudgetBytes({}), NOTICE_BODY_BUDGET_BYTES, 'unset → the registry default');
  assert.equal(noticeBodyBudgetBytes({ PIHER_NOTICE_BODY_BUDGET_BYTES: '8192' }), 8192, 'the knob applies');
  assert.equal(noticeBodyBudgetBytes({ PIHER_NOTICE_BODY_BUDGET_BYTES: 'nope' }), NOTICE_BODY_BUDGET_BYTES,
    'an invalid value falls back rather than withholding everything');
});

test('a notice with no row (a pane-closed warning) still travels as written', () => {
  const plan = planNoticeBatch([
    { content: 'Background subagent w1 (fase 1) stopped before settling (its pane closed).' },
    { content: 'ignored', row: rowFor(2, BODY_MEDIAN) },
  ])!;
  assert.match(plan.text, /^Background subagent w1 \(fase 1\) stopped before settling/);
  assert.ok(plan.text.includes('w2 · fase 2 · settled · 374 B'), 'and the row batch follows it');
});

test('a row with no body names the read that gets it, and repeats no report twice', () => {
  const plan = planNoticeBatch([
    { content: 'ignored', row: { id: 'w1', description: 'fase 1', outcome: 'settled', body: 'the answer' } },
    {
      content: 'ignored',
      row: {
        id: 'w2', description: 'fase 2', outcome: 'settled', body: null,
        note: 'its report was already returned by subagent(action:"output") at 12:03:04, so it is not repeated here',
      },
    },
    {
      content: 'ignored',
      row: { id: 'w3', description: 'fase 3', outcome: 'failed', body: null, note: 'no report — provider outage' },
    },
  ])!;
  assert.ok(plan.text.includes('w2 · fase 2 · settled · no report'), 'a read report has its row too');
  assert.ok(plan.text.includes('already returned by subagent(action:"output")'), 'and says why it is not repeated');
  assert.ok(plan.text.includes('w3 · fase 3 · failed · no report'));
  assert.ok(plan.text.includes('full report: subagent(action:"output", agentId:"w3")'),
    'a failure still names the read, as a lone notice always has');
  assert.equal(plan.text.split('the answer').length - 1, 1, 'the delivered body appears once');
});

test('measured: what a delivery costs at ten, and what the budget buys', async () => {
  const median: NoticeDelivery[] = Array.from({ length: 10 }, (_, i) => ({
    content: notice(`w${i + 1}`, BODY_MEDIAN), row: rowFor(i + 1, BODY_MEDIAN),
  }));
  const p90: NoticeDelivery[] = Array.from({ length: 10 }, (_, i) => ({
    content: notice(`w${i + 1}`, BODY_P90), row: rowFor(i + 1, BODY_P90),
  }));
  const all = Buffer.byteLength(median.map((n) => n.content).join('\n\n'));
  const delivered = Buffer.byteLength(planNoticeBatch(median)!.text);
  const pointed = Buffer.byteLength(planNoticeBatch(p90)!.text);
  assert.ok(delivered < all, 'rows cost less than ten repeated notice heads');
  assert.ok(delivered > Buffer.byteLength(median.slice(0, 3).map((n) => n.content).join('\n\n')),
    'and more than the three a sample would have carried: completeness is what the bytes buy');
  console.log(`[transport] N=10 median: 10 of 10 in ${delivered} B (rows, all bodies; `
    + `${all} B verbatim) · N=10 p90: 10 rows, 0 bodies, ${pointed} B with one batch pointer`);
});

/** The candidate shape is now the shipped one: the test above is the acceptance, this keeps the
 *  measured identity rule visible where the numbers are. */
test('a withheld body still names its worker: the promise in the notice, and the id on the body itself', async () => {  const text = await deliverBatch(3, BODY_P90);
  for (let i = 1; i <= 3; i += 1) {
    assert.ok(text.includes(`w${i} · fase ${i} · settled`), `w${i} is named by its row, once`);
  }
  // The body arrives later, and it has to say whose it is when it does.
  const plan = planNoticeBatch([], 4096, [{ seq: 7, id: 'w9', text: 'the verdict' }])!;
  assert.match(plan.text, /^w9 · report sent earlier\nthe verdict$/, 'the owed body carries its own id');
  assert.equal(plan.bodiesThrough, 7, 'and the cursor may advance to it');
});

test('E14: the bodies a notice withheld arrive by themselves, in arrival order, once each', async () => {
  const sent: string[] = [];
  const advanced: number[] = [];
  /** What the ledger still owes: the test plays the ledger, the buffer plays the extension. */
  let owed: OwedBody[] = [];
  /** The body cursor: what the delivery already carried, exactly as the ledger holds it. */
  let bodySeq = 0;
  let busy = true;
  const budget = 3 * BODY_MEDIAN;
  const buf = createNoticeBuffer({
    isBusy: () => busy,
    bodyBudgetBytes: budget,
    send: async (content) => { sent.push(content); },
    owedBodies: async () => owed.filter((body) => body.seq > bodySeq),
    onBodiesDelivered: (seq) => { advanced.push(seq); bodySeq = seq; },
  });
  // Ten settlements in one turn, each with its own fact: three bodies fit, seven are owed.
  for (let i = 1; i <= 10; i += 1) {
    const body = closingMessage(`w${i}`, BODY_MEDIAN);
    await buf.deliverNotice(formatSettlementNotice(`w${i}`, body), `w${i}`, null, undefined, rowFor(i, BODY_MEDIAN));
  }
  busy = false;
  await buf.flush('followUp');
  assert.equal(carriedVerbatim(sent[0]!, bodiesFor(10, BODY_MEDIAN)), 3, 'the budget carried the first three');
  owed = Array.from({ length: 7 }, (_, i) => ({
    seq: i + 4,
    id: `w${i + 4}`,
    text: closingMessage(`w${i + 4}`, BODY_MEDIAN),
  }));
  // Nothing new settles: the debt alone is still a delivery, or those bodies would never arrive.
  for (let turn = 0; turn < 3; turn += 1) await buf.flush('followUp');
  const drained = sent.slice(1).join('\n');
  assert.equal(carriedVerbatim(drained, bodiesFor(10, BODY_MEDIAN).slice(3)), 7, 'every owed body arrived');
  // Order is information: the oldest body is in the first draining delivery, not shuffled.
  assert.ok(sent[1]!.indexOf('w4:') < sent[1]!.indexOf('w5:'), 'arrival order, not size order');
  assert.deepEqual(advanced, [6, 9, 10], 'the cursor advances only over what travelled');
});

/* ── the wake verdict: a settlement only wakes the master when it closes something ── */

interface WakeHarness {
  buf: ReturnType<typeof createNoticeBuffer>;
  sent: Array<{ content: string; wake?: boolean }>;
  accepted: string[];
  setBusy(v: boolean): void;
}

function wakeHarness(counts: () => { barrierPending: number; totalPending: number }): WakeHarness {
  const sent: WakeHarness['sent'] = [];
  const accepted: string[] = [];
  let busy = false;
  const buf = createNoticeBuffer({
    isBusy: () => busy,
    pendingCounts: (exclude) => {
      void exclude;
      return counts();
    },
    send: async (content, _mode, _card, wake) => { sent.push({ content, wake }); },
  });
  return { buf, sent, accepted, setBusy: (v) => { busy = v; } };
}

const settledWake = (h: WakeHarness, id: string, blocking: boolean) => h.buf.deliverNotice(
  formatSettlementNotice(id, 'ok'),
  id,
  null,
  () => h.accepted.push(id),
  { id, description: id, outcome: 'settled', body: 'ok' },
  { kind: 'settled', blocking },
);

test('wake: a blocking settlement stores while other blocking work is still out', async () => {
  const h = wakeHarness(() => ({ barrierPending: 2, totalPending: 3 }));
  await settledWake(h, 'w1', true);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0]!.wake, false, 'stored, no turn spent');
  assert.match(h.sent[0]!.content, /Still running: 2 blocking, 1 background\./);
  assert.match(h.sent[0]!.content, /Stored without waking you/);
  assert.deepEqual(h.accepted, ['w1'], 'stored is delivered: the acceptance still fires');
});

test('wake: the last blocking settlement wakes, even with background still running', async () => {
  const h = wakeHarness(() => ({ barrierPending: 0, totalPending: 1 }));
  await settledWake(h, 'w1', true);
  assert.equal(h.sent[0]!.wake, true);
  assert.match(h.sent[0]!.content, /Still running: 0 blocking, 1 background\./);
});

test('wake: a background settlement stores until it is the last thing still out', async () => {
  let counts = { barrierPending: 0, totalPending: 2 };
  const h = wakeHarness(() => counts);
  await settledWake(h, 'w1', false);
  assert.equal(h.sent[0]!.wake, false, 'another background worker is still out');
  counts = { barrierPending: 0, totalPending: 0 };
  await settledWake(h, 'w2', false);
  assert.equal(h.sent[1]!.wake, true, 'the last of everything wakes, once');
});

test('wake: blocked and failed notices always wake, whatever was declared', async () => {
  const h = wakeHarness(() => ({ barrierPending: 3, totalPending: 5 }));
  await h.buf.deliverNotice('blocked text', 'w1', null, undefined,
    { id: 'w1', description: 'w1', outcome: 'settled', body: 'BLOCKED: pick one' },
    { kind: 'blocked', blocking: false });
  await h.buf.deliverNotice('failed text', 'w2', null, undefined,
    { id: 'w2', description: 'w2', outcome: 'failed', body: null },
    { kind: 'failed', blocking: false });
  assert.deepEqual(h.sent.map((s) => s.wake), [true, true]);
});

test('wake: a buffered batch wakes when every notice in it stored nothing pending', async () => {
  const seenExclude: Array<ReadonlySet<string>> = [];
  const sent: Array<{ content: string; wake?: boolean }> = [];
  let busy = true;
  const buf = createNoticeBuffer({
    isBusy: () => busy,
    pendingCounts: (exclude) => {
      seenExclude.push(new Set(exclude));
      return { barrierPending: 0, totalPending: 0 };
    },
    send: async (content, _mode, _card, wake) => { sent.push({ content, wake }); },
  });
  for (const id of ['w1', 'w2']) {
    await buf.deliverNotice(formatSettlementNotice(id, 'ok'), id, null, undefined,
      { id, description: id, outcome: 'settled', body: 'ok' }, { kind: 'settled', blocking: true });
  }
  busy = false;
  await buf.flush('followUp');
  assert.deepEqual(seenExclude, [new Set(['w1', 'w2'])], 'the batch sets its own panes aside');
  assert.equal(sent.length, 1, 'one batch, one message');
  assert.equal(sent[0]!.wake, true, 'the frontier wake carries the whole batch');
});

test('wake: a buffered batch stores when a blocking worker outside it is still running', async () => {
  const sent: Array<{ content: string; wake?: boolean }> = [];
  let busy = true;
  const buf = createNoticeBuffer({
    isBusy: () => busy,
    pendingCounts: () => ({ barrierPending: 1, totalPending: 2 }),
    send: async (content, _mode, _card, wake) => { sent.push({ content, wake }); },
  });
  await buf.deliverNotice(formatSettlementNotice('w1', 'ok'), 'w1', null, undefined,
    { id: 'w1', description: 'w1', outcome: 'settled', body: 'ok' }, { kind: 'settled', blocking: true });
  busy = false;
  await buf.flush('steer');
  assert.equal(sent[0]!.wake, false);
  assert.match(sent[0]!.content, /Stored without waking you/);
});
