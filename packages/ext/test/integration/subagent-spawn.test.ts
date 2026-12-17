/** Spawn domain: readiness failures, the spawn tool (first task through the core, off-turn
 * settlement, rollback) and the injectable git adapter. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CoreError, type CoreClientLike, type CoreStatus, type SendResult, type TerminalInfo } from '../../src/core-client.ts';
import type { CommandDocumentValue } from '../../src/command-documents.ts';
import type { RuntimePolicy } from '../../src/runtime-policy.ts';
import {
  readTaskRecord, repoTasksDir, taskRecordPath, TASK_VIEW_NAME, writeTaskView,
} from '../../src/task-store.ts';
import { sessionStatePath } from '../../src/session-state.ts';
import { mainWorktreeRoot, workspaceStateDir } from '../../src/storage-layout.ts';
import { HRESUME_LABEL, TASK_LABEL } from '../../src/subagent-session.ts';
import { planSettleWrite, writeReportDocument } from '../../src/report-documents.ts';
import { planIndexMode } from '../../src/index-runtime.ts';
import type { AppSpace } from '../../src/space-placement.ts';
import type { SubagentPortBox } from '../../src/subagent-core.ts';
import type { TaskRow } from '../../src/task-row.ts';
import { subtreeCountsOf } from '../../src/task-row.ts';
import { BootFailure, NodeGitAdapter, createSpawner, planTaskSend, taskNotStartedText, type GitExecFile } from '../../src/subagent-spawn.ts';
import {
  TempHome, fakeCore, fakeWatch, fire, jsonl, mountSubagent, readTaskView, runSubagent, runSubagentRejects,
  seedTaskDocuments, terminalInfo, transcriptMessage, type FakePi,
} from '../test-utils.ts';

test('list: my children, my subtree and another session, three cases in one tasks directory (S9)', async () => {
  const home = new TempHome('piher-list-depth-');
  const cwd = mkdtempSync(join(tmpdir(), 'piher-list-depth-cwd-'));
  mkdirSync(join(cwd, '.git'));
  // The session id a record's chain names is this session's bare id (the timestamp prefix is not it).
  const mySession = join(cwd, '2026-01-01T00-00-00-000Z_sess-me.jsonl');
  writeFileSync(mySession, '{}\n');
  /** The live id the plugin reads: a resume or a branch switch re-derives it inside one process. */
  let liveSession = 'sess-me';
  try {
    // Four records, one directory: the shape a repository has once a chain is three levels deep.
    seedTaskDocuments(null, [
      { taskId: 'mine-task', paneId: 'p-mine', description: 'my child with a lost view', cwd, chainSessions: ['sess-me'] },
      { taskId: 'grand-task', paneId: 'p-grand', description: 'my subtree', cwd, chainSessions: ['sess-me', 'sess-mid'] },
      { taskId: 'other-task', paneId: 'p-other', description: 'another session live work', cwd, chainSessions: ['sess-other'] },
      { taskId: 'legacy-task', paneId: 'p-legacy', description: 'written before the chain', cwd },
    ]);
    const mounted = await mountSubagent({
      client: { getTerminal: async (id: string) => terminalInfo({ id, state: 'live', status: 'working' }) },
      deps: { getSessionId: () => liveSession, getSessionFile: () => mySession, getCwd: () => cwd },
    });
    try {
      await fire(mounted.pi, 'session_start', { reason: 'startup' }, { sessionManager: { getBranch: () => [] }, cwd });
      const listed = (await runSubagent(mounted.pi, { action: 'list' }, cwd)).content[0]!.text;
      // My own child is mine even with its view entry gone: no foreign prefix.
      assert.match(listed, /^p-mine \[/m, `my child lists as mine: ${listed}`);
      assert.doesNotMatch(listed, /\[otra sesión\] p-mine/, 'never with the other-session mark');
      // My subtree is its own parent's to show: the root never reads below its child.
      assert.doesNotMatch(listed, /p-grand/, `a grandchild stays out of my list: ${listed}`);
      // Another session's live work stays visible and marked, as it always was.
      assert.match(listed, /^\[otra sesión\] p-other \[/m, 'another session is marked, not hidden');
      // A record written before the chain existed cannot be attributed: visible, not silently hidden.
      assert.match(listed, /^\[otra sesión\] p-legacy \[/m, 'an unattributable row stays visible');

      // A resume or a branch switch inside this process moves the live session id, while the chain a
      // row carries was frozen at spawn: the previous run's subtree must stay mine, not become another
      // session's (which would hand the root a channel to its grandchild, and list it as foreign).
      liveSession = 'sess-next';
      await fire(mounted.pi, 'session_tree', {}, { sessionManager: { getBranch: () => [] }, cwd });
      const afterSwitch = (await runSubagent(mounted.pi, { action: 'list' }, cwd)).content[0]!.text;
      assert.match(afterSwitch, /^p-mine \[/m, `my older child is still mine: ${afterSwitch}`);
      assert.doesNotMatch(afterSwitch, /p-grand/, `and my subtree is still mine to hide: ${afterSwitch}`);
      assert.match(afterSwitch, /^\[otra sesión\] p-other \[/m, 'another session still lists as one');
    } finally {
      await mounted.root.fiber.dispose();
    }

    // A RESTARTED process is a new session with no memory of the previous run's ids: those rows are
    // that session's work, so they stay visible and marked rather than becoming this process's.
    liveSession = 'sess-restarted';
    const restarted = await mountSubagent({
      client: { getTerminal: async (id: string) => terminalInfo({ id, state: 'live', status: 'working' }) },
      deps: { getSessionId: () => liveSession, getSessionFile: () => mySession, getCwd: () => cwd },
    });
    try {
      await fire(restarted.pi, 'session_start', { reason: 'new' }, { sessionManager: { getBranch: () => [] }, cwd });
      const listed = (await runSubagent(restarted.pi, { action: 'list' }, cwd)).content[0]!.text;
      assert.match(listed, /^\[otra sesión\] p-mine \[/m, `a previous run's child is another session's: ${listed}`);
      assert.match(listed, /^\[otra sesión\] p-grand \[/m, 'and so is its subtree, visible rather than mine');
    } finally {
      await restarted.root.fiber.dispose();
    }
  } finally {
    home.dispose();
    rmSync(cwd, { recursive: true, force: true });
  }
});

/* ── readiness failures ─────────────────────────────────────────── */

/** What the worker's own Herdr extension reports in the core's `hresume` label (spec S18). */
const hresumeLabel = (file: string): string => JSON.stringify({
  agent: 'pi', session: file, file, cwd: '/w', pid: 1, boot: 'b',
});

const spawnerFor = (client: Partial<CoreClientLike>, over: Record<string, unknown> = {}) => createSpawner({
  client: fakeCore(client),
  env: { socketPath: '/tmp/hc-test.sock', terminalId: 't0' },
  runtime: { nodePath: '/usr/bin/node', cliPath: '/cli.js', extPath: '/ext.ts' },
  git: { listWorktrees: async () => [] },
  ...over,
} as Parameters<typeof createSpawner>[0]);

test('D94/S18: findExistingPane reuses a pi pane running the session, and no other agent\'s', async () => {
  const file = '/sessions/abc.jsonl';
  const label = (agent: string) => JSON.stringify({ agent, session: 'abc', file, cwd: '/w', pid: 1, boot: 'b' });
  const spawner = spawnerFor({
    listTerminals: async () => [
      terminalInfo({ id: 'pa', labels: { 'herdr.tab': 'tabA', [HRESUME_LABEL]: label('claude') } }),
      terminalInfo({ id: 'pb', labels: { 'herdr.tab': 'tabB', [HRESUME_LABEL]: label('pi') } }),
    ],
  });
  // The same id under another agent is not a pi session to share: reusing it would point the row at
  // a program piher cannot resume.
  assert.deepEqual(await spawner.findExistingPane(file), { paneId: 'pb', tabId: 'tabB' });
  const onlyForeign = spawnerFor({
    listTerminals: async () => [terminalInfo({ id: 'pa', labels: { [HRESUME_LABEL]: label('claude') } })],
  });
  assert.equal(await onlyForeign.findExistingPane(file), null, 'nothing pi runs that session');
});

test('waitReady/planTaskSend: the core decides readiness, and the turn proves delivery', async (t) => {
  await t.test('a gone terminal fails fast with its last output, and its pane is not kept', async () => {
    const spawner = spawnerFor({
      getTerminal: async () => null,
      read: async () => ({ text: 'TypeError: boom at footer.render', complete: true }),
    });
    const started = Date.now();
    const out = await spawner.waitReady('tA14');
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.match(out.message, /exited before its agent reported ready/);
    assert.match(out.message, /TypeError: boom at footer\.render/);
    assert.equal(out.keepPane, false, 'nothing is left to keep');
    assert.ok(Date.now() - started < 10_000, 'a gone terminal must not wait for the readiness timeout');
  });

  await t.test('a program that never reports status is handed its task after the grace, not failed', async () => {
    const spawner = spawnerFor({
      getTerminal: async (id) => terminalInfo({ id, status: 'unknown' }),
      read: async () => ({ text: 'booting', complete: true }),
    }, { readinessTimeoutMs: 400 });
    const started = Date.now();
    const out = await spawner.waitReady('tH');
    assert.equal(out.ok, true, 'PI_PROGRAM_STATUS=0 must not make a worker unreachable');
    assert.ok(Date.now() - started <= 500, 'the grace, not the whole budget');
  });

  await t.test('an agent already in a turn has taken something: ready at once, never a timeout', async () => {
    // The measured defect (plan L14): a child that goes straight to `working` and never passes through
    // `idle` was waited for until the budget ran out and then reported as a failed start.
    const spawner = spawnerFor({
      getTerminal: async (id) => terminalInfo({ id, status: 'working', turn: 1 }),
    }, { readinessTimeoutMs: 5_000 });
    const started = Date.now();
    const out = await spawner.waitReady('tW');
    assert.deepEqual(out, { ok: true, status: 'working' }, 'a working child is running, which is ready');
    assert.ok(Date.now() - started < 2_000, 'the budget is not spent waiting for an idle window that never comes');
    // `working` alone says it, and so does a turn the core counted over a status it cannot read.
    const turned = spawnerFor({
      getTerminal: async (id) => terminalInfo({ id, status: 'unknown', turn: 2 }),
    }, { readinessTimeoutMs: 5_000 });
    assert.deepEqual(await turned.waitReady('tW'), { ok: true, status: 'unknown' });
  });

  await t.test('a gone pane outranks every running fact, and keeps nothing', async () => {
    const spawner = spawnerFor({
      getTerminal: async (id) => terminalInfo({ id, status: 'working', turn: 3, state: 'finished' }),
    }, { readinessTimeoutMs: 90_000 });
    const out = await spawner.waitReady('tG');
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.match(out.message, /exited before its agent reported ready/);
    assert.equal(out.keepPane, false, 'a finished terminal is not kept, whatever its last word was');
  });

  await t.test('an agent blocked on a dialog is reported at once, with advice the kept pane can honour', async () => {
    const spawner = spawnerFor({
      getTerminal: async (id) => terminalInfo({ id, status: 'blocked' }),
    }, { readinessTimeoutMs: 90_000 });
    const started = Date.now();
    const out = await spawner.waitReady('tB');
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.match(out.message, /blocked on a dialog/);
    assert.match(out.message, /answer that dialog in the pane, then retry this task/);
    assert.equal(out.keepPane, true);
    assert.ok(Date.now() - started < 2_000, 'no waiting out a budget a person has to answer');
  });

  await t.test('planTaskSend: S25 — `started: true` or a turn that began where none had', () => {
    const facts = (over: Partial<Parameters<typeof planTaskSend>[0]>) => planTaskSend({
      refusedNotIdle: false, started: null, turnBefore: 0, turnAfter: 0, statusAfter: 'idle',
      elapsedMs: 5, timeoutMs: 1000, ...over,
    });
    assert.deepEqual(facts({ started: true }), { kind: 'delivered' });
    // `started: null` proves nothing in either direction (S25): the turn decides.
    assert.deepEqual(facts({ turnAfter: 1 }), { kind: 'delivered' }, 'a new turn is the proof the core could not give');
    assert.deepEqual(facts({ statusAfter: 'working' }), { kind: 'delivered' }, 'a turn in flight is delivery');
    // No turn and no status: the text went in, so only the submit is missing.
    assert.deepEqual(facts({}), { kind: 'resubmit', delayMs: 500 });
    assert.deepEqual(facts({ started: false }), { kind: 'resubmit', delayMs: 500 });
    // A refused `if` gate typed nothing, so a fresh paste cannot duplicate.
    assert.deepEqual(facts({ refusedNotIdle: true }), { kind: 'repaste', delayMs: 500 });
    // No evidence either side (a core that would not answer) is not delivery.
    assert.deepEqual(facts({ turnBefore: null, turnAfter: null }), { kind: 'resubmit', delayMs: 500 });
    assert.deepEqual(facts({ started: false, statusAfter: 'idle' }), { kind: 'resubmit', delayMs: 500 }, 'null-ish alone is not a delivery');
    assert.deepEqual(facts({ elapsedMs: 1000 }), { kind: 'give-up' });
  });

  await t.test('taskNotStartedText promises only what the delivery loop knows', () => {
    const text = taskNotStartedText({
      paneId: 'p2', attempts: 3, elapsedMs: 4_000, last: { started: null, status: 'idle', turn: 0 },
    });
    assert.match(text, /took no turn from its first message after 3 attempts/);
    assert.match(text, /read it with action "output"/);
    assert.match(text, /retry this task or retire it/);
    // The loop cannot know whether the core swallowed the text or the composer took it.
    assert.doesNotMatch(text, /holds the text/);
  });

  await t.test('deliverFirstTask: a send that started no turn is submitted, never pasted twice', async () => {
    const pastes: string[] = [];
    const keys: string[][] = [];
    let turn = 0;
    let composer = '';
    const spawner = spawnerFor({
      getTerminal: async (id) => terminalInfo({ id, status: 'idle', turn }),
      // The measured loss (spec S22): the text lands in the composer and the core's Enter never
      // submits it. A second paste would put the brief in the turn twice.
      send: async (_id, text) => {
        pastes.push(text);
        composer += text;
        return pastes.length === 1 ? { started: null, status: 'idle', turn } : { started: true, status: 'working', turn };
      },
      keys: async (_id, pressed) => {
        keys.push([...pressed]);
        if (pressed.includes('enter') && composer !== '') {
          composer = '';
          turn += 1;
        }
      },
    }, { readinessTimeoutMs: 5_000 });
    await spawner.deliverFirstTask('t2', 'do the thing', { budgetMs: 5_000, statusAtReady: 'idle' });
    assert.deepEqual(pastes, ['do the thing'], 'the brief is pasted once');
    assert.deepEqual(keys, [['enter']], 'the retry submits what the composer already holds');
    assert.equal(turn, 1, 'the turn happened');
  });

  await t.test('deliverFirstTask: a send refused because the agent stopped being idle pastes nothing it can duplicate', async () => {
    let refuse = 1;
    const pastes: string[] = [];
    const gates: Array<string | undefined> = [];
    let turn = 0;
    const spawner = spawnerFor({
      getTerminal: async (id) => terminalInfo({ id, status: 'idle', turn }),
      send: async (_id, text, opts) => {
        gates.push(opts?.if);
        if (refuse > 0) {
          refuse -= 1;
          // Nothing was typed: the core refused the paste because the status moved in the gap.
          throw new CoreError('terminal.send', 'status_mismatch', 'status is working', null);
        }
        pastes.push(text);
        turn += 1;
        return { started: true, status: 'working', turn };
      },
    }, { readinessTimeoutMs: 5_000 });
    await spawner.deliverFirstTask('t2', 'do the thing', { budgetMs: 5_000, statusAtReady: 'idle' });
    assert.deepEqual(pastes, ['do the thing'], 'one paste: the refused attempt typed nothing');
    assert.equal(gates[0], 'idle', 'the first paste is gated on the status the core sees at that moment');
    assert.equal(turn, 1, 'the turn happened');
  });

  await t.test('deliverFirstTask: a done agent is pasted without the idle gate, and a refusal drops it', async () => {
    let sends = 0;
    let turn = 0;
    const gates: Array<string | undefined> = [];
    const spawner = spawnerFor({
      getTerminal: async (id) => terminalInfo({ id, status: 'done', turn }),
      send: async (_id, _text, opts) => {
        sends += 1;
        gates.push(opts?.if);
        if (opts?.if === 'idle') throw new CoreError('terminal.send', 'status_mismatch', 'status is done', null);
        turn += 1;
        return { started: true, status: 'working', turn };
      },
    }, { readinessTimeoutMs: 5_000 });
    await spawner.deliverFirstTask('t2', 'x', { budgetMs: 5_000, statusAtReady: 'done' });
    assert.deepEqual(gates, [undefined], 'done has no gate in the core schema, so the paste goes ungated');
    assert.equal(sends, 1);

    // When the gate is on (the normal idle boot) a refusal must not survive as a stuck gate.
    let turn2 = 0;
    let refusals = 0;
    const spawner2 = spawnerFor({
      getTerminal: async (id) => terminalInfo({ id, status: 'idle', turn: turn2 }),
      send: async (_id, _text, opts) => {
        if (opts?.if === 'idle' && refusals === 0) {
          refusals += 1;
          throw new CoreError('terminal.send', 'status_mismatch', 'status is done', null);
        }
        turn2 += 1;
        return { started: true, status: 'working', turn: turn2 };
      },
    }, { readinessTimeoutMs: 5_000 });
    await spawner2.deliverFirstTask('t2', 'x', { budgetMs: 5_000, statusAtReady: 'idle' });
    assert.equal(refusals, 1, 'one refused gate, then the ungated send landed');
  });

  await t.test('deliverFirstTask: a core that missed the start is believed through the turn, not re-sent', async () => {
    const pastes: string[] = [];
    const keys: string[][] = [];
    let turn = 0;
    const spawner = spawnerFor({
      // The turn went up, and the core still answered `started: null`: nobody can tell, but the turn
      // can. A second paste here would duplicate the brief; a resend would spend the whole budget.
      getTerminal: async (id) => terminalInfo({ id, status: 'done', turn }),
      send: async (_id, text) => {
        pastes.push(text);
        turn += 1;
        return { started: null, status: 'idle', turn: 0 };
      },
      keys: async (_id, pressed) => { keys.push([...pressed]); },
    }, { readinessTimeoutMs: 90_000 });
    const started = Date.now();
    await spawner.deliverFirstTask('t2', 'do the thing', { budgetMs: 90_000, statusAtReady: 'idle' });
    assert.deepEqual(pastes, ['do the thing'], 'one paste');
    assert.deepEqual(keys, [], 'no submit and no second send: the turn proves it');
    assert.ok(Date.now() - started < 5_000, 'the boot does not burn the readiness budget on a turn that ran');
  });

  await t.test('deliverFirstTask: the retries share the caller budget instead of spending a new one', async () => {
    const pastes: string[] = [];
    const spawner = spawnerFor({
      getTerminal: async (id) => terminalInfo({ id, status: 'idle', turn: 0 }),
      // Never a turn: only the budget can end this, and it is the caller's 500 ms, not a fresh 60 s.
      send: async (_id, text) => { pastes.push(text); return { started: null, status: 'idle', turn: 0 }; },
      keys: async () => {},
    }, { readinessTimeoutMs: 60_000 });
    const started = Date.now();
    await assert.rejects(
      () => spawner.deliverFirstTask('t2', 'x', { budgetMs: 500, statusAtReady: 'idle' }),
      (err: unknown) => err instanceof BootFailure && err.keepPane && /took no turn from its first message/.test(err.message),
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 3_000, `one budget for the whole delivery (took ${elapsed}ms)`);
    assert.equal(pastes.length, 1, 'only the first attempt pastes; the rest submit what is there');
  });

  await t.test('deliverFirstTask: a hard refusal keeps the pane instead of killing it', async () => {
    const spawner = spawnerFor({
      getTerminal: async (id) => terminalInfo({ id, status: 'idle' }),
      send: async () => { throw new CoreError('terminal.send', 'blocked', 'the program is waiting on a dialog', null); },
    }, { readinessTimeoutMs: 2_000 });
    await assert.rejects(
      () => spawner.deliverFirstTask('t2', 'x', { budgetMs: 2_000, statusAtReady: 'idle' }),
      (err: unknown) => err instanceof BootFailure && err.keepPane && /could not take its first message: blocked:/.test(err.message),
    );
  });

  await t.test('deliverFirstTask: a pane that dies mid-delivery is not kept', async () => {
    let probes = 0;
    const spawner = spawnerFor({
      // Alive for the `before` probe, finished from then on: the worker died between readiness and
      // the delivery, so the row must not be kept for a terminal that is not there.
      getTerminal: async (id) => {
        probes += 1;
        return terminalInfo({ id, state: probes > 1 ? 'finished' : 'live', status: 'idle' });
      },
      send: async () => ({ started: null, status: 'idle', turn: 0 }),
      keys: async () => {},
    }, { readinessTimeoutMs: 1_000 });
    await assert.rejects(
      () => spawner.deliverFirstTask('t2', 'x', { budgetMs: 400, statusAtReady: 'idle' }),
      (err: unknown) => err instanceof BootFailure && err.keepPane === false,
    );
  });
});

/* ── spawn tool: loopback pipe harness ──────────────────────────── */

const SUB_TEXT = 'REPORT: all channel-fee contact points mapped';
const PROMPT = 'Read-only survey: in the apnv3-backend repository, map where channel fees are touched. Write the full report.';
/** Every pane the harness hands out (`nextPaneId`): a fake core reports them like real children, in
 *  `terminal.get` and in the children watch, up to a burst larger than any test spawns in one go. */
const PANE_ID = /^p\d+$/;
const PANES = Array.from({ length: 12 }, (_, i) => `p${i + 2}`);

/** One task or follow-up as the worker received it, with the channel that carried it: the core's own
 *  `terminal.send` (every first task since P2) or the private pipe (still the follow-up channel until
 *  P3 moves steering to the core). */
interface Delivery {
  channel: 'core' | 'pipe';
  type: string;
  id: string;
  text: string;
  /** The reply pipe a pipe frame named; empty for a core send, where the core knows the caller. */
  from: string;
}

interface WorkerEnv {
  cwd: string;
  home: TempHome;
  pi: FakePi;
  port: SubagentPortBox;
  /** Every task and follow-up the worker received, in delivery order, with its channel. */
  frames: Delivery[];
  /** The terminals the fake core lists: the cwds a space lookup joins the app's spaces to (S2). */
  terminals: TerminalInfo[];
  /** Terminals retired after a failed spawn (kill), in call order. */
  retired: string[];
  /** env blocks handed to `terminal.run` in spawn order. */
  spawnEnvs: Array<Record<string, string>>;
  /** argv handed to `terminal.run` in spawn order. */
  spawnArgvs: Array<readonly string[]>;
  /** `herdr.*` label blocks handed to `terminal.run` in spawn order. */
  spawnLabels: Array<Record<string, string>>;
  /** The labels each pane was created with, what `terminal.get` reports back: a spawned worker carries
   *  its `hresume` (scripted) and the `piher.task` label piher wrote (spec S18/S26). */
  paneLabels: Map<string, Record<string, string>>;
  /** Report the worker's terminal as gone, as a retire or a core restart would leave it. */
  paneGone: boolean;
  /** Report a pane as finished the moment it is created: a child that died before it was ready. */
  paneFinished: boolean;
  /** Panes whose child has finished: `terminal.get` reports `finished` and no status, as the core
   *  does for a terminal that exited (measured: `hc ls --all` shows `state: finished`, `status: null`). */
  finishedPanes: Set<string>;
  /** A one-shot child: after its task is pasted it answers, writes its report document and exits,
   *  all after the master's after-send probe — S22's late submit, where the send result shows no
   *  delivery while the answer already exists. */
  answerAndExit: boolean;
  /** Uncancellable poll loop: make the children watch's `changed` never resolve, so a row it holds
   *  stays `running` for the rest of the test. */
  parkPollers(): void;
  /** Flipped per subtest: the core refuses the next send (a blocked program, say). */
  rejectSend: boolean;
  /** A core error kind that every send throws instead (a pane the core says is gone, say). */
  sendError: string | null;
  /** Milliseconds the core takes to answer one `send`: a spawn must not sit through it. */
  sendDelayMs: number;
  /** Answers the fake core gives its next sends, one per send; empty means "went working at once".
   *  `started: null` is the measured lost send (spec S22). */
  sendResults: SendResult[];
  /** Texts pasted into a worker's composer, in order. A send the core refused pastes nothing. */
  pastes: Array<{ paneId: string; text: string }>;
  /** What sits unsubmitted in each pane's composer: a send that did not start a turn leaves its text
   *  there, and Enter submits it (spec S22's measured loss). */
  composer: Record<string, string>;
  /** Text pi holds for a busy child's next turn: typed while the child is in a turn, so it is queued
   *  rather than typed again (the risk accepting `working` as ready creates, plan L14). */
  queued: Record<string, string>;
  /** Turns the child has already run when its pane is created: a child busy with work of its own, the
   *  live case that went straight to `working` (plan L14). A fresh terminal has run none. */
  ownTurns: number;
  /** A child whose program is up but takes nothing: the text is typed and vanishes, so no turn ever
   *  starts (the shape that must stay a boot failure). */
  agentNeverTakes: boolean;
  /** The child finishes the turn it was in: pi hands it whatever was queued, as its next turn. */
  endOwnTurn(paneId: string): void;
  /** Sends the fake core refused with `status_mismatch`: nothing was typed. */
  statusMismatches: number;
  /** How many of the next sends are refused with `status_mismatch` (the status moved in the gap). */
  refuseSend: number;
  /** Panes whose agent never reports `idle`, so readiness has to wait for the core. */
  notReady: Set<string>;
  /** The status word the core reports per pane; a missing entry means an idle agent. */
  statuses: Record<string, CoreStatus>;
  /** Core `turn` per pane, as the children watch reports it. */
  turns: Record<string, number>;
  /** Wake a gated poll loop once, simulating the core's turn event. */
  wakeWorker(): void;
  /** Gate the children watch: parks wait for a wake (or time out) instead of resolving at once. */
  gated: boolean;
  /** Transcript text the stand-in worker writes on taking a task; null writes nothing, so no
   *  transcript settlement can fire and only a report document settles the worker. */
  transcript: string | null;
  /** The fake core client, with its document store: the worker's report documents live here. */
  client: CoreClientLike;
  /** Every command document the master wrote, as the worker's own watch would read it (spec S10). */
  commands: Array<{ paneId: string; value: CommandDocumentValue }>;
  /** What the stand-in worker does with a command: apply it (hands the text to `frames` as a core
   *  delivery and clears the document, the way the real watch does) or leave it sitting in the core,
   *  which is a worker whose extension is not watching. */
  commandPickup: 'applied' | 'silent';
  /** The worker session file its own `hresume` label reports (spec S18). */
  workerSessionFile: string;
  /** The worker settles: it writes its report document and the master's own poll loop reads it, the
   *  way a live worker does (spec S6-S8). `subtree` is what a delegating level states about its own
   *  subtree (S15); a worker states none. Resolves once the row is consumed. */
  settle(paneId: string, taskId: string, text: string, subtree?: Record<string, number>): Promise<void>;
  /** Simulate a master restart: dispose the session, mount fresh, and restore from the documents. */
  remount?: (reason: string) => Promise<void>;
}

/** Mounts the plugin with a fake core standing in for the worker pane (p2): every task and follow-up
 * rides the core (spec S14/S15), and the worker settles by writing its report document. `paneSeq`
 * hands out p2, p3, … for multi-worker tests. */
async function withWorkerEnv(
  fn: (env: WorkerEnv) => Promise<void>,
  opts: { childCwd?: string; paneSeq?: boolean; gitRepo?: boolean; sessionFile?: string | ((cwd: string) => string); policy?: Partial<RuntimePolicy>; brokenSessionRoot?: boolean; deps?: Record<string, unknown>; appSpaces?: () => readonly AppSpace[] | null; appWorkspaces?: (spaceId: string) => readonly string[] | null } = {},
): Promise<void> {
  const home = new TempHome('piher-spawn-home-');
  const cwd = mkdtempSync(join(tmpdir(), 'piher-spawn-cwd-'));
  // The task directory lives inside the repository, so a main checkout needs a `.git`. The
  // `gitRepo: false` case is the "not inside a git repository" one: no tasks at all.
  if (opts.gitRepo !== false) mkdirSync(join(cwd, '.git'));
  const sessionFile = join(cwd, 'sub-session.jsonl');
  // The worker's own Herdr extension reports a transcript that exists: a label pointing at a file
  // nobody wrote is not a session report, and the resolver would skip it (spec S18).
  writeFileSync(sessionFile, '{}\n');
  let parked = false;
  /** A gated poll loop parks until `wakeWorker` simulates the core's turn event. */
  let wake = false;
  const env: WorkerEnv = {
    cwd, home, pi: undefined as never, port: undefined as never, frames: [], terminals: [],
    retired: [], spawnEnvs: [], spawnArgvs: [], spawnLabels: [],
    paneLabels: new Map(),
    parkPollers: () => { parked = true; }, rejectSend: false, sendError: null, sendDelayMs: 0, paneGone: false, paneFinished: false,
    finishedPanes: new Set<string>(), answerAndExit: false,
    sendResults: [], notReady: new Set<string>(), statuses: {},
    pastes: [], composer: {}, queued: {}, ownTurns: 0, agentNeverTakes: false, statusMismatches: 0, refuseSend: 0,
    turns: {}, wakeWorker: () => { wake = true; releaseGates(); }, gated: false, transcript: SUB_TEXT,
    client: undefined as never, workerSessionFile: sessionFile,
    commands: [], commandPickup: 'applied',
    // A busy child takes its first message as a queued one: the turn it is in ends first, and the
    // queued text is its next turn. Nothing is typed a second time to make that happen.
    endOwnTurn: (paneId: string) => {
      delete env.statuses[paneId];
      const held = env.queued[paneId];
      delete env.queued[paneId];
      if (held !== undefined) env.composer[paneId] = (env.composer[paneId] ?? '') + held;
      submit(paneId);
    },
    settle: async (paneId: string, taskId: string, text: string, subtree?: Record<string, number>) => {
      // The worker's own report: what it writes on every settle (spec S6-S8). The master's poll loop
      // reads it — the only path a settlement has now that the private socket is gone. A settled
      // worker is idle: that is the state a report arrives in. `subtree` is the S15 addition: the
      // numbers a delegating level states about its own subtree, absent on a worker's settle.
      env.statuses[paneId] = 'idle';
      await env.client.docSet(`piher.rep.${paneId}`, {
        taskId, turn: env.turns[paneId] ?? 1, stopReason: 'stop', session: null, text, at: Date.now(),
        ...(subtree ? { subtree } : {}),
      }, 0);
      releaseGates();
      await waitFor(() => readTaskRecord(cwd, taskId)?.gen.consumedAt != null);
    },
  };
  /** Parks that a settlement releases: a parked loop never polls, but it does wake for news. */
  const gates = new Set<() => void>();
  const releaseGates = (): void => { for (const release of [...gates]) release(); gates.clear(); };
  let paneCounter = 0;
  const nextPaneId = (): string => (opts.paneSeq ? `p${2 + paneCounter++}` : 'p2');
  /** The worker's agent takes the composer: what a turn would receive, now one delivery. */
  const submit = (id: string): void => {
    const text = env.composer[id];
    if (text === undefined || text === '') return;
    delete env.composer[id];
    env.frames.push({ channel: 'core', type: 'prompt', id: `send-${env.frames.length + 1}`, text, from: '' });
    env.turns[id] = (env.turns[id] ?? 0) + 1;
    if (env.transcript !== null) {
      writeFileSync(sessionFile, jsonl(transcriptMessage('assistant', env.transcript, Date.now())));
    }
  };
  /** The core's documents, with the compare-and-swap versions `doc.set` enforces (spec S11). */
  const docs = new Map<string, { value: unknown; version: number }>();
  /** The worker's own command watch (spec S15): record the command, hand its text to pi, clear the
   *  document at the version it was read at — a newer command written meanwhile stays where it is. */
  const deliverCommand = (name: string, value: unknown, version: number): void => {
    const paneId = name.slice('piher.cmd.'.length);
    env.commands.push({ paneId, value: value as CommandDocumentValue });
    if (env.commandPickup !== 'applied') return;
    setTimeout(() => {
      const command = value as CommandDocumentValue;
      env.frames.push({ channel: 'core', type: command.type, id: command.id, text: command.text, from: '' });
      if (docs.get(name)?.version === version) docs.set(name, { value: null, version: version + 1 });
    }, 0);
  };
  const clientOpts: Partial<CoreClientLike> = {
    // The document store stands in for the core's, and for the worker's own command watch: a command
    // the master writes is read and cleared by the worker's extension (spec S15), asynchronously, the
    // way the real one is. `commandPickup: 'silent'` is a worker whose extension is not watching.
    docGet: async (name: string) => docs.get(name) ?? { value: null, version: 0 },
    docSet: async (name: string, value: unknown, version: number) => {
      const current = docs.get(name)?.version ?? 0;
      if (current !== version) {
        throw new CoreError('doc.set', 'conflict', `version ${version} is stale (now ${current})`, 'read doc.get and retry with its version');
      }
      const next = version + 1;
      docs.set(name, { value, version: next });
      if (value !== null && name.startsWith('piher.cmd.')) deliverCommand(name, value, next);
      return next;
    },
    getTerminal: async (id: string) => env.paneGone ? null : terminalInfo({
      id,
      // S14: the core's status word is the readiness gate, so an agent that has not said `idle` yet is
      // reported as never having reported — what `run --bg` shows before the worker boots. A finished
      // terminal carries no status word (measured `hc ls --all`: `state: finished`, `status: null`,
      // which the client decodes as `unknown`), so it can never pass for ready.
      status: env.finishedPanes.has(id) ? 'unknown' : env.notReady.has(id) ? 'unknown' : env.statuses[id] ?? 'idle',
      state: env.paneFinished || env.finishedPanes.has(id) ? 'finished' : 'live',
      turn: env.turns[id] ?? 0,
      labels: {
        ...(env.paneLabels.get(id) ?? {}),
        ...(PANE_ID.test(id) ? { [HRESUME_LABEL]: hresumeLabel(sessionFile) } : {}),
      },
    }),
    // S14/S22: the first task rides the core's own `send`, and its result is the only delivery proof.
    // The paste lands in the composer; the core's own Enter submits it unless the scripted result says
    // the turn never started — the measured loss, where a second paste would put the brief in the turn
    // twice.
    send: async (id: string, text: string, o?: { if?: 'idle' | 'working' }) => {
      if (env.sendError) throw new CoreError('terminal.send', env.sendError, `the core says ${env.sendError}`, null);
      if (env.rejectSend) throw new Error('blocked: the program is waiting on a dialog');
      if (env.sendDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, env.sendDelayMs));
      const status = env.notReady.has(id) ? 'unknown' : env.statuses[id] ?? 'idle';
      if (env.refuseSend > 0) {
        env.refuseSend -= 1;
        env.statusMismatches += 1;
        throw new CoreError('terminal.send', 'status_mismatch', `status is ${status}, not ${o?.if ?? 'any'}`, null);
      }
      if (o?.if && status !== o.if) {
        env.statusMismatches += 1;
        throw new CoreError('terminal.send', 'status_mismatch', `status is ${status}`, null);
      }
      env.pastes.push({ paneId: id, text });
      if (env.agentNeverTakes) {
        // The program is up and reports nothing, and its TUI takes input and drops it: no turn can start.
        return { started: false, status, turn: env.turns[id] ?? 0 };
      }
      if (status === 'working') {
        // pi holds what is typed during a turn and hands it to the next one: a busy child receives its
        // first message queued, and `status: working` is the delivery proof the caller relies on.
        env.queued[id] = (env.queued[id] ?? '') + text;
        return { started: false, status, turn: env.turns[id] ?? 0 };
      }
      env.composer[id] = (env.composer[id] ?? '') + text;
      if (env.answerAndExit) {
        // The core's own Enter lands after the master's after-send probe (S22's measured late submit):
        // by the time the delivery retry asks again, the child has answered, written its report
        // document and gone. `started: null` and turn 0 are exactly what the core answers then.
        setTimeout(() => {
          submit(id);
          env.finishedPanes.add(id);
          void env.client.docSet(`piher.rep.${id}`, {
            taskId: env.paneLabels.get(id)?.[TASK_LABEL] ?? '',
            turn: env.turns[id] ?? 1,
            stopReason: 'stop',
            session: null,
            text: `${SUB_TEXT} from ${id}`,
            at: Date.now(),
          }, 0);
        }, 20).unref?.();
        return { started: null, status, turn: env.turns[id] ?? 0 };
      }
      const scripted = env.sendResults.shift();
      const started = scripted ? scripted.started : true;
      if (started === true) submit(id);
      return {
        started,
        status: scripted?.status ?? (started === true ? 'working' : status),
        turn: env.turns[id] ?? 0,
      };
    },
    // Enter submits whatever the composer holds; on an empty composer it does nothing, and it can never
    // add a second copy of the brief.
    keys: async (id: string, pressed: readonly string[]) => {
      if (pressed.includes('enter')) submit(id);
    },
    // The poller parks on the children watch: while parked, `changed` resolves only for a settlement,
    // and the snapshot reports the worker's own status (or `working` when it has none), so the row
    // stays running with no polling.
    watchChildren: () => fakeWatch({
      terminals: () => PANES.map((id) => terminalInfo({
        id,
        status: env.finishedPanes.has(id) ? 'unknown' : parked ? env.statuses[id] ?? 'working' : 'idle',
        state: env.finishedPanes.has(id) ? 'finished' : 'live',
        turn: env.turns[id] ?? 0,
        labels: { [HRESUME_LABEL]: hresumeLabel(sessionFile) },
      })),
      park: (ms) => {
        if (parked) {
          // Parked means no polling: only a settlement's own news wakes the loop.
          return new Promise<boolean>((resolve) => { gates.add(() => resolve(true)); });
        }
        // A loop with nothing to settle parks on every pass, so an instant park would spin it: the
        // wait runs out like the real client's, briefly and unref'd.
        if (!env.gated) return new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), Math.min(ms, 20));
          timer.unref?.();
        });
        if (wake) { wake = false; return true; }
        // A gated loop waits for the turn event, briefly: long enough to stage it, short enough
        // that an unstaged loop never spins hot. Unref'd, so the gate cannot hold the process.
        return new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(wake ? (wake = false, true) : false), Math.min(ms, 20));
          timer.unref?.();
        });
      },
    }),
    read: async () => ({ text: '', complete: true }),
    listTerminals: async () => env.terminals,
    run: async (o) => {
      env.spawnEnvs.push(o.env ?? {});
      env.spawnArgvs.push(o.argv ?? []);
      env.spawnLabels.push(o.labels ?? {});
      // A new pane exists, so the old pane's disappearance no longer describes this worker.
      env.paneGone = false;
      const id = nextPaneId();
      // A terminal is made fresh: it has run no turn of its own, whatever a pane reusing its id did.
      env.turns[id] = env.ownTurns;
      env.paneLabels.set(id, o.labels ?? {});
      return terminalInfo({ id, cwd: o.cwd, labels: o.labels });
    },
    kill: async (id) => { env.retired.push(id); },
  };
  let root: { fiber: { dispose(): Promise<unknown> } } | null = null;
  const sessionPath = typeof opts.sessionFile === 'function' ? opts.sessionFile(cwd) : opts.sessionFile ?? null;
  const mount = async (): Promise<void> => {
    const mounted = await mountSubagent({
      client: clientOpts,
      deps: {
        // S6: the app is one port, and a test that does not name it has none — never the real window.
        appSpaces: { list: async () => (opts.appSpaces ? opts.appSpaces() : null) },
        // S2: the workspaces the app keeps, which decide a tie between two spaces of one directory.
        appWorkspaces: {
          spacesOf: async (spaceId: string) =>
            (opts.appWorkspaces ? opts.appWorkspaces(spaceId) : null),
        },
        // S8: agent names resolve at this workspace, the base a spawn records and hands its child.
        getAgentBase: () => cwd,
        ...((sessionPath || opts.policy || opts.brokenSessionRoot)
          ? {
            ...(sessionPath ? { getSessionFile: () => sessionPath, getCwd: () => cwd } : {}),
            ...(opts.policy ? { policy: opts.policy } : {}),
            // A session root that refuses to take a scope: no settlement watch can be armed.
            ...(opts.brokenSessionRoot
              ? { sessionRoot: { plugin: () => { throw new Error('the session root is gone'); } } as never }
              : {}),
          }
          : {}),
        ...opts.deps,
      },
    });
    env.pi = mounted.pi;
    env.port = mounted.port;
    env.client = mounted.client;
    root = mounted.root;
  };
  await mount();
  env.remount = async (reason: string): Promise<void> => {
    await root!.fiber.dispose();
    await mount();
    // The branch is empty on purpose: the restore reads the view and the records, never it.
    await fire(env.pi, 'session_start', { reason }, { sessionManager: { getBranch: () => [] } });
  };
  try {
    await fn(env);
  } finally {
    await root!.fiber.dispose();
    // A parked loop is released before the session goes, or its promise outlives the test.
    releaseGates();
    home.dispose();
  }
}
/** The spawn acknowledgement leaves boot (readiness, first task, poller) off the caller's turn. */
async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
}

test('spawn action: an acknowledgement now, the prompt later, the report as a notice', async (t) => {
  await withWorkerEnv(async (env) => {
    await t.test('the call returns an acknowledgement without waiting for the child', async () => {
      env.parkPollers(); // no poll loop spinning while the assertions run
      // A child that answers slowly is exactly the case a spawn must not sit through.
      env.sendDelayMs = 1000;
      const started = Date.now();
      const result = await runSubagent(env.pi, { description: 'probe', prompt: PROMPT }, env.cwd);
      const elapsed = Date.now() - started;
      const text = result.content[0]!.text;
      assert.match(text, /^started subagent [a-z0-9-]+@p2 \(task [0-9a-f-]+, persistent — stays until you retire it\)/);
      assert.match(text, /settlement notice/);
      assert.doesNotMatch(text, /REPORT:/, 'the acknowledgement is not the report');
      // The core takes a second to answer its `send` here: a blocking spawn would show it.
      assert.ok(elapsed < 900, `a spawn must not wait for its child (took ${elapsed}ms)`);
      assert.equal(result.details?.paneId, 'p2');

      await waitFor(() => env.frames.length === 1);
      assert.equal(env.frames.length, 1, 'the prompt is delivered exactly once, off the caller turn');
      assert.equal(env.frames[0]!.channel, 'core', 'the first task rides the core, not the private pipe');
      assert.equal(env.frames[0]!.text, PROMPT, 'the whole prompt reaches the worker');
    });

    await t.test('list shows the child while it runs, and the row stays running', async () => {
      env.sendDelayMs = 0;
      const result = await runSubagent(env.pi, { description: 'long probe', prompt: PROMPT }, env.cwd);
      assert.equal(result.details?.paneId, 'p2');
      assert.equal(result.details?.agent, 'task');
      await waitFor(() => env.frames.length === 2);
      const running = env.port.current?.listRunningSubs() ?? [];
      // The harness reuses the pane id across subtests, so the parked first task reads as running
      // too: one row per task, and the new worker is among them.
      assert.deepEqual(running.map((s) => s.description).sort(), ['long probe', 'probe']);
      assert.ok(running.some((s) => s.paneId === 'p2' && s.description === 'long probe'));
      const listed = (await runSubagent(env.pi, { action: 'list' }, env.cwd)).content[0]!.text;
      // The harness panes never report a turn, so the contract reads `no report` here — the row is
      // still listed as actionable, which is what this subtest proves.
      assert.match(listed, /p2 \[no report/);
      assert.match(listed, /long probe/);
    });

    await t.test('a live pane that refused its first send is kept, and the master is told what to do', async () => {
      env.rejectSend = true;
      const text = (await runSubagent(env.pi, { description: 'blocked probe', prompt: PROMPT }, env.cwd)).content[0]!.text;
      assert.match(text, /^started subagent/, 'the start is acknowledged before the core answers');
      const slug = /started subagent ([a-z0-9-]+)@/.exec(text)![1];
      const failedTaskId = /\(task ([0-9a-f-]+),/.exec(text)![1];
      await waitFor(() => env.pi.userSent.length > 0);
      // A refusal says nothing about the pane's health: killing it would make the advice a lie and
      // throw away the only place the reason is visible.
      assert.deepEqual(env.retired, [], 'a live pane is not retired');
      const notice = env.pi.userSent.at(-1)?.content ?? '';
      assert.match(notice, /is up but did not take its first message/);
      assert.match(notice, /blocked: the program is waiting on a dialog/);
      assert.match(notice, /read it with action "output"/);
      assert.match(notice, /then retry task /);
      assert.ok(readTaskRecord(env.cwd, failedTaskId) !== null, 'the task is still there to retry or retire');
      // It also stays listed: a row whose pane is alive is actionable.
      const listed = (await runSubagent(env.pi, { action: 'list' }, env.cwd)).content[0]!.text;
      assert.match(listed, /blocked probe/);
      // Scoped by slug: earlier subtests parked their workers on the same harness pane id.
      assert.ok((env.port.current?.listRunningSubs() ?? []).some((s) => s.slug === slug), 'the kept task stays listed');
      env.rejectSend = false;
    });

    await t.test('a pane that died before it was ready is retired and its row dropped', async () => {
      env.paneFinished = true;
      const text = (await runSubagent(env.pi, { description: 'dead probe', prompt: PROMPT }, env.cwd)).content[0]!.text;
      assert.match(text, /^started subagent/, 'the start is acknowledged before the pane dies');
      const deadTaskId = /\(task ([0-9a-f-]+),/.exec(text)![1];
      await waitFor(() => env.retired.length === 1 && env.pi.userSent.length > 0);
      assert.deepEqual(env.retired, ['p2'], 'the dead terminal is killed');
      const notice = env.pi.userSent.at(-1)?.content ?? '';
      assert.match(notice, /failed to start/);
      assert.match(notice, /Nothing is running there/);
      assert.equal(readTaskRecord(env.cwd, deadTaskId), null, 'a spawn that never started leaves no record');
      env.paneFinished = false;
    });
  });
});

test('spawn action: a settlement watch that cannot arm is told to the master, not left silent', async () => {
  // The promise is that the outcome arrives without asking. A spawn whose watch never armed has no
  // such path, so silence here is a lie the master only discovers by polling.
  await withWorkerEnv(async (env) => {
    const spawned = await runSubagent(env.pi, { description: 'no watch probe', prompt: PROMPT }, env.cwd);
    assert.match(spawned.content[0]!.text, /^started subagent/, 'the worker still starts');
    const taskId = spawned.details?.taskId as string;
    await waitFor(() => env.pi.userSent.some((m) => /settlement watch could not be armed/.test(m.content)));
    const notice = env.pi.userSent.map((m) => m.content).find((c) => /settlement watch could not be armed/.test(c));
    assert.ok(notice, `the master is told in the moment: ${JSON.stringify(env.pi.userSent)}`);
    assert.match(notice!, /no notice will arrive by itself/i);
    assert.match(notice!, /action "output"/, 'it names the way to watch the worker by hand');
    assert.ok(readTaskRecord(env.cwd, taskId) !== null, 'the row is kept: the worker itself is running');
  }, { brokenSessionRoot: true });
});

test('spawn env: the worker gets the spawn contract on top of the caller environment', async () => {
  await withWorkerEnv(async (env) => {
    await runSubagent(env.pi, { description: 'probe', prompt: PROMPT }, env.cwd);
    await waitFor(() => env.frames.length === 1);
    assert.equal(env.spawnEnvs.length, 1, 'one terminal created for the worker');
    // The status word is pi's own (OSC 7501) and piher never writes it — but it does tell the worker to
    // report without waiting for the terminal's handshake: that happens once, at boot, which is exactly
    // when a fan-out saturates the core, and a lost answer leaves that pane mute for its whole life.
    assert.equal(env.spawnEnvs[0]!.PI_PROGRAM_STATUS, '1',
      'the worker reports its state without waiting for a handshake it may never get');
    assert.equal(env.spawnEnvs[0]!.PIHER_SUBAGENT, '1');
    // Delegation identity (RFC rfc-delegation-identity §2.1): the worker learns parent/task/agent.
    const delegation = JSON.parse(env.spawnEnvs[0]!.PIHER_DELEGATION ?? 'null') as Record<string, unknown>;
    assert.equal(delegation.parentPaneId, 't0', 'parent terminal is the master terminal');
    assert.equal(delegation.description, 'probe');
    assert.equal(typeof delegation.taskId, 'string');
    assert.equal(delegation.agent, 'worker-default');
    // A worker opens no pane: no placement label, so the app never adopts it. Its parent is still
    // this terminal, which is what makes the agents view nest it under the master.
    assert.equal('herdr.space' in env.spawnLabels[0]!, false);
    assert.equal('herdr.tab' in env.spawnLabels[0]!, false);
    // The one label piher writes carries the task: it is what tells this task's worker from whatever a
    // core restart later puts at the same address (spec S18/S26).
    assert.equal(env.spawnLabels[0]![TASK_LABEL], delegation.taskId);
  });
});

test('spawn env: the two facts ride the spawn, one per declaration, with the chain that produced the child', async () => {
  // This suite may itself run inside a delegated pane: the master's own delegation env would decide
  // the chain before the test says anything. Clear it, then restore it.
  const ambient = new Map(['PIHER_DELEGATION', 'PIHER_DELEGATE'].map((key) => [key, process.env[key]]));
  for (const key of ambient.keys()) delete process.env[key];
  try {
    await withWorkerEnv(async (env) => {
      // S1: the operator's own name for a delegating agent, declared in the manifest and nowhere else.
      const agentsDir = join(env.cwd, '.piher', 'agents');
      mkdirSync(agentsDir, { recursive: true });
      writeFileSync(join(agentsDir, 'project-owner.json'), JSON.stringify({
        name: 'project-owner', version: '1.0.0',
        manifest: { tools: ['read', 'subagent'], rules: { subagent: 'allow' }, delegate: {} },
      }));

      // A worker carries one fact: it is a child, and nothing about delegating.
      const worker = await runSubagent(env.pi, { description: 'worker probe', prompt: PROMPT }, env.cwd);
      await waitFor(() => env.spawnEnvs.length === 1);
      assert.equal(env.spawnEnvs[0]!.PIHER_DELEGATE, undefined, 'an agent with no `delegate` starts no master tree');
      assert.deepEqual((JSON.parse(env.spawnEnvs[0]!.PIHER_DELEGATION!) as { chain?: string[] }).chain,
        ['master', 'worker-default'], 'S14: the chain starts at the root, so its child is the second name');
      // S15: a worker's row states no subtree at all — it cannot have one (S13), so its parent needs
      // no number to read, and "unaccounted" would be a claim about a level that cannot exist.
      assert.equal(readTaskRecord(env.cwd, worker.details?.taskId as string)?.subtree, undefined);

      // A delegating agent carries both: it is a child AND it may delegate (S10).
      const owner = await runSubagent(env.pi, { description: 'owner probe', prompt: PROMPT, agent: 'project-owner' }, env.cwd);
      await waitFor(() => env.spawnEnvs.length === 2);
      assert.equal(env.spawnEnvs[1]!.PIHER_DELEGATE, '1', 'the declaration is what the child reads');
      assert.equal(env.spawnEnvs[1]!.PIHER_SUBAGENT, '1', 'and it is still a child on every other surface');
      assert.deepEqual((JSON.parse(env.spawnEnvs[1]!.PIHER_DELEGATION!) as { chain?: string[] }).chain,
        ['master', 'project-owner']);
      // ...and its row starts with nothing verified below it, which is what S18's mid-flight kill keeps.
      assert.deepEqual(readTaskRecord(env.cwd, owner.details?.taskId as string)?.subtree, { kind: 'unaccounted' });

      // Now this process is itself a delegated *delegating* child (a middle level): both facts are in
      // its env, and the child it spawns must not inherit the second one (S2, S13).
      process.env.PIHER_DELEGATION = JSON.stringify({
        parentPaneId: 't0', parentSessionId: 'root-sess', rootSessionId: 'root-sess',
        chain: ['project-owner'], taskId: 'task-mid', description: 'own a project',
        agent: 'project-owner', lifecycle: 'persistent',
      });
      process.env.PIHER_DELEGATE = '1';
      await runSubagent(env.pi, { description: 'grandchild probe', prompt: PROMPT }, env.cwd);
      await waitFor(() => env.spawnEnvs.length === 3);

      const grandchild = JSON.parse(env.spawnEnvs[2]!.PIHER_DELEGATION!) as {
        chain?: string[]; rootSessionId?: string; parentSessionId?: string; parentPaneId?: string;
      };
      assert.deepEqual(grandchild.chain, ['project-owner', 'worker-default'], 'one arrow per delegation');
      assert.equal(grandchild.rootSessionId, 'root-sess', 'the root travels down unchanged');
      assert.equal(grandchild.parentPaneId, 't0', 'but the settlement still goes to the pane that spawned it');
      assert.notEqual(grandchild.parentSessionId, 'root-sess', 'the parent is the middle level, never the root');

      // The child env is this process's env plus overrides, so an omitted key would be INHERITED:
      // the worker would read `mayDelegate: true` and mount a master tree no agent granted it.
      const spawnedEnv = env.spawnEnvs[2]!;
      assert.equal(planIndexMode(spawnedEnv).isSubagent, true, 'the first fact still rides the spawn');
      assert.equal(planIndexMode(spawnedEnv).mayDelegate, false,
        'a worker does not inherit the right to delegate from the process that spawned it');
      assert.equal(planIndexMode(spawnedEnv).composeMaster, false, 'so it mounts no master tree (S13)');
    });
  } finally {
    for (const [key, value] of ambient) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('send: a follow-up to a worker in another checkout rides the core', async () => {
  const other = mkdtempSync(join(tmpdir(), 'piher-spawn-other-'));
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const spawned = await runSubagent(env.pi, { description: 'cross-repo task', prompt: PROMPT, cwd: other }, env.cwd);
    assert.match(spawned.content[0]!.text, /^started subagent [a-z0-9-]+@p2 /);
    await waitFor(() => env.frames.length === 1);
    // The first task rides the core, and so does every follow-up: the master writes no socket either.
    assert.equal(env.frames[0]!.channel, 'core');

    const sent = await runSubagent(env.pi, { action: 'send', agentId: 'p2', message: 'wrap up and report' }, env.cwd);
    assert.match(sent.content[0]!.text, /Message sent to subagent [a-z0-9-]+@p2/);
    // P3 (spec S15): a follow-up is a command document named by the worker's core address, so neither
    // the worker's checkout nor the master's enters its name — and no socket is opened for it.
    assert.deepEqual(env.commands.map((c) => c.paneId), ['p2'], 'one command, named by the worker address');
    assert.equal(env.commands[0]!.value.type, 'follow_up');
    assert.equal(env.commands[0]!.value.deliverAs, 'steer', 'a follow-up is steered into the running turn');
    assert.equal(env.commands[0]!.value.text, 'wrap up and report');
    assert.equal(env.frames[1]!.channel, 'core', 'the worker took it through the core');
    assert.equal(env.frames[1]!.text, 'wrap up and report');
  }, { childCwd: other });
});

test('send: a steer whose settlement watch cannot arm rolls the re-arm back', async () => {
  // The reachable shape of this: a row restored from an earlier session, already settled, in a
  // master whose session root no longer takes a scope. No watch can arm for the steer, so the row
  // must not stay re-armed — that would point the master at a report nobody is reading.
  const taskId = '1d2d3c4b-5555-4666-8777-888899990000';
  const stamp = '2026-09-20T05-14-07-064Z_1d2d3c4b-5555-4666-8777-888899990000.jsonl';
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const view = join(env.cwd, stamp);
    seedTaskDocuments(view, [{
      taskId, paneId: 'p2', tabId: 't0', tabName: 'main', cwd: env.cwd,
      description: 'no watch', sessionFile: null, consumedAt: Date.now() - 60_000,
    }]);
    await env.remount!('reload');
    const consumedAt = readTaskRecord(env.cwd, taskId)?.gen.consumedAt ?? null;
    assert.ok(consumedAt !== null, 'the restored row is settled');
    // The steer is delivered to the core; only the watch that would read the report is missing.
    const sent = await runSubagent(env.pi, { action: 'send', agentId: 'p2', message: 'keep going' }, env.cwd);
    assert.match(sent.content[0]!.text, /Message sent to subagent/);
    await waitFor(() => (readTaskRecord(env.cwd, taskId)?.gen.consumedAt ?? null) === consumedAt, 2_000);
    assert.equal(
      readTaskRecord(env.cwd, taskId)?.gen.consumedAt,
      consumedAt,
      'the settlement time the steer cleared is restored when no watch took over',
    );
  }, { brokenSessionRoot: true, sessionFile: (cwd) => join(cwd, stamp) });
});

test('send: a settled persistent worker is still reachable', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const spawned = await runSubagent(env.pi, { description: 'hola', prompt: PROMPT }, env.cwd);
    const paneId = spawned.details?.paneId as string;
    const taskId = spawned.details?.taskId as string;
    // The spawn's own boot (readiness + first task) must be over before the worker can settle.
    await waitFor(() => env.frames.length === 1);
    await env.settle(paneId, taskId, 'REPORT: hola');
    // A persistent worker delivered its result, not its life: the master keeps talking to it.
    const sent = await runSubagent(env.pi, { action: 'send', agentId: paneId, message: 'y ahora otra cosa' }, env.cwd);
    assert.match(sent.content[0]!.text, /Message sent to subagent/);
    // A follow_up re-arms the row: the old consume time must go, or the list reads a worker with a
    // turn in flight as finished.
    const rearmed = env.port.current!.listRunningSubs().find((s) => s.paneId === paneId);
    assert.ok(rearmed, 'the re-armed row still awaits its report');
    assert.equal(readTaskRecord(env.cwd, taskId)?.gen.consumedAt, null, 'the new request clears the settlement time');
    // The combined `slug@paneId` form is what spawn prints, so it is what a master copies back.
    const slug = /started subagent ([a-z0-9-]+)@/.exec(spawned.content[0]!.text)![1];
    const combined = await runSubagent(env.pi, { action: 'send', agentId: `${slug}@${paneId}`, message: 'otra vez' }, env.cwd);
    assert.match(combined.content[0]!.text, /Message sent to subagent/);
  });
});

test('send: a persistent worker whose pane was reclaimed is revived, not refused', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const spawned = await runSubagent(env.pi, { description: 'hola', prompt: PROMPT }, env.cwd);
    const paneId = spawned.details?.paneId as string;
    const taskId = spawned.details?.taskId as string;
    // The spawn's own boot (readiness + first task) must be over before the worker can settle.
    await waitFor(() => env.frames.length === 1);
    await env.settle(paneId, taskId, 'REPORT: hola');
    // The pane of a settled worker is gone (closed or lost), while the task itself was never retired.
    // The core no longer lists the terminal, which is what a `send` sees first (spec S3).
    env.paneGone = true;
    const sent = await runSubagent(env.pi, { action: 'send', agentId: paneId, message: 'sigue aqui' }, env.cwd);
    assert.match(sent.content[0]!.text, /Message sent to subagent/);
    assert.equal(env.spawnEnvs.length, 2, 'a second terminal carries the follow-up on the same session');
  });
});

test('suspend: parks an idle persistent worker and send brings it back silently', async () => {
  await withWorkerEnv(async (env) => {
    const spawned = await runSubagent(env.pi, { description: 'hola', prompt: PROMPT }, env.cwd);
    const paneId = spawned.details?.paneId as string;
    const taskId = spawned.details?.taskId as string;
    await waitFor(() => env.frames.length === 1);
    await env.settle(paneId, taskId, 'REPORT: hola');
    await waitFor(() => env.pi.userSent.length > 0);
    const settledNotices = env.pi.userSent.length;

    const suspended = await runSubagent(env.pi, { action: 'suspend', agentId: paneId }, env.cwd);
    assert.match(suspended.content[0]!.text, /suspended/);
    assert.match(suspended.content[0]!.text, /stays open/);
    assert.equal(suspended.details?.taskId, taskId);
    assert.ok(env.retired.includes(paneId), 'its pane and process are gone');
    assert.equal(readTaskRecord(env.cwd, taskId)?.retiredAt, null, 'the task stays open');
    assert.notEqual(readTaskRecord(env.cwd, taskId)?.gen.consumedAt, null, 'the settlement is kept');

    // The core now reports the pane gone: the watch must end silently, because this death was asked
    // for and waking the master for it would spend a turn on nothing.
    env.paneGone = true;
    env.finishedPanes.add(paneId);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(env.pi.userSent.length, settledNotices, 'no pane-gone wake for an intentional suspend');

    const listed = await runSubagent(env.pi, { action: 'list' }, env.cwd);
    assert.match(listed.content[0]!.text, /no pane/);
    assert.match(listed.content[0]!.text, new RegExp(paneId));

    const sent = await runSubagent(env.pi, { action: 'send', agentId: paneId, message: 'sigue aqui' }, env.cwd);
    assert.match(sent.content[0]!.text, /Message sent to subagent/);
    assert.equal(env.spawnEnvs.length, 2, 'send revives the suspended worker in a new terminal');
    assert.notEqual(sent.details?.paneId, paneId, 'the revive lives in a new pane');
  }, { paneSeq: true });
});

test('suspend: refuses a turn in flight, a live descendant and a one-shot', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const spawned = await runSubagent(env.pi, { description: 'hola', prompt: PROMPT }, env.cwd);
    const paneId = spawned.details?.paneId as string;
    const taskId = spawned.details?.taskId as string;
    await waitFor(() => env.frames.length === 1);

    const unconsumed = await runSubagentRejects(env.pi, { action: 'suspend', agentId: paneId }, env.cwd);
    assert.match(unconsumed, /has not settled its current turn/);
    assert.deepEqual(env.retired, [], 'an unconsumed report is never stranded');

    await env.settle(paneId, taskId, 'REPORT: hola');
    env.statuses[paneId] = 'working';
    const working = await runSubagentRejects(env.pi, { action: 'suspend', agentId: paneId }, env.cwd);
    assert.match(working, /still running \(working\)/);
    assert.deepEqual(env.retired, [], 'a running worker is not suspended');

    delete env.statuses[paneId];
    env.terminals.push(terminalInfo({ id: 'child-1', parent: paneId, cwd: env.cwd }));
    const withChild = await runSubagentRejects(env.pi, { action: 'suspend', agentId: paneId }, env.cwd);
    assert.match(withChild, /live descendant/);
    assert.match(withChild, /child-1/);
    assert.deepEqual(env.retired, [], 'a lead with a live child is not suspended');
  });
});

test('suspend: refuses a one-shot task', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const agentsDir = join(env.cwd, '.piher', 'agents');
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, 'sweeper.json'), JSON.stringify({
      name: 'sweeper', version: '1.0.0', lifecycle: 'one-shot', manifest: { tools: ['bash'] },
    }));
    const spawned = await runSubagent(env.pi, { description: 'sweep', prompt: PROMPT, agent: 'sweeper' }, env.cwd);
    const paneId = spawned.details?.paneId as string;
    const rejected = await runSubagentRejects(env.pi, { action: 'suspend', agentId: paneId }, env.cwd);
    assert.match(rejected, /one-shot/);
    assert.deepEqual(env.retired, [], 'one-shots reclaim themselves at settlement');
  });
});

test('send: the revived worker\'s report reaches the master (S7/S12)', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const spawned = await runSubagent(env.pi, { description: 'hola', prompt: PROMPT }, env.cwd);
    const paneId = spawned.details?.paneId as string;
    const taskId = spawned.details?.taskId as string;
    await waitFor(() => env.frames.length === 1);
    await env.settle(paneId, taskId, 'REPORT: hola');
    // The pane is gone; the send revives the task into a NEW pane, and the settlement document is
    // named after the pane — so the watch has to follow the generation, not stay on the dead id.
    env.paneGone = true;
    const sent = await runSubagent(env.pi, { action: 'send', agentId: paneId, message: 'sigue aqui' }, env.cwd);
    const revived = sent.details?.paneId as string;
    assert.notEqual(revived, paneId, 'the revive lives in a new pane');
    // This waits for `consumedAt` to move: with no watch on the new pane it would never move.
    await env.settle(revived, taskId, 'REPORT: segunda vuelta');
    const settled = readTaskRecord(env.cwd, taskId)!;
    assert.notEqual(settled.gen.consumedAt, null, 'the watch followed the generation and consumed it');
  }, { paneSeq: true });
});

test('revive: a generation still inside its boot budget is not duplicated (B)', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const spawned = await runSubagent(env.pi, { description: 'hola', prompt: PROMPT }, env.cwd);
    const paneId = spawned.details?.paneId as string;
    const taskId = spawned.details?.taskId as string;
    await waitFor(() => env.frames.length === 1);
    await env.settle(paneId, taskId, 'REPORT: hola');
    env.paneGone = true;
    const sent = await runSubagent(env.pi, { action: 'send', agentId: paneId, message: 'sigue aqui' }, env.cwd);
    const revived = sent.details?.paneId as string;
    assert.notEqual(revived, paneId, 'the first send revived it');
    // The new pane has not reported, and it is seconds old: a probe that reads "gone" in that window
    // is the boot, and a second revive would put two pi on the same session file. The harness clears
    // `paneGone` when a terminal is made, so the boot's blind window is what this sets again.
    env.paneGone = true;
    const rejected = await runSubagentRejects(env.pi, { action: 'send', agentId: revived, message: 'again' }, env.cwd);
    assert.match(rejected, /has not reported yet/);
    assert.match(rejected, /boot budget/);
    assert.match(rejected, /second pi on the same session/);
    assert.equal(env.spawnEnvs.length, 2, 'no second generation while the first is still coming up');
  }, { paneSeq: true });
});

test('revive: the second fact is re-derived from the agent file, at the base the SPAWN used (S14)', async () => {
  // No PIHER_AGENT_BASE here on purpose: the base is the one the spawn recorded on the row. This test
  // therefore fails if the revive resolves anywhere else (the process cwd holds no such agent).
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const agentsDir = join(env.cwd, '.piher', 'agents');
    mkdirSync(agentsDir, { recursive: true });
    const ownerFile = join(agentsDir, 'project-owner.json');
    const ownerAgent = (delegate: boolean) => JSON.stringify({
      name: 'project-owner', version: '1.0.0',
      manifest: { tools: ['read', 'subagent'], rules: { subagent: 'allow' }, ...(delegate ? { delegate: {} } : {}) },
    });
    writeFileSync(ownerFile, ownerAgent(true));

    const spawned = await runSubagent(env.pi, { description: 'owner', prompt: PROMPT, agent: 'project-owner' }, env.cwd);
    const paneId = spawned.details?.paneId as string;
    const taskId = spawned.details?.taskId as string;
    assert.equal(env.spawnEnvs[0]!.PIHER_DELEGATE, '1');
    // The row records the base the spawn composed at, which is also what the child was handed.
    assert.equal(readTaskRecord(env.cwd, taskId)?.agentBase, env.cwd, 'the spawn records its agent base');
    assert.equal(env.spawnEnvs[0]!.PIHER_AGENT_BASE, env.cwd, 'and hands the child the same one');
    // S15/S18: a delegating child's row starts with nothing verified below it, and only its own
    // settlement replaces that with numbers.
    assert.deepEqual(readTaskRecord(env.cwd, taskId)?.subtree, { kind: 'unaccounted' });
    await waitFor(() => env.frames.length === 1);
    const counts = { spawned: 2, settled: 2, failed: 0, unaccounted: 0 };
    await env.settle(paneId, taskId, 'REPORT: still here', counts);
    assert.deepEqual(readTaskRecord(env.cwd, taskId)?.subtree, { kind: 'counted', ...counts },
      'the child\'s own numbers land on the row its parent holds (S15)');

    // A delegating agent keeps its subtree across a revive: the fact comes back with the process.
    env.paneGone = true;
    const sent = await runSubagent(env.pi, { action: 'send', agentId: paneId, message: 'continue' }, env.cwd);
    assert.match(sent.content[0]!.text, /Message sent to subagent/);
    assert.equal(env.spawnEnvs.length, 2, 'a second terminal carries the revive');
    assert.equal(env.spawnEnvs[1]!.PIHER_SUBAGENT, '1', 'a revive is still a child');
    assert.equal(env.spawnEnvs[1]!.PIHER_DELEGATE, '1', 'and it still delegates: nobody re-declared it at the gate');
    assert.equal(env.spawnEnvs[1]!.PIHER_AGENT_BASE, env.cwd, 'and it resolves the agent at the spawn\'s base');
    const revived = JSON.parse(env.spawnEnvs[1]!.PIHER_DELEGATION!) as { taskId?: string; agent?: string; chain?: string[] };
    assert.equal(revived.taskId, taskId, 'the revived task keeps its id');
    assert.equal(revived.agent, 'project-owner');
    assert.equal(revived.chain?.at(-1), 'project-owner');
    // S15/S18: the numbers belonged to the generation that reported them, so the swap takes them with
    // it. A revived delegating level is `unaccounted` again — nothing below it is verified until this
    // generation says so — and the parent's fold reads exactly that instead of a settled level that has
    // not said a word yet.
    const revivedRow = readTaskRecord(env.cwd, taskId)!;
    assert.deepEqual(revivedRow.subtree, { kind: 'unaccounted' },
      'the previous generation\'s numbers do not survive as the new one\'s');
    assert.equal(revivedRow.gen.outcome, undefined, 'and neither does how that generation ended');
    assert.equal(revivedRow.gen.consumedAt, null, 'the new generation has reported nothing');
    assert.deepEqual(subtreeCountsOf([revivedRow]),
      { spawned: 1, settled: 0, failed: 0, unaccounted: 1 },
      'so the parent counts it as a level nobody can count, not as settled');

    // The file is the authority, not the launch: an agent that stops declaring `delegate` resumes as a
    // worker, which is the same rule read the other way.
    writeFileSync(ownerFile, ownerAgent(false));
    const revivedPane = sent.details?.paneId as string;
    await waitFor(() => env.frames.length === 2);
    await env.settle(revivedPane, taskId, 'REPORT: second round');
    env.paneGone = true;
    await runSubagent(env.pi, { action: 'send', agentId: revivedPane, message: 'again' }, env.cwd);
    assert.equal(env.spawnEnvs.length, 3);
    assert.equal(env.spawnEnvs[2]!.PIHER_SUBAGENT, '1');
    assert.equal(env.spawnEnvs[2]!.PIHER_DELEGATE, undefined, 'no declaration in the file, no master tree');
  }, { paneSeq: true });
});

test('revive: the agent model and thinking override the session\'s recorded model', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const agentsDir = join(env.cwd, '.piher', 'agents');
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, 'project-owner.json'), JSON.stringify({
      name: 'project-owner', version: '1.0.0',
      model: 'acme/lead-model', thinking: 'high',
      manifest: { tools: ['read', 'subagent'], delegate: {} },
    }));
    const spawned = await runSubagent(
      env.pi,
      { description: 'owner', prompt: PROMPT, agent: 'project-owner' },
      env.cwd,
    );
    const paneId = spawned.details?.paneId as string;
    const taskId = spawned.details?.taskId as string;
    await waitFor(() => env.frames.length === 1);
    await env.settle(paneId, taskId, 'REPORT: still here');
    env.paneGone = true;
    const sent = await runSubagent(env.pi, { action: 'send', agentId: paneId, message: 'continue again' }, env.cwd);
    assert.match(sent.content[0]!.text, /Message sent to subagent/);
    assert.equal(env.spawnArgvs.length, 2, 'spawn and revive each created a terminal');
    for (const [index, argv] of env.spawnArgvs.entries()) {
      const arg = (flag: string): string | undefined => argv[argv.indexOf(flag) + 1];
      assert.equal(arg('--provider'), 'acme', `argv ${index} provider`);
      assert.equal(arg('--model'), 'lead-model', `argv ${index} model`);
      assert.equal(arg('--thinking'), 'high', `argv ${index} thinking`);
    }
  }, { paneSeq: true });
});

test('revive: an agent file nobody can read refuses the revive, naming the file and the way out', async () => {
  // S14: the fact is the agent's, so the file decides it — and a file that cannot be read is not a
  // worker. Reviving as one would leave a live subtree behind a manifest that hides its tool.
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const agentsDir = join(env.cwd, '.piher', 'agents');
    mkdirSync(agentsDir, { recursive: true });
    const ownerFile = join(agentsDir, 'project-owner.json');
    writeFileSync(ownerFile, JSON.stringify({
      name: 'project-owner', version: '1.0.0',
      manifest: { tools: ['read', 'subagent'], delegate: {} },
    }));
    const spawned = await runSubagent(env.pi, { description: 'owner', prompt: PROMPT, agent: 'project-owner' }, env.cwd);
    const paneId = spawned.details?.paneId as string;
    const taskId = spawned.details?.taskId as string;
    await waitFor(() => env.frames.length === 1);
    await env.settle(paneId, taskId, 'REPORT: still here');
    env.paneGone = true;

    // The agent disappears between the spawn and the revive (a rename, a broken edit, a deletion).
    rmSync(ownerFile);
    const refused = await runSubagentRejects(env.pi, { action: 'send', agentId: paneId, message: 'continue' }, env.cwd);
    assert.match(refused, /cannot revive this task/, 'the revive is refused, not downgraded');
    assert.match(refused, /agent "project-owner" could not be read/, 'naming the agent it could not read');
    // The recovery has to be one that works: re-spawning the same agent name would fail identically, so
    // the message names the files the loader searched and the fix-and-resume that clears the cause.
    assert.ok(refused.includes(join(agentsDir, 'project-owner.json')),
      `the file that holds the mistake is named: ${refused}`);
    assert.match(refused, /then resume this task again/);
    assert.doesNotMatch(refused, /taskId:"<this task>"/, 'and it offers no recovery that fails the same way');
    assert.equal(env.spawnEnvs.length, 1, 'no pane was made for an agent nobody could read');
    assert.equal(env.retired.length, 0, 'and nothing had to be retired');
    assert.equal(readTaskRecord(env.cwd, taskId)?.gen.paneId, paneId, 'the row still points at its last generation');
  });
});

test('spawn: the edge is the caller’s own declaration, and agents resolve at the process’s own base (S4, S8)', async () => {
  // S4's authority lives in the caller's composed manifest, so the test holds the one the process
  // carries and changes it between calls, exactly as a mid-session switch would.
  const held: { self: { agent: string; tools: string[]; permissions: Record<string, string>; unknownTools?: 'allow' | 'deny'; delegate?: { spawn?: string[] } }; base: string } = {
    self: { agent: 'project-owner', tools: ['read', 'subagent'], permissions: { '*': 'allow' }, unknownTools: 'deny', delegate: { spawn: ['tech-lead'] } },
    base: '',
  };
  const previousHome = process.env.HOME;
  process.env.HOME = mkdtempSync(join(tmpdir(), 'piher-edge-home-'));
  try {
    await withWorkerEnv(async (env) => {
      env.parkPollers();
      // S8: the catalog lives at the base this process was started with — not at the checkout a worker
      // is placed in, which is where the spawner used to look.
      const base = mkdtempSync(join(tmpdir(), 'piher-agent-base-'));
      held.base = base;
      const agentsDir = join(base, '.piher', 'agents');
      mkdirSync(agentsDir, { recursive: true });
      writeFileSync(join(agentsDir, 'project-owner.json'), JSON.stringify({
        name: 'project-owner', version: '1.0.0',
        manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['tech-lead'] } },
      }));
      writeFileSync(join(agentsDir, 'tech-lead.json'), JSON.stringify({
        name: 'tech-lead', version: '1.0.0',
        manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['worker-default'] } },
      }));
      writeFileSync(join(agentsDir, 'reviewer.json'), JSON.stringify({
        name: 'reviewer', version: '1.0.0', manifest: { tools: ['read'] },
      }));

      // S4: a target the caller's file does not name is refused — before any pane exists — and the
      // refusal names the caller, the target and the entry that was read.
      const refused = await runSubagentRejects(env.pi, { description: 'not mine', prompt: PROMPT, agent: 'reviewer' }, env.cwd);
      assert.match(refused, /agent "project-owner" may not spawn "reviewer"/, 'caller and target');
      assert.match(refused, /`delegate\.spawn` entry \(read from /, 'and the entry the decision came from');
      assert.ok(refused.includes(join(agentsDir, 'project-owner.json')), `the caller's file is named: ${refused}`);
      assert.match(refused, /names tech-lead/, 'what it does authorize');
      assert.equal(env.spawnEnvs.length, 0, 'no pane was made for a refused edge');

      // The listed target goes through, at the process's base, and the row records that base.
      const spawned = await runSubagent(env.pi, { description: 'lead', prompt: PROMPT, agent: 'tech-lead' }, env.cwd);
      await waitFor(() => env.spawnEnvs.length === 1);
      const taskId = spawned.details?.taskId as string;
      assert.equal(readTaskRecord(env.cwd, taskId)?.agentBase, base, 'the row records the base it composed at');
      assert.equal(env.spawnEnvs[0]!.PIHER_AGENT_BASE, base, 'and hands the child the same one');
      assert.equal(env.spawnEnvs[0]!.PIHER_DELEGATE, '1', 'the child may delegate: its own file says so');
      const carried = JSON.parse(env.spawnEnvs[0]!.PIHER_AGENT_MANIFEST!) as { agent?: string; delegate?: unknown };
      assert.equal(carried.agent, 'tech-lead');
      assert.deepEqual(carried.delegate, { spawn: ['worker-default'] },
        'the edge the child will be allowed to cross travels with its agent (S1, S4)');

      // One catalog: `help` lists the same profiles the spawn composes from, at that same base.
      const help = await runSubagent(env.pi, { action: 'help' }, env.cwd);
      const listed = help.content[0]!.text;
      assert.match(listed, /- tech-lead —/, `the base catalog is the one help prints: ${listed.slice(0, 400)}`);
      assert.match(listed, /- reviewer —/, 'including the target the edge did not name');

      // A caller that declares nothing spawns nothing, whatever its tools allow (S4, S2).
      held.self = { agent: 'reviewer', tools: ['read', 'subagent'], permissions: { '*': 'allow' }, unknownTools: 'deny' };
      const nothing = await runSubagentRejects(env.pi, { description: 'no right', prompt: PROMPT, agent: 'reviewer' }, env.cwd);
      assert.match(nothing, /agent "reviewer" may not spawn "reviewer"/);
      assert.match(nothing, /no `delegate` is declared in its manifest/, 'tools are not an edge');
      assert.equal(env.spawnEnvs.length, 1, 'and still no second pane');
    }, { deps: { getAgentBase: () => held.base, getSelfManifest: () => held.self as never } });
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});

test('spawn: a chain that reaches an agent twice, and a level past the ceiling, are refused before a pane (S5b, S6)', async () => {
  const held: { ceiling: number | null; self: { agent: string; tools: string[]; permissions: Record<string, string>; unknownTools: 'allow' | 'deny'; delegate?: { spawn?: string[] } } } = {
    ceiling: null,
    self: { agent: 'master', tools: ['read', 'subagent'], permissions: { '*': 'allow' }, unknownTools: 'deny', delegate: {} },
  };
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const agentsDir = join(env.cwd, '.piher', 'agents');
    mkdirSync(agentsDir, { recursive: true });
    // An open declaration: nothing in the files forbids any of these names, which is what S5b covers.
    for (const name of ['coordinator', 'tech-lead']) {
      writeFileSync(join(agentsDir, `${name}.json`), JSON.stringify({
        name, version: '1.0.0', manifest: { tools: ['read', 'subagent'], delegate: {} },
      }));
    }
    /** This process at some depth: its own agent (the caller) and the chain that produced it. */
    const asLevel = (chain: string[]): void => {
      held.self = { ...held.self, agent: chain.at(-1)! };
      process.env.PIHER_DELEGATION = JSON.stringify({
        parentPaneId: 't0', parentSessionId: 'root-sess', rootSessionId: 'root-sess',
        chain, taskId: 'task-mid', description: 'own a project', agent: chain.at(-1), lifecycle: 'persistent',
      });
    };
    const ambient = process.env.PIHER_DELEGATION;
    try {
      // S5b: the target already appears in the chain this spawn would join — refused with the chain,
      // and with NO ceiling set at all, which is the case the rule exists for.
      asLevel(['master', 'coordinator']);
      const cycle = await runSubagentRejects(env.pi, { description: 'loop', prompt: PROMPT, agent: 'coordinator' }, env.cwd);
      assert.match(cycle, /agent "coordinator" may not spawn "coordinator"/, 'naming the caller and the target');
      assert.match(cycle, /already appears in the chain this spawn would join \(master → coordinator → coordinator\)/, 'naming the chain');
      assert.doesNotMatch(cycle, /ceiling/, 'a rule with no number in it');
      assert.equal(env.spawnEnvs.length, 0, 'no pane was made for a loop');

      // S6: one level deeper, with a ceiling of 3, refuses a child at level 4.
      asLevel(['master', 'coordinator', 'tech-lead']);
      held.ceiling = 3;
      const over = await runSubagentRejects(env.pi, { description: 'too deep', prompt: PROMPT, agent: 'worker-default' }, env.cwd);
      assert.match(over, /level 4/, 'the level it would create');
      assert.match(over, /level ceiling is 3/, 'the ceiling that refused it');
      assert.match(over, /coordinator → tech-lead → worker-default/, 'the chain so far, target included');
      assert.equal(env.spawnEnvs.length, 0, 'and still no pane');

      // The number itself travels: the child carries the ceiling its parent resolved, and a tree with
      // none removes any value the host had exported.
      held.ceiling = 4;
      await runSubagent(env.pi, { description: 'allowed', prompt: PROMPT, agent: 'worker-default' }, env.cwd);
      await waitFor(() => env.spawnEnvs.length === 1);
      assert.equal(env.spawnEnvs[0]!.PIHER_MAX_LEVEL, '4', 'exactly at the ceiling, and the number rides the spawn');
      held.ceiling = null;
      await runSubagent(env.pi, { description: 'unbounded', prompt: PROMPT, agent: 'worker-default' }, env.cwd);
      await waitFor(() => env.spawnEnvs.length === 2);
      assert.equal(env.spawnEnvs[1]!.PIHER_MAX_LEVEL, '0', 'no ceiling travels as the explicit 0, never as silence');

      // A knob nobody can parse is refused at the spawn; it is never read as "no ceiling".
      const previous = process.env.PIHER_MAX_LEVEL;
      process.env.PIHER_MAX_LEVEL = '3x';
      try {
        const invalid = await runSubagentRejects(env.pi, { description: 'typo', prompt: PROMPT, agent: 'worker-default' }, env.cwd);
        assert.match(invalid, /PIHER_MAX_LEVEL="3x" is not a level/);
        assert.match(invalid, /unset for the derived ceiling, 0 for no ceiling, or an integer >= 1/,
          'the grammar is spelled out where the typo is reported');
      } finally {
        if (previous === undefined) delete process.env.PIHER_MAX_LEVEL;
        else process.env.PIHER_MAX_LEVEL = previous;
      }
      assert.equal(env.spawnEnvs.length, 2, 'and no pane was made for it');
    } finally {
      if (ambient === undefined) delete process.env.PIHER_DELEGATION;
      else process.env.PIHER_DELEGATION = ambient;
    }
  }, { deps: { getLevelCeiling: () => held.ceiling, getSelfManifest: () => held.self as never } });
});

test('spawn: the ceiling is measured at every spawn and at every revive, from the live declaration and the files (S6)', async () => {
  const held: { self: { agent: string; tools: string[]; permissions: Record<string, string>; unknownTools: 'allow' | 'deny'; delegate?: { spawn?: string[] } } } = {
    self: { agent: 'project-owner', tools: ['read', 'subagent'], permissions: { '*': 'allow' }, unknownTools: 'deny', delegate: { spawn: ['tech-lead'] } },
  };
  const ambient = process.env.PIHER_DELEGATION;
  delete process.env.PIHER_DELEGATION; // a root: no parent, no chain of its own
  try {
    await withWorkerEnv(async (env) => {
      env.parkPollers();
      const agentsDir = join(env.cwd, '.piher', 'agents');
      mkdirSync(agentsDir, { recursive: true });
      const writeAgent = (name: string, delegate?: { spawn: string[] }): void => {
        writeFileSync(join(agentsDir, `${name}.json`), JSON.stringify({
          name, version: '1.0.0',
          manifest: { tools: ['read', 'subagent'], ...(delegate ? { delegate } : {}) },
        }));
      };
      writeAgent('project-owner', { spawn: ['tech-lead'] });
      writeAgent('tech-lead', { spawn: ['worker'] });
      writeAgent('worker');

      // The root's declaration names a three-level chain, measured on THIS call.
      const first = await runSubagent(env.pi, { description: 'lead', prompt: PROMPT, agent: 'tech-lead' }, env.cwd);
      await waitFor(() => env.spawnEnvs.length === 1);
      assert.equal(env.spawnEnvs[0]!.PIHER_MAX_LEVEL, '3', 'the written graph, measured at the spawn');
      const paneId = first.details?.paneId as string;
      const taskId = first.details?.taskId as string;

      // A revive continues the same level: it carries the ceiling a fresh spawn would hand it. The
      // frozen-at-boot state this replaces left the revived level unbounded instead.
      await waitFor(() => env.frames.length >= 1);
      await env.settle(paneId, taskId, 'REPORT: alive');
      env.paneGone = true;
      await runSubagent(env.pi, { action: 'send', agentId: paneId, message: 'continue' }, env.cwd);
      await waitFor(() => env.spawnEnvs.length === 2);
      assert.equal(env.spawnEnvs[1]!.PIHER_SUBAGENT, '1', 'a revive is still a child');
      assert.equal(env.spawnEnvs[1]!.PIHER_MAX_LEVEL, '3', 'and it carries the level ceiling its generation obeyed');

      // An agent file edited mid-session moves the number: it is a read, not a snapshot.
      writeAgent('worker', { spawn: ['reviewer'] });
      writeAgent('reviewer');
      await runSubagent(env.pi, { description: 'lead again', prompt: PROMPT, agent: 'tech-lead' }, env.cwd);
      await waitFor(() => env.spawnEnvs.length === 3);
      assert.equal(env.spawnEnvs[2]!.PIHER_MAX_LEVEL, '4', 'the edit is measured, not a start-time copy');

      // …and so does the declaration this process holds NOW: a switch to `{}` removes the derived bound.
      held.self = { ...held.self, delegate: {} };
      await runSubagent(env.pi, { description: 'lead once more', prompt: PROMPT, agent: 'tech-lead' }, env.cwd);
      await waitFor(() => env.spawnEnvs.length === 4);
      assert.equal(env.spawnEnvs[3]!.PIHER_MAX_LEVEL, '0', 'the live declaration decides, and "none" is stated as 0');
    }, { deps: { getSelfManifest: () => held.self } });
  } finally {
    if (ambient === undefined) delete process.env.PIHER_DELEGATION;
    else process.env.PIHER_DELEGATION = ambient;
  }
});

test('spawn: the root’s own agent is in the chain, so a root cannot spawn an agent equal to its own (S5b, S14)', async () => {
  const held = {
    self: {
      agent: 'coordinator', tools: ['read', 'subagent'], permissions: { '*': 'allow' } as Record<string, string>,
      unknownTools: 'deny' as const, delegate: {},
    },
  };
  const ambient = process.env.PIHER_DELEGATION;
  delete process.env.PIHER_DELEGATION;
  try {
    await withWorkerEnv(async (env) => {
      env.parkPollers();
      const agentsDir = join(env.cwd, '.piher', 'agents');
      mkdirSync(agentsDir, { recursive: true });
      // An open declaration: nothing in the files forbids the name, and no ceiling is set.
      writeFileSync(join(agentsDir, 'coordinator.json'), JSON.stringify({
        name: 'coordinator', version: '1.0.0', manifest: { tools: ['read', 'subagent'], delegate: {} },
      }));
      const refused = await runSubagentRejects(env.pi, { description: 'self', prompt: PROMPT, agent: 'coordinator' }, env.cwd);
      assert.match(refused, /agent "coordinator" may not spawn "coordinator"/, 'the root cannot spawn itself');
      assert.match(refused, /coordinator → coordinator/, 'and the chain says so, root first');
      assert.equal(env.spawnEnvs.length, 0, 'no pane was made for it');
    }, { deps: { getSelfManifest: () => held.self } });
  } finally {
    if (ambient === undefined) delete process.env.PIHER_DELEGATION;
    else process.env.PIHER_DELEGATION = ambient;
  }
});

test('P3: a send steers a worker that is mid-turn, and the result reports the delivery', async (t) => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    /** The worker the first subtest spawns; the second one sends to it again. */
    let steerTaskId: string | null = null;

    await t.test('a steer to a working worker is applied, and its tool result says so', async () => {
      const spawned = await runSubagent(env.pi, { description: 'steer probe', prompt: PROMPT }, env.cwd);
      const paneId = spawned.details?.paneId as string;
      await waitFor(() => env.frames.length === 1);
      // The worker is mid-tool-call: the core reports it working, which is the state this channel
      // exists for (`terminal.send --if idle` refuses exactly here).
      env.statuses[paneId] = 'working';
      const sent = await runSubagent(env.pi, { action: 'send', agentId: paneId, message: 'wrap up and report' }, env.cwd);
      // S15: the contract's wording, used only because the worker read the command (spec contracts.md).
      assert.match(sent.content[0]!.text, /^Message sent to subagent [a-z0-9-]+@p2\.$/);
      assert.equal(env.commands.length, 1, 'one command document carried the send');
      assert.equal(env.commands[0]!.paneId, 'p2', 'named by the worker address (S9)');
      assert.equal(env.commands[0]!.value.deliverAs, 'steer', 'delivered as pi’s steer, not queued behind the turn');
      assert.equal(env.commands[0]!.value.text, 'wrap up and report');
      assert.equal(env.frames.at(-1)!.channel, 'core');
      assert.equal(env.frames.at(-1)!.text, 'wrap up and report', 'the worker received the text itself');
      // Applying it is not the same as being read: the worker cleared the document it applied (S11).
      assert.equal((await env.client.docGet('piher.cmd.p2'))?.value, null, 'the applied command is cleared');
      // A delivery the worker took re-arms the row: a turn is coming, and its settlement belongs to
      // this request.
      steerTaskId = spawned.details?.taskId as string;
      assert.equal(readTaskRecord(env.cwd, steerTaskId)?.gen.consumedAt, null,
        'the applied steer re-arms the row');
      delete env.statuses[paneId];
    });

    await t.test('a worker that never reads its command is refused, and its row is not re-armed', async () => {
      env.commandPickup = 'silent';
      const panesBefore = env.commands.length;
      assert.ok(steerTaskId, 'the first subtest spawned the worker');
      // The row is settled before the send, so "still settled afterwards" is what the assertion means.
      await env.settle('p2', steerTaskId, 'REPORT: done');
      const settledAt = readTaskRecord(env.cwd, steerTaskId)?.gen.consumedAt ?? null;
      assert.notEqual(settledAt, null, 'the worker was settled before the send');
      const rejected = await runSubagentRejects(env.pi, { action: 'send', agentId: 'p2', message: 'anyone there?' }, env.cwd);
      // S16 keeps the diagnosis this replaces: a live pane whose extension host is not watching.
      assert.match(rejected, /is alive and its message channel did not confirm the write/);
      assert.match(rejected, /piher\.cmd\.p2/);
      assert.match(rejected, /Nothing is confirmed delivered/);
      assert.match(rejected, /action "retire" ends the row/);
      // `resume` only works in the task's own workspace: offering it here was a dead end.
      assert.doesNotMatch(rejected, /action "resume"/);
      assert.equal(env.commands.length, panesBefore + 1, 'the write did land in the core');
      const held = await env.client.docGet('piher.cmd.p2');
      assert.equal((held?.value as { text?: string } | null)?.text, 'anyone there?', 'the command stays queued (S12)');
      // A command nobody read started no turn: re-arming would list the row as running and then report
      // silence for work the worker never received.
      assert.equal(readTaskRecord(env.cwd, steerTaskId)?.gen.consumedAt, settledAt,
        'an unread command does not re-arm the row');
      assert.ok(!(env.port.current?.listRunningSubs() ?? []).some((s) => s.paneId === 'p2'),
        'and it is not listed as running');
      env.commandPickup = 'applied';
    });
  }, { policy: { commandPickupMs: 300 } });
});

test('send/resume: short prefixes resolve at four characters and report ambiguity or misses', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const spawned = await runSubagent(env.pi, { description: 'background task', prompt: PROMPT }, env.cwd);
    await waitFor(() => env.frames.length === 1);
    const fullTaskId = spawned.details?.taskId as string;
    assert.ok(typeof fullTaskId === 'string' && fullTaskId.length >= 8);
    const short8 = fullTaskId.slice(0, 8);
    const short4 = fullTaskId.slice(0, 4);

    const sent8 = await runSubagent(env.pi, { action: 'send', agentId: short8, message: '8-char prefix message' }, env.cwd);
    assert.match(sent8.content[0]!.text, /Message sent to subagent [a-z0-9-]+@p2/);
    assert.equal(env.frames[1]!.text, '8-char prefix message');

    await runSubagent(env.pi, { action: 'send', agentId: short4, message: '4-char prefix message' }, env.cwd);
    assert.equal(env.frames.length, 3);
    // Two follow-ups in, the worker is mid-turn, which is what `resume` must refuse.
    env.statuses.p2 = 'working';

    assert.match(await runSubagentRejects(env.pi, { action: 'send', agentId: fullTaskId.slice(0, 3), message: 'x' }, env.cwd), /too short \(minimum 4 characters\)/);
    assert.match(await runSubagentRejects(env.pi, { action: 'send', agentId: '00000000', message: 'x' }, env.cwd), /unknown subagent id "00000000"/);

    const live = await runSubagent(env.pi, { action: 'resume', taskId: short8 }, env.cwd);
    assert.match(live.content[0]!.text, /already running as pane/);
    assert.equal(live.details?.taskId, fullTaskId);
    // The probe decides from here: the worker reports idle, so there is no turn in flight to protect.
    delete env.statuses.p2;
    const resumed = await runSubagent(env.pi, { action: 'resume', taskId: short8 }, env.cwd);
    assert.match(resumed.content[0]!.text, /resumed subagent/);
    assert.equal(resumed.details?.taskId, fullTaskId, 'resume reports the full taskId');
    assert.match(await runSubagentRejects(env.pi, { action: 'resume', taskId: fullTaskId.slice(0, 3) }, env.cwd), /too short \(minimum 4 characters\)/);
    assert.match(await runSubagentRejects(env.pi, { action: 'resume', taskId: 'ffffffff' }, env.cwd), /no history for task "ffffffff"/);

    // A second generation sharing the prefix makes the four-character prefix ambiguous.
    const ambiguousTaskId = `${short4}9999-0000-1111-2222-333344445555`;
    seedTaskDocuments(null, [{
      taskId: ambiguousTaskId, kind: 'task', paneId: 'p3', tabId: 't0', cwd: env.cwd,
      description: 'ambiguous conflict task', sessionFile: null, launchCommand: ['node', 'cli.js'],
      createdAt: Date.now() + 10,
    }]);
    env.port.current?.listRunningSubs();
    const ambiguous = await runSubagentRejects(env.pi, { action: 'resume', taskId: short4 }, env.cwd);
    assert.match(ambiguous, /ambiguous task id/);
    assert.match(ambiguous, new RegExp(fullTaskId));
    assert.match(ambiguous, new RegExp(ambiguousTaskId));
  });
});

test('resume: a task spawned from a linked worktree lives in the repository tasks and resumes from the main checkout', async () => {
  const wt = mkdtempSync(join(tmpdir(), 'piher-resume-wt-'));
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    // A linked worktree is a `.git` FILE whose gitdir points into the main checkout and whose
    // commondir names the shared git dir — the repository, never the worktree, owns the tasks.
    const wtGitdir = join(env.cwd, '.git', 'worktrees', 'wt');
    mkdirSync(wtGitdir, { recursive: true });
    writeFileSync(join(wtGitdir, 'commondir'), '../..\n');
    writeFileSync(join(wt, '.git'), `gitdir: ${wtGitdir}\n`);

    const spawned = await runSubagent(env.pi, { description: 'cross-worktree task', prompt: PROMPT, cwd: wt }, env.cwd);
    await waitFor(() => env.frames.length === 1);
    const taskId = spawned.details?.taskId as string;

    const repoLedger = repoTasksDir(env.cwd)!;
    // The spawn must not wait on the record write (S41 keeps it off the spawn's critical path), so a
    // test that reads the file waits for the write instead of assuming it already landed.
    const spawnedRecord = join(repoLedger, `${taskId}.json`);
    await waitFor(() => existsSync(spawnedRecord));
    assert.deepEqual(
      (JSON.parse(readFileSync(spawnedRecord, 'utf8')) as { rows: Array<{ cwd: string }> }).rows[0]!.cwd,
      wt,
      'the worktree spawn is recorded in the repository tasks',
    );
    assert.equal(repoTasksDir(wt), repoLedger, 'the worktree itself holds no tasks');

    // The worker holds its first turn, so `resume` must refuse it; with the turn over and the pane
    // gone, a revive is the honest answer.
    env.statuses.p2 = 'working';
    assert.match(await runSubagent(env.pi, { action: 'resume', taskId }, env.cwd).then((r) => r.content[0]!.text), /already running as pane/);
    delete env.statuses.p2;
    env.paneGone = true;
    const resumed = await runSubagent(env.pi, { action: 'resume', taskId }, env.cwd);
    assert.match(resumed.content[0]!.text, /resumed subagent/);
    assert.equal(resumed.details?.taskId, taskId);
    const row = readTaskRecord(env.cwd, taskId);
    assert.equal(row?.cwd, wt, 'revive keeps the checkout the task was spawned into');

    // A resume asked for from the worktree resolves the same task directory (S41): the miss
    // message names that directory, never one under the worktree or the agent root.
    const miss = await runSubagentRejects(env.pi, { action: 'resume', taskId: 'ffffffff' }, wt);
    assert.ok(miss.includes(repoLedger), `resume from a worktree reads the repository tasks: ${miss}`);
    assert.ok(!miss.includes(join(wt, '.piher')), 'never a task directory under the worktree');
  }, { childCwd: wt });
});

test('admission: resumes waiting for their pane cannot hold a spawn behind them', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const first = await runSubagent(env.pi, { description: 'task that settles first', prompt: PROMPT }, env.cwd);
    await waitFor(() => env.frames.length === 1);
    const taskId = first.details?.taskId as string;
    await env.settle(first.details?.paneId as string, taskId, 'REPORT: done');
    const panesBefore = env.spawnLabels.length;

    // Every revive now waits for its pane's agent to report `idle` from the core: a slow boot that
    // DOES finish, so the wait is the only thing the four calls are doing when the spawn arrives. The
    // cap is four, so a cap that covered readiness would leave no slot for the spawn.
    env.notReady.add('p2');
    let finished = 0;
    const resumes = [1, 2, 3, 4].map(() => {
      const call = runSubagent(env.pi, { action: 'resume', taskId }, env.cwd);
      void call.then(() => { finished += 1; }, () => { finished += 1; });
      return call;
    });
    await waitFor(() => env.spawnLabels.length === panesBefore + 4);
    assert.equal(finished, 0, 'all four resumes are past pane creation and waiting for the core');

    const started = Date.now();
    const spawn = await runSubagent(env.pi, { description: 'task queued behind it', prompt: PROMPT }, env.cwd);
    const elapsed = Date.now() - started;
    assert.match(spawn.content[0]!.text, /^started subagent/);
    assert.ok(elapsed < 150, `a spawn must not queue behind a resume that waits for readiness (took ${elapsed}ms)`);
    assert.equal(finished, 0, 'the spawn returned while every resume was still waiting for its agent');

    env.notReady.delete('p2');
    for (const resumed of await Promise.all(resumes)) {
      assert.match(resumed.content[0]!.text, /resumed subagent .* from task/);
    }
    await waitFor(() => env.frames.length === 2);
  }, { policy: { spawnIntervalMs: 0 } });
});

test('tasks: a spawn outside a git repository records under the agent dir, and says nothing to warn about', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const spawned = await runSubagent(env.pi, { description: 'no-repository task', prompt: PROMPT }, env.cwd);
    await waitFor(() => env.frames.length === 1);
    assert.match(spawned.content[0]!.text, /^started subagent/, 'the spawn is not failed by bookkeeping');
    assert.doesNotMatch(
      spawned.content[0]!.text,
      /could not be written/,
      'the acknowledgement has nothing to warn about: the record lands in the agent dir',
    );
    assert.equal(mainWorktreeRoot(env.cwd), null, 'the directory is in no repository');
    const dir = repoTasksDir(env.cwd);
    assert.ok(dir.startsWith(join(process.env.PI_CODING_AGENT_DIR!, 'piher', 'repos')), `records go to the agent dir: ${dir}`);
    const taskId = spawned.details?.taskId as string;
    assert.match(taskId, /^[0-9a-f-]{8,}$/);
    const row = readTaskRecord(env.cwd, taskId);
    assert.ok(row, 'the task has a record: it can be listed, retired and resumed after a restart');
    assert.equal(row.taskId, taskId);
    // Resume gets past the lookup instead of refusing for want of a repository.
    assert.match(
      await runSubagentRejects(env.pi, { action: 'resume', taskId: 'ffffffff-0000-4111-8222-333333333333' }, env.cwd),
      /no history for task/,
      'resume reads this directory\'s records, not a missing repository',
    );
  }, { gitRepo: false });
});

test('tasks: outside a repository the record and its view id outlive a restart, and an id left behind says why', async () => {
  const masterSession = (cwd: string) => join(cwd, 'master-session.jsonl');
  // An id an older run left in the view, with no record behind it: the case that used to answer
  // "unknown subagent id" with an empty list.
  const dangling = 'ffffffff-0000-4111-8222-333333333333';
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const spawned = await runSubagent(env.pi, { description: 'no-repository view', prompt: PROMPT }, env.cwd);
    await waitFor(() => env.frames.length === 1);
    const taskId = spawned.details?.taskId as string;
    assert.deepEqual(readTaskView(masterSession(env.cwd)), [taskId], 'the view names a task its record answers for');

    writeTaskView(masterSession(env.cwd), [dangling]);
    await env.remount!('reload');
    assert.match(
      await runSubagentRejects(env.pi, { action: 'retire', agentId: dangling.slice(0, 8) }, env.cwd),
      /has no record in this repository's tasks/,
      'a view id no record answers for names the reason instead of reading as unknown',
    );
  }, { gitRepo: false, sessionFile: masterSession });
});

test('tasks: a real git worktree resolves to the main checkout (git, not a simulation)', () => {
  const repo = mkdtempSync(join(tmpdir(), 'piher-ledger-real-'));
  const wt = mkdtempSync(join(tmpdir(), 'piher-ledger-real-wt-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  try {
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    git('worktree', 'add', '-q', wt, '-b', 'ledger-wt');
    mkdirSync(join(repo, 'packages'));
    assert.equal(repoTasksDir(join(repo, 'packages')), repoTasksDir(repo), 'a subdirectory resolves to its repository');
    assert.equal(repoTasksDir(wt), repoTasksDir(repo), 'the worktree writes the repository tasks');
    assert.ok(!repoTasksDir(wt).startsWith(repo), 'and never into the checkout: no .piher/ to gitignore');
    // A directory above the repository is in no repository, so it keeps its own records elsewhere.
    assert.notEqual(repoTasksDir(dirname(repo)), repoTasksDir(repo), 'no tasks above the repository');
  } finally {
    rmSync(wt, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

/* ── git adapter (folded from git-adapter.test.ts) ──────────────── */

test('run: prefixes git -C cwd, forwards the timeout, and the wrappers build their own argv', async () => {
  const calls: Array<{ file: string; args: readonly string[]; timeout: number }> = [];
  const exec: GitExecFile = async (file, args, opts) => {
    calls.push({ file, args, timeout: opts.timeout });
    return { stdout: 'ok\n', stderr: '' };
  };
  const result = await new NodeGitAdapter('git', 1234, exec).run('/repo', ['rev-parse', 'HEAD']);
  assert.equal(result.stdout, 'ok\n');
  assert.deepEqual(calls, [{ file: 'git', args: ['-C', '/repo', 'rev-parse', 'HEAD'], timeout: 1234 }]);

  const seen: string[][] = [];
  const git = new NodeGitAdapter('git', 1000, async (_file, args) => { seen.push([...args]); return { stdout: 'out', stderr: '' }; });
  await git.listWorktrees('/wt');
  await git.status('/wt');
  assert.deepEqual(seen[0], ['-C', '/wt', 'worktree', 'list', '--porcelain']);
  assert.deepEqual(seen[1], ['-C', '/wt', 'status', '--short']);
});

const GIT_FAILURES: Array<{ name: string; args: string[]; thrown: () => unknown; expected: RegExp }> = [
  { name: 'Error carrying a code', args: ['status', '--porcelain'], thrown: () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), expected: /^Git status failed: ENOENT/ },
  { name: 'non-Error throw', args: ['diff'], thrown: () => 'boom', expected: /^Git diff failed: boom$/ },
];

test('run: every failure becomes a GitError naming the operation', async () => {
  for (const c of GIT_FAILURES) {
    const exec: GitExecFile = async () => { throw c.thrown(); };
    await assert.rejects(
      () => new NodeGitAdapter('git', 1000, exec).run('/repo', c.args),
      (err: Error) => {
        assert.match(err.message, c.expected, c.name);
        return true;
      },
    );
  }
});

test('slugs: spawn allocates and dedupes; list/send accept slug, slug@paneId, and bare paneId', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const first = await runSubagent(env.pi, { description: 'fix auth flow', prompt: PROMPT }, env.cwd);
    await waitFor(() => env.frames.length === 1);
    assert.equal(first.details?.slug, 'fix-auth-flow');
    assert.equal(first.details?.paneId, 'p2');

    const second = await runSubagent(env.pi, { description: 'Fix Auth Flow!', prompt: PROMPT }, env.cwd);
    assert.equal(second.details?.slug, 'fix-auth-flow-2', 'a repeated description gets a numbered slug');
    assert.equal(second.details?.paneId, 'p3');
    // Both spawns inject their prompt off the caller's turn; wait for them before counting frames,
    // or a late boot prompt reads as the follow-up this test is about (spawn is always async).
    await waitFor(() => env.frames.length === 2);

    const listed = await runSubagent(env.pi, { action: 'list' }, env.cwd);
    const text = listed.content[0]!.text as string;
    assert.match(text, /fix-auth-flow@p2/, 'list prints slug@paneId');
    assert.match(text, /fix-auth-flow-2@p3/);

    // Bare slug, combined ref, and bare paneId all resolve to the SAME worker.
    for (const ref of ['fix-auth-flow', `fix-auth-flow@p2`, 'p2']) {
      env.frames.length = 0;
      const sent = await runSubagent(env.pi, { action: 'send', agentId: ref, message: `ping ${ref}` }, env.cwd);
      assert.match(sent.content[0]!.text, /Message sent to subagent fix-auth-flow@p2/, `ref "${ref}" resolves`);
      assert.equal(env.frames.length, 1, `ref "${ref}" reaches exactly one pane`);
      assert.equal((env.frames[0] as { type?: string }).type, 'follow_up', 'a send is a follow-up, not a boot prompt');
      assert.equal((env.frames[0] as { text?: string }).text, `ping ${ref}`);
    }
    // A stale combined ref (revived row changed its paneId) still resolves through the slug part.
    const stale = await runSubagent(
      env.pi, { action: 'send', agentId: 'fix-auth-flow@pOld', message: 'still me' }, env.cwd);
    assert.match(stale.content[0]!.text, /Message sent to subagent fix-auth-flow@p2/);
  }, { paneSeq: true });
});

/* ── P1: TaskRow + the two documents ───────────────────────────── */

test('tasks: a reload restores two workers from the records, and both retire by ref', async () => {
  const sessionStamp = '2026-11-07T00-00-00-000Z_aaaaaaaa-0000-4000-8000-000000000000.jsonl';
  const sessionFor = (cwd: string): string => join(cwd, sessionStamp);
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const sessionFile = sessionFor(env.cwd);
    const spawn = (description: string) =>
      runSubagent(env.pi, { description, prompt: PROMPT }, env.cwd);
    const first = await spawn('reload probe one');
    const second = await spawn('reload probe two');
    await waitFor(() => env.frames.length === 2);
    const ids = [first.details?.taskId, second.details?.taskId] as string[];
    const piBefore = env.pi;

    // A master restart: the branch is empty, so whatever `list` shows comes from the view
    // and the records alone. The old panes are gone with the old session, so core lists nothing.
    await env.remount!('reload');
    env.paneGone = true;
    const text = (await runSubagent(env.pi, { action: 'list' }, env.cwd)).content[0]!.text;
    const refs = text.split('\n').map((line) => line.split(' ')[0]!);
    assert.equal(refs.length, 2, `a reload lists both workers: ${text}`);
    for (const ref of refs) assert.match(ref, /^[a-z0-9-]+@p[0-9]+$/);

    // Both refs retire: the pane is gone, so the probe says no turn is in flight to protect.
    for (const ref of refs) {
      const retired = await runSubagent(env.pi, { action: 'retire', agentId: ref }, env.cwd);
      assert.match(retired.content[0]!.text, /retired — pane and tab gone/);
    }

    // The view references both ids, and each record file holds its row.
    assert.deepEqual(readTaskView(sessionFile), ids);
    for (const [i, taskId] of ids.entries()) {
      const row = readTaskRecord(env.cwd, taskId);
      assert.ok(row, `record exists for ${taskId}`);
      assert.equal(row.taskId, taskId);
      assert.equal(row.description, i === 0 ? 'reload probe one' : 'reload probe two');
      assert.equal(row.gen.paneId, refs[i]!.split('@')[1]);
      assert.ok(row.retiredAt !== null, 'retire wrote the decision into the record');
    }

    // No session entry was appended: the branch is not a document in this model.
    for (const [n, pi] of [piBefore, env.pi].entries()) {
      const subs = pi.entries.some(([type]) => type === 'piher.subs');
      assert.ok(!subs, `mount #${n + 1} appended no piher.subs entry`);
    }
  }, { paneSeq: true, sessionFile: sessionFor });
});

const aStamp = '2026-11-07T00-00-00-000Z_aaaaaaaa-0000-4000-8000-000000000000.jsonl';

// A foreign action must leave the row's identity and decision alone. The owning session's
// poller still watches the pane and may honestly write delivery fields (gen.consumedAt,
// gen.reportDelivered) into its own record at any moment — one writer per document — so
// only those two are excluded; everything else is fixed at spawn or by a decision this
// session would have seen. A byte comparison would fail on the owner's write, not on ours.
function stableRowFields(row: TaskRow) {
  return {
    taskId: row.taskId,
    description: row.description,
    kind: row.kind,
    lifecycle: row.lifecycle,
    cwd: row.cwd,
    worktree: row.worktree,
    createdAt: row.createdAt,
    retiredAt: row.retiredAt,
    gen: {
      paneId: row.gen.paneId,
      slug: row.gen.slug,
      tabId: row.gen.tabId,
      tabName: row.gen.tabName,
      sessionFile: row.gen.sessionFile,
      launchCommand: row.gen.launchCommand,
      startedAt: row.gen.startedAt,
    },
  };
}

test('ownership: foreign rows list marked, retire final, a relaunch starts new', async () => {
  // Two mounts share one repository directory with different session files. Foreignness derives
  // from the view alone: a record the view does not name belongs to another session (S10 keeps
  // the durable facts fixed, so no owner field exists to read).
  const bStamp = '2026-11-07T00-00-00-000Z_bbbbbbbb-0000-4000-8000-000000000000.jsonl';
  const words = ['one', 'two', 'three', 'four'];
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const workers: Array<{ taskId: string; slug: string; paneId: string }> = [];
    for (const [i, word] of words.entries()) {
      const spawned = await runSubagent(
        env.pi, { description: `shared worker ${word}`, prompt: PROMPT }, env.cwd);
      const text = spawned.content[0]!.text;
      workers.push({
        taskId: spawned.details?.taskId as string,
        slug: /started subagent ([a-z0-9-]+)@/.exec(text)![1]!,
        paneId: `p${2 + i}`,
      });
    }
    await waitFor(() => env.frames.length === 4);
    const [w1, w2, w3, w4] = workers;
    if (!w1 || !w2 || !w3 || !w4) throw new Error('four workers were not spawned');

    // B also spawns (a retry below needs it): its own pane ids, parked pollers.
    const bFrames: Delivery[] = [];
    let bPaneSeq = 0;
    let bMode: 'working' | 'gone' | 'idle' = 'working';
    const bSession = join(env.cwd, bStamp);
    const bKilled: string[] = [];
    const bMount = await mountSubagent({
      client: {
        getTerminal: async (id: string) => bMode === 'gone'
          ? null
          : terminalInfo({ id, state: 'live', status: bMode }),
        listTerminals: async () => [],
        watchChildren: () => fakeWatch({
          terminals: () => [], park: () => new Promise<never>(() => {}),
        }),
        run: async (o) => terminalInfo({ id: `q${2 + bPaneSeq++}`, cwd: o.cwd, labels: o.labels }),
        // S14: B's retry spawns, so its first task rides B's own core client.
        send: async (_id: string, text: string) => {
          bFrames.push({ channel: 'core', type: 'prompt', id: `send-${bFrames.length + 1}`, text, from: '' });
          return { started: true, status: 'working', turn: 1 };
        },
        kill: async (id: string) => { bKilled.push(`kill:${id}`); },
        remove: async (id: string) => { bKilled.push(`remove:${id}`); },
      },
      deps: { getSessionFile: () => bSession },
    });
    try {
      // B lists A's live workers with the foreign prefix, in the contract's line format.
      const listed = (await runSubagent(bMount.pi, { action: 'list' }, env.cwd)).content[0]!.text;
      const lines = listed.split('\n');
      assert.equal(lines.length, 4, `B lists all four foreign workers: ${listed}`);
      // Rows created in the same millisecond order by taskId, so match each worker by its own line.
      for (const w of workers) {
        const line = lines.find((l) => l.includes(`${w.slug}@${w.paneId}`));
        assert.ok(line, `B lists ${w.slug}@${w.paneId}: ${listed}`);
        const foreignLine = `^\\[otra sesión\\] ${w.slug}@${w.paneId} \\[running [^\\]]+\\]`;
        assert.match(line, new RegExp(foreignLine), `worker ${w.slug} is marked foreign`);
      }

      // Send and a relaunch on a live foreign row refuse with ownership, not finality: steering
      // would write a generation this session does not own.
      const bSend = { action: 'send', agentId: w1!.paneId, message: 'x' };
      assert.match(await runSubagentRejects(bMount.pi, bSend, env.cwd), /belongs to another session/);
      assert.match(
        await runSubagentRejects(bMount.pi, { action: 'spawn', taskId: w1!.taskId }, env.cwd),
        /belongs to another session/);

      // Foreign output answers from live probes: the row's identity and decision are
      // unchanged (delivery fields excluded — see stableRowFields), and B's view is untouched.
      const before = stableRowFields(readTaskRecord(env.cwd, w1!.taskId)!);
      const out = await runSubagent(bMount.pi, { action: 'output', agentId: w1!.paneId }, env.cwd);
      assert.equal(out.details!.reportDelivered, false);
      assert.deepEqual(stableRowFields(readTaskRecord(env.cwd, w1!.taskId)!), before);
      assert.equal(readTaskView(bSession), null, 'no view document grows from foreign rows');

      // Once the panes report gone, B stops listing them: no `no pane` line for foreign rows.
      bMode = 'gone';
      const gone = (await runSubagent(bMount.pi, { action: 'list' }, env.cwd)).content[0]!.text;
      assert.equal(gone, 'No subagents started (from this session view).');

      // B's retire drives one worker per id form the list line offers. The agents are idle,
      // so no turn blocks any retire; nothing is adopted anywhere.
      bMode = 'idle';
      const closes = [
        w1!.slug,
        `${w2!.slug}@${w2!.paneId}`,
        w3!.paneId,
        w4!.taskId.slice(0, 8),
      ];
      for (const ref of closes) {
        const retired = await runSubagent(bMount.pi, { action: 'retire', agentId: ref }, env.cwd);
        assert.match(retired.content[0]!.text, /retired — pane and tab gone/, `retire by ${ref}`);
      }
      assert.deepEqual(bKilled, [
        'kill:p2', 'remove:p2', 'kill:p3', 'remove:p3',
        'kill:p4', 'remove:p4', 'kill:p5', 'remove:p5',
      ], 'every foreign pane is retired');
      for (const w of workers) {
        const row = readTaskRecord(env.cwd, w.taskId);
        assert.ok(row, `${w.paneId} record exists`);
        assert.ok(row.retiredAt !== null, `${w.paneId} decision lands`);
      }
      assert.equal(readTaskView(bSession), null, 'retires adopt nothing into the view');

      // A's rows are still open in A's memory, but the refresh adopts the record's decision:
      // send and resume refuse with finality, and the next list drops them — all with no reload.
      assert.match(
        await runSubagentRejects(env.pi, { action: 'send', agentId: 'p2', message: 'x' }, env.cwd),
        /retired by the master/);
      assert.match(
        await runSubagentRejects(env.pi, { action: 'resume', taskId: w1!.taskId }, env.cwd),
        /retired by the master/);
      assert.equal(
        (await runSubagent(env.pi, { action: 'list' }, env.cwd)).content[0]!.text,
        'No subagents started (from this session view).');

      // A's relaunch of its B-retired row starts a new own task (S2): new id, same brief, and the
      // old record stays final on its original pane.
      const aRetried = await runSubagent(env.pi, { action: 'spawn', taskId: w1!.taskId }, env.cwd);
      assert.match(aRetried.content[0]!.text, /^started subagent/);
      const aNewId = aRetried.details?.taskId as string;
      assert.ok(aNewId && aNewId !== w1!.taskId, 'a new task, not a resurrection');
      const aOldRow = readTaskRecord(env.cwd, w1!.taskId);
      assert.ok(aOldRow, 'the old record still exists');
      assert.ok(aOldRow.retiredAt !== null, 'the old row stays final');
      assert.equal(aOldRow.gen.paneId, 'p2', 'no new generation on the retired task');
      const aNewRow = readTaskRecord(env.cwd, aNewId);
      assert.ok(aNewRow, 'the new record exists');
      assert.equal(aNewRow.description, 'shared worker one');

      // A relaunch of a foreign retired task starts a NEW task (S2): a new id in B's view alone,
      // the stored brief, A's row identity and decision unchanged (delivery excluded).
      const aRecordBefore = stableRowFields(readTaskRecord(env.cwd, w1!.taskId)!);
      const retried = await runSubagent(
        bMount.pi, { action: 'spawn', taskId: w1!.taskId }, env.cwd);
      assert.match(retried.content[0]!.text, /^started subagent/);
      const newTaskId = retried.details?.taskId as string;
      assert.ok(newTaskId !== w1!.taskId, 'a new task, not a resurrection');
      assert.deepEqual(readTaskView(bSession), [newTaskId], 'B’s view gains only the new id');
      assert.equal(readTaskRecord(env.cwd, newTaskId)?.description, 'shared worker one');
      await waitFor(() => bFrames.length === 1);
      assert.equal(bFrames[0]!.text, PROMPT, 'the stored brief is re-sent');
      assert.deepEqual(
        stableRowFields(readTaskRecord(env.cwd, w1!.taskId)!), aRecordBefore, 'A’s row is untouched');
    } finally {
      await bMount.root.fiber.dispose();
    }
  }, { paneSeq: true, sessionFile: (cwd) => join(cwd, aStamp) });
});

test('PIHER_SPAWN_INTERVAL_MS: a burst of delegations boots one at a time', async () => {
  // Six leads asked for in one message are six `pi` sessions bootstrapping in the same second — several
  // provider requests each, before any of them has read its task. The spacing is what keeps that fan-out
  // from reading as a rate limit, and it costs only the gap between starts.
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const spawned = await Promise.all([
      runSubagent(env.pi, { description: 'first', prompt: PROMPT }, env.cwd),
      runSubagent(env.pi, { description: 'second', prompt: PROMPT }, env.cwd),
    ]);
    const rows = spawned
      .map((r) => readTaskRecord(env.cwd, r.details?.taskId as string))
      .filter((row): row is NonNullable<typeof row> => row !== null)
      .map((row) => row.gen.startedAt)
      .sort((a, b) => a - b);
    assert.equal(rows.length, 2, 'both spawns landed');
    // `startedAt` is stamped a few ms into each spawn, so the assertion allows that jitter instead of
    // pretending the stamp is the gate itself; a missing spacer leaves them under a millisecond apart.
    assert.ok(rows[1]! - rows[0]! >= 400, `the second boot waited its turn (${rows[1]! - rows[0]!} ms)`);
  }, { policy: { spawnIntervalMs: 500 } });
});

test('tasks: spawn and retire create exactly the two documents, nothing else', async () => {
  // The phase headline: one task record plus the session view — no ledger, no registry file,
  // no branch entry, and no status key anywhere in either document.
  const stamp = '2026-11-07T00-00-00-000Z_dddddddd-0000-4000-8000-000000000000.jsonl';
  const keysOf = (value: unknown, acc: string[] = []): string[] => {
    if (Array.isArray(value)) {
      for (const entry of value) keysOf(entry, acc);
      return acc;
    }
    if (value !== null && typeof value === 'object') {
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        acc.push(key);
        keysOf(entry, acc);
      }
    }
    return acc;
  };
  const treeOf = (dir: string): string[] => {
    const out: string[] = [];
    const walk = (at: string, prefix: string): void => {
      for (const name of readdirSync(at)) {
        const full = join(at, name);
        const rel = prefix ? `${prefix}/${name}` : name;
        out.push(rel);
        if (statSync(full).isDirectory()) walk(full, rel);
      }
    };
    walk(dir, '');
    return out.sort();
  };
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const sessionFile = join(env.cwd, stamp);
    const spawned = await runSubagent(
      env.pi, { description: 'two-document probe', prompt: PROMPT }, env.cwd);
    await waitFor(() => env.frames.length === 1);
    const taskId = spawned.details?.taskId as string;
    env.paneGone = true;
    const retired = await runSubagent(env.pi, { action: 'retire', agentId: 'p2' }, env.cwd);
    assert.match(retired.content[0]!.text, /retired — pane and tab gone/);

    // Document one: the task record holds exactly one row, with the decision and no status.
    const recordFile = taskRecordPath(repoTasksDir(env.cwd)!, taskId);
    const recordJson: unknown = JSON.parse(readFileSync(recordFile, 'utf8'));
    const envelope = recordJson as { version: unknown; rows: unknown[] };
    assert.equal(envelope.version, 1);
    assert.equal(envelope.rows.length, 1, 'one row per record file');
    const row = readTaskRecord(env.cwd, taskId);
    assert.ok(row, 'the record parses');
    assert.equal(row.taskId, taskId);
    assert.ok(row.retiredAt !== null, 'retire wrote the decision');
    assert.ok(!keysOf(recordJson).includes('status'), 'no status key anywhere in the record');

    // Document two: the session view references exactly this task id, as ids and nothing else.
    assert.deepEqual(readTaskView(sessionFile), [taskId]);
    const viewPath = sessionStatePath(sessionFile, TASK_VIEW_NAME)!;
    const viewJson: unknown = JSON.parse(readFileSync(viewPath, 'utf8'));
    assert.equal((viewJson as { version: unknown }).version, 1);
    assert.ok(!keysOf(viewJson).includes('status'), 'no status key in the view either');
    assert.ok(!keysOf(viewJson).includes('rows'), 'the view holds ids, not rows');

    // Nothing else: the repository holds no `.piher/` at all, and the workspace state
    // directory under the agent dir holds only the record; no branch entry either.
    assert.equal(existsSync(join(env.cwd, '.piher')), false, 'delegation leaves nothing in the repository');
    assert.deepEqual(treeOf(workspaceStateDir(env.cwd)), ['tasks', `tasks/${taskId}.json`]);
    const branched = env.pi.entries.some(([type]) => type === 'piher.subs');
    assert.ok(!branched, 'no branch entry was appended');
  }, { sessionFile: (cwd) => join(cwd, stamp) });
});

test('tasks: no transcript path keeps the view in memory, records still land (S25)', async () => {
  // No `sessionFile` option: the host reports no transcript path, so there is no view document —
  // only the in-memory view — while task records still land in the workspace state dir.
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const spawned = await runSubagent(
      env.pi, { description: 'memory-view probe', prompt: PROMPT }, env.cwd);
    await waitFor(() => env.frames.length === 1);
    const taskId = spawned.details?.taskId as string;
    const text = (await runSubagent(env.pi, { action: 'list' }, env.cwd)).content[0]!.text;
    assert.match(text, /memory-view probe/, 'list still shows the worker from the memory view');
    const row = readTaskRecord(env.cwd, taskId);
    assert.equal(row?.taskId, taskId, 'the task record still lands under the repository');
    assert.equal(row?.description, 'memory-view probe');
  });
});

/* ── P1: settlement from the report document (spec S6–S7) ─────────────── */

test('P1: the worker report document settles on the turn event — exactly once', async () => {
  await withWorkerEnv(async (env) => {
    // No transcript settlement is possible here: the pipe server appends nothing, so only the
    // report document can settle this worker.
    env.transcript = null;
    env.gated = true;
    const spawned = await runSubagent(env.pi, { description: 'doc probe', prompt: PROMPT }, env.cwd);
    const paneId = spawned.details?.paneId as string;
    const taskId = spawned.details?.taskId as string;
    await waitFor(() => env.frames.length === 1);

    // The worker's own write, on its settle: the exact value the master must deliver.
    const DOC_TEXT = 'REPORT: the document is the settlement';
    await env.client.docSet(`piher.rep.${paneId}`, {
      taskId, turn: 1, stopReason: 'stop', session: null, text: DOC_TEXT, at: Date.now(),
    }, 0);
    // No transcript can settle this worker, and no settlement window exists any more: only the
    // report document can, and only the core's turn event brings the loop back to read it.
    env.turns[paneId] = 1;
    env.wakeWorker();
    await waitFor(() => env.pi.userSent.length === 1);
    const notice = env.pi.userSent[0]!.content;
    assert.match(notice, /Background subagent p2 \(doc probe\) finished and will do no further work/);
    assert.ok(notice.includes(DOC_TEXT), 'the settlement carries exactly the stored document text');

    // A second turn for the same document value delivers nothing twice.
    env.turns[paneId] = 2;
    env.wakeWorker();
    // The poll loop is gone (the settlement consumed the row), so no code path can deliver again;
    // one loop quantum passes to prove no straggler was already in flight.
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(env.pi.userSent.length, 1, 'the same document value never settles twice');
    const listed = (await runSubagent(env.pi, { action: 'list' }, env.cwd)).content[0]!.text;
    assert.match(listed, /doc-probe@p2 \[idle [^\]]+\]/, 'the settlement consumed the row');
  }, { policy: { subagentTimeoutMs: 3_600_000 } });
});

/* ── P4: settlement is the core's turn plus the worker's report (spec S5) ────── */

test('P4: a worker whose transcript is deleted mid-run still settles from its document', async () => {
  await withWorkerEnv(async (env) => {
    // Event-driven: the loop only moves when the core reports a turn for the worker.
    env.gated = true;
    const spawned = await runSubagent(env.pi, { description: 'doc-only probe', prompt: PROMPT }, env.cwd);
    const paneId = spawned.details?.paneId as string;
    const taskId = spawned.details?.taskId as string;
    await waitFor(() => env.frames.length === 1);
    await waitFor(() => existsSync(env.workerSessionFile));

    // Mid-run the worker's transcript disappears. Nothing the master could read remains — before P4
    // this was the shape that stalled a finished worker until the silence budget called it `failed`.
    rmSync(env.workerSessionFile);
    assert.equal(existsSync(env.workerSessionFile), false, 'the transcript is gone before the settle');

    // The worker settles and writes its report through its OWN writer (S6/S8): `planSettleWrite`
    // decides the value index.ts writes and `writeReportDocument` is the write itself, so what the
    // master reads below is what the worker's code produces — not a value this test made up. The
    // harness has no worker process to fire `agent_settled` in, so those two calls stand in for it.
    const DOC_TEXT = 'REPORT: the document is the only settlement left';
    const plan = planSettleWrite({
      isSubagent: true, clientAvailable: true, address: paneId, delegationTaskId: taskId,
      aborted: false, lastStopReason: 'stop', turn: 1, turnStopReason: 'stop',
      text: DOC_TEXT, why: null, session: null, at: Date.now(),
    });
    assert.ok(plan.kind === 'write', 'a settle with a channel always writes');
    assert.deepEqual(await writeReportDocument(env.client, paneId, plan.value), { ok: true, version: 1 });
    env.turns[paneId] = 1;
    env.wakeWorker();
    await waitFor(() => env.pi.userSent.length === 1, 8_000);

    const notice = env.pi.userSent[0]?.content ?? '';
    assert.ok(notice.includes(DOC_TEXT), `the settlement carries the document text: ${notice}`);
    assert.match(notice, /finished and will do no further work/);
    assert.doesNotMatch(notice, /left no closing message/);
    assert.ok(
      !env.pi.userSent.some((m) => /has shown no progress|stopped before settling/.test(m.content)),
      'a report document is a settlement, not a silent or lost worker',
    );
    const listed = (await runSubagent(env.pi, { action: 'list' }, env.cwd)).content[0]!.text;
    assert.match(listed, /doc-only-probe@p2 \[idle [^\]]+\]/, 'the settlement consumed the row');
  }, { policy: { subagentTimeoutMs: 3_600_000 } });
});

test('P4: a closing message in the transcript alone settles nothing', async () => {
  await withWorkerEnv(async (env) => {
    env.gated = true;
    const spawned = await runSubagent(env.pi, { description: 'transcript-only probe', prompt: PROMPT }, env.cwd);
    const paneId = spawned.details?.paneId as string;
    await waitFor(() => env.frames.length === 1);
    // The transcript holds a finalized assistant message (SUB_TEXT) and the core says a turn ran:
    // exactly what the deleted derivation used to announce as a settlement.
    assert.ok(existsSync(env.workerSessionFile), 'the transcript is there and readable');
    env.turns[paneId] = 1;
    env.wakeWorker();

    // No report document was written: the budget ends supervision and names the real finding — a
    // turn ran and no report arrived — instead of calling the worker silent.
    await waitFor(() => env.pi.userSent.length > 0, 8_000);
    assert.ok(
      env.pi.userSent.every((m) => !m.content.includes(SUB_TEXT)),
      `a transcript is never a report (spec S5): ${JSON.stringify(env.pi.userSent.map((m) => m.content))}`,
    );
    assert.match(
      env.pi.userSent.at(-1)!.content,
      /ran turn 1 and no report document reached you/,
      'a turn that ran with no report is its own diagnosis, never "it said nothing"',
    );
  }, { policy: { subagentTimeoutMs: 300 } });
});

/* ── P2: the first task from the core (spec S14, S22) ───────────────── */

test('P2: the first task rides the core, gated on readiness and on the send result', async (t) => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();

    await t.test('a worker receives its task through the core, and its turn goes up', async () => {
      const spawned = await runSubagent(env.pi, { description: 'core-first task', prompt: PROMPT }, env.cwd);
      const paneId = spawned.details?.paneId as string;
      await waitFor(() => env.turns[paneId] === 1);
      assert.equal(env.frames.length, 1, 'the task is delivered exactly once');
      assert.equal(env.frames[0]!.channel, 'core', "the first task is the core's own send");
      assert.equal(env.frames[0]!.text, PROMPT, 'the whole brief reaches the worker');
      assert.equal(env.turns[paneId], 1, 'the send started a turn');
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(env.frames.length, 1, 'a started turn is never re-sent');
    });

    await t.test('a send whose result is `started: null` is submitted, never pasted twice', async () => {
      // The measured loss (spec S22): the text goes in and the core's Enter never submits it. The
      // composer holds the brief, so the retry submits it — a second paste would put the master's
      // instructions in the turn twice.
      env.sendResults = [{ started: null, status: 'idle', turn: 0 }];
      const pastesBefore = env.pastes.length;
      const spawned = await runSubagent(env.pi, { description: 'lost first send', prompt: PROMPT }, env.cwd);
      const paneId = spawned.details?.paneId as string;
      const before = env.turns[paneId] ?? 0;
      await waitFor(() => env.turns[paneId] === before + 1);
      const pastes = env.pastes.slice(pastesBefore);
      assert.equal(pastes.length, 1, 'the brief is pasted exactly once, in the form that counts');
      const sent = env.frames.filter((f) => f.channel === 'core').slice(-1)[0]!;
      assert.equal(sent.text, PROMPT, 'the turn holds the brief once, not twice');
      assert.notEqual(sent.text, `${PROMPT}${PROMPT}`, 'no duplicate brief from a second paste');
      assert.equal(env.turns[paneId], before + 1, 'the retried submit started the turn');
      assert.equal(env.composer[paneId], undefined, 'the composer is empty once the turn took it');
    });
  });
});

test('P2: readiness does not depend on the program reporting, and the paste is gated', async (t) => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();

    await t.test('a program that reports nothing still gets its brief (PI_PROGRAM_STATUS=0)', async () => {
      // No status word at all: the core cannot gate us, so readiness must not wait out the budget.
      env.notReady.add('p2');
      const spawned = await runSubagent(env.pi, { description: 'silent program', prompt: PROMPT }, env.cwd);
      const paneId = spawned.details?.paneId as string;
      const taskId = spawned.details?.taskId as string;
      await waitFor(() => env.turns[paneId] === 1);
      assert.deepEqual(env.frames.filter((f) => f.channel === 'core').map((f) => f.text), [PROMPT]);
      assert.equal(env.turns[paneId], 1, 'the turn happened without any status word');
      assert.deepEqual(env.retired, [], 'the worker is not killed for not reporting');
      assert.ok(readTaskRecord(env.cwd, taskId) !== null, 'the task is recorded');
      env.notReady.delete('p2');
    });

    await t.test('a status change between the readiness read and the paste types nothing, and pastes once', async () => {
      // The core refuses the paste because the agent is no longer idle: nothing went in, so a fresh
      // send is safe and the brief cannot be duplicated.
      const pastesBefore = env.pastes.length;
      env.refuseSend = 1;
      const spawned = await runSubagent(env.pi, { description: 'status race', prompt: PROMPT }, env.cwd);
      const paneId = spawned.details?.paneId as string;
      // A terminal is made fresh, so its turn count starts from zero: the harness reuses the pane id,
      // and the count of the worker that held it before says nothing about this one.
      const turnsBefore = env.turns[paneId] ?? 0;
      await waitFor(() => env.turns[paneId] === turnsBefore + 1);
      assert.equal(env.statusMismatches, 1, 'the core refused the first paste');
      assert.deepEqual(env.pastes.slice(pastesBefore).map((p) => p.text), [PROMPT], 'one paste, not two');
      assert.deepEqual(env.frames.filter((f) => f.channel === 'core').slice(-1).map((f) => f.text), [PROMPT]);
      assert.equal(env.turns[paneId], turnsBefore + 1, 'the gated retry started the turn');
    });

    await t.test('a blocked worker is kept with its task, and the master is told how to unblock it', async () => {
      env.statuses.p2 = 'blocked';
      const text = (await runSubagent(env.pi, { description: 'trust dialog probe', prompt: PROMPT }, env.cwd)).content[0]!.text;
      assert.match(text, /^started subagent/);
      const taskId = /\(task ([0-9a-f-]+),/.exec(text)![1];
      await waitFor(() => env.pi.userSent.length > 0);
      assert.deepEqual(env.retired, [], 'the pane a person must answer is not killed');
      const notice = env.pi.userSent.at(-1)?.content ?? '';
      assert.match(notice, /is up but did not take its first message/);
      assert.match(notice, /blocked on a dialog/);
      assert.match(notice, /answer that dialog in the pane, then retry this task/);
      assert.ok(readTaskRecord(env.cwd, taskId) !== null, 'the task survives so it can be retried');
      delete env.statuses.p2;
    });
  }, { policy: { readinessTimeoutMs: 800 } });
});

test('P2: a kept boot failure ends on its own, and a pane the core says is gone is not kept', async (t) => {
  await withWorkerEnv(async (env) => {
    // A short silence budget: this is the watchdog that consumes a kept row without a report.
    await t.test('a kept failure is reclaimed by its silence budget, not left for the session', async () => {
      env.rejectSend = true;
      const text = (await runSubagent(env.pi, { description: 'kept probe', prompt: PROMPT }, env.cwd)).content[0]!.text;
      const taskId = /\(task ([0-9a-f-]+),/.exec(text)![1];
      await waitFor(() => env.pi.userSent.length > 0);
      assert.ok(readTaskRecord(env.cwd, taskId) !== null, 'the kept row is there (and so is its pane)');
      // The poller armed by the kept boot is the only thing that can set `consumedAt` here: no
      // settlement is coming.
      await waitFor(() => (readTaskRecord(env.cwd, taskId)?.gen.consumedAt ?? null) !== null, 8_000);
      const row = readTaskRecord(env.cwd, taskId);
      assert.ok((row?.gen.consumedAt ?? null) !== null, 'the silence budget consumed the kept row');
      assert.match(
        env.pi.userSent.map((m) => m.content).join('\n'),
        /has shown no progress/,
        'and the master was told the worker went silent',
      );
      assert.deepEqual(env.retired, [], 'the pane itself was not killed by the watchdog');
      env.rejectSend = false;
    });

    await t.test('a core error that says the pane is gone retires it, and the notice stops claiming it', async () => {
      env.sendError = 'not_found';
      const text = (await runSubagent(env.pi, { description: 'gone probe', prompt: PROMPT }, env.cwd)).content[0]!.text;
      const taskId = /\(task ([0-9a-f-]+),/.exec(text)![1];
      await waitFor(() => env.retired.length === 1 && env.pi.userSent.length > 0);
      assert.deepEqual(env.retired, ['p2'], 'a pane the core cannot find is retired');
      const notice = env.pi.userSent.at(-1)?.content ?? '';
      assert.match(notice, /failed to start/);
      assert.match(notice, /not_found/);
      assert.doesNotMatch(notice, /still there/, 'the advice must not name a terminal that is gone');
      assert.equal(readTaskRecord(env.cwd, taskId), null, 'and the row goes with it');
      env.sendError = null;
    });
  }, { policy: { readinessTimeoutMs: 2_000, subagentTimeoutMs: 250 } });
});

test('P2: a revive that cannot come up retires the pane no row will ever point at', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const spawned = await runSubagent(env.pi, { description: 'revive probe', prompt: PROMPT }, env.cwd);
    const paneId = spawned.details?.paneId as string;
    const taskId = spawned.details?.taskId as string;
    await waitFor(() => env.frames.length === 1);
    // Settled and collected: the row is now revivable, and the swap that would adopt the new pane
    // runs only after readiness.
    await env.settle(paneId, taskId, 'REPORT: done');
    env.statuses[paneId] = 'blocked';
    const error = await runSubagentRejects(env.pi, { action: 'resume', taskId }, env.cwd);
    assert.match(error, /blocked on a dialog/);
    assert.match(error, /pane it created was retired/, 'the text must not promise a pane it does not keep');
    assert.doesNotMatch(error, /answer that dialog in the pane, then retry/);
    assert.ok(error.includes(taskId), 'and it names the task that still points where it did');
    assert.deepEqual(env.retired, [paneId], 'the fresh pane is retired, not orphaned');
    // The row keeps the generation it had: no pane id it never adopted.
    assert.equal(readTaskRecord(env.cwd, taskId)?.gen.paneId, paneId);
    delete env.statuses[paneId];
  });
});

/* ── E2/E9/E12: a child that finished is a settle, never a failed start ───────── */

test('E2: a child that answers and exits before it is seen ready settles with its report', async () => {
  // The measured defect (plan L11): the core's own Enter lands after the send result, the child answers
  // and exits inside the delivery retry's wait, and the retry's readiness probe finds a finished pane.
  // The boot then declared "exited before its agent reported ready (waited 0s)" over a worker whose
  // report document already existed, and told the master to spawn that work again.
  await withWorkerEnv(async (env) => {
    env.answerAndExit = true;
    const spawned = await runSubagent(env.pi, { description: 'fast explorer', prompt: PROMPT }, env.cwd);
    assert.match(spawned.content[0]!.text, /^started subagent/, 'the start is acknowledged before the child answers');
    const paneId = spawned.details?.paneId as string;
    const taskId = spawned.details?.taskId as string;
    await waitFor(() => env.pi.userSent.length > 0, 10_000);
    const notices = env.pi.userSent.map((m) => m.content);
    assert.ok(
      !notices.some((n) => /failed to start|did not take its first message|spawn it again/.test(n)),
      `a child that did its work is never a failed start: ${JSON.stringify(notices)}`,
    );
    const settlement = notices.find((n) => n.includes(`${SUB_TEXT} from ${paneId}`));
    assert.ok(settlement, `the settlement carries the report the child wrote: ${JSON.stringify(notices)}`);
    assert.match(settlement!, /finished and will do no further work/, 'it reads as a settle, not a failure');
    await waitFor(() => (readTaskRecord(env.cwd, taskId)?.gen.consumedAt ?? null) !== null, 8_000);
    assert.ok((readTaskRecord(env.cwd, taskId)?.gen.consumedAt ?? null) !== null, 'the settlement consumed the row');
    assert.equal(env.pastes.length, 1, 'the brief went in once: a settled child is never pasted again');
  }, { policy: { readinessTimeoutMs: 5_000 } });
});

test('E2/E12: a settled child whose watch cannot arm is still never told to spawn again', async () => {
  // The corner that keeps E12 true everywhere: the child settled, no watch can read its document, so
  // the report will not arrive on its own. Saying "failed to start" here would send the master to redo
  // work that exists — the notice names the settle and the way to read it instead.
  await withWorkerEnv(async (env) => {
    env.answerAndExit = true;
    const spawned = await runSubagent(env.pi, { description: 'watched by nobody', prompt: PROMPT }, env.cwd);
    const taskId = spawned.details?.taskId as string;
    await waitFor(() => env.pi.userSent.length > 0, 10_000);
    const notice = env.pi.userSent.map((m) => m.content).join('\n');
    assert.doesNotMatch(notice, /failed to start|did not take its first message|spawn it again if/, 'no retry is invited');
    assert.match(notice, /settled before its start could be confirmed/, 'the settle is what happened');
    assert.match(notice, /Do not spawn it again/, 'and the master is told not to redo it');
    assert.match(notice, /action "output"/, 'its report stays reachable without the pane (E4)');
    assert.ok(readTaskRecord(env.cwd, taskId) !== null, 'the row is kept: its report is the result');
  }, { brokenSessionRoot: true, policy: { readinessTimeoutMs: 5_000 } });
});

test('E9: ten spawns in one batch produce ten settlements and no false boot failure', async () => {
  await withWorkerEnv(async (env) => {
    env.answerAndExit = true;
    const batch = await Promise.all(Array.from({ length: 10 }, (_, i) => runSubagent(
      env.pi,
      { description: `burst probe ${i}`, prompt: `${PROMPT} (#${i})` },
      env.cwd,
    )));
    const paneIds = batch.map((row) => row.details?.paneId as string);
    const taskIds = batch.map((row) => row.details?.taskId as string);
    assert.equal(new Set(paneIds).size, 10, 'ten distinct panes');
    assert.equal(new Set(taskIds).size, 10, 'ten distinct tasks');
    await waitFor(() => env.pi.userSent.length >= 10, 20_000);
    const notices = env.pi.userSent.map((m) => m.content);
    assert.ok(
      !notices.some((n) => /failed to start|did not take its first message|spawn it again/.test(n)),
      `no false boot failure in a ten-spawn burst: ${JSON.stringify(notices)}`,
    );
    for (const paneId of paneIds) {
      assert.ok(notices.some((n) => n.includes(`${SUB_TEXT} from ${paneId}`)), `${paneId}'s own report arrived`);
    }
    for (const taskId of taskIds) {
      assert.ok((readTaskRecord(env.cwd, taskId)?.gen.consumedAt ?? null) !== null, `task ${taskId} settled`);
    }
  }, { paneSeq: true, policy: { readinessTimeoutMs: 5_000 } });
});

test('E2/E12: a child that finished with no report is still a real boot failure, with its cause and the way out', async () => {
  // The other side of the decision: nothing was ever pasted and no report document exists, so there is
  // no result to preserve. A start that never happened must still be reported as one — with its cause
  // and with the one action that follows from it.
  await withWorkerEnv(async (env) => {
    env.paneFinished = true; // a child that died before it was ever ready
    const spawned = await runSubagent(env.pi, { description: 'stillborn probe', prompt: PROMPT }, env.cwd);
    const paneId = spawned.details?.paneId as string;
    const taskId = spawned.details?.taskId as string;
    await waitFor(() => env.pi.userSent.length > 0, 8_000);
    assert.equal(env.pastes.length, 0, 'nothing was pasted into a child that never came up');
    const notice = env.pi.userSent.map((m) => m.content).join('\n');
    assert.match(notice, /failed to start/, 'a start that never happened is still a failure');
    assert.match(notice, /exited before its agent reported ready/, 'with its cause');
    assert.match(notice, /spawn it again if the task still matters/, 'and what the master can do about it');
    assert.deepEqual(env.retired, [paneId], 'the pane is retired');
    assert.equal(readTaskRecord(env.cwd, taskId), null, 'and no row pretends the work is running');
  }, { policy: { readinessTimeoutMs: 2_000 } });
});

/* ── L14: a child that is already running is not a failed start ─────────────── */

test('L14: a child that goes straight to working is ready, and its brief is queued rather than lost', async (t) => {
  // The live defect (plan L14): a worker spawn was reported as "did not take its first message" while
  // its buffer showed it reading files. It never passed through `idle`, so the readiness gate — which
  // accepted only an idle word — timed out over a child that was demonstrably running.
  await withWorkerEnv(async (env) => {
    env.parkPollers();

    await t.test('a boot whose status never leaves working, with a turn behind it, delivers its first message', async () => {
      env.statuses.p2 = 'working'; // never idle
      env.ownTurns = 1;            // the child is inside a turn it started itself
      const spawned = await runSubagent(env.pi, { description: 'busy child', prompt: PROMPT }, env.cwd);
      assert.match(spawned.content[0]!.text, /^started subagent/, 'the start is acknowledged');
      const paneId = spawned.details?.paneId as string;
      const taskId = spawned.details?.taskId as string;
      await waitFor(() => env.pastes.length === 1);
      assert.deepEqual(env.pastes.map((p) => p.text), [PROMPT], 'the whole brief is typed, once');
      // The risk accepting `working` creates: the child is still inside its own startup turn when the
      // brief arrives. A lost brief would be worse than the timeout this replaces, so the test proves
      // it is queued: pi holds what is typed during a turn and hands it to the next one.
      assert.equal(env.turns[paneId], 1, 'the brief did not interrupt the turn the child was in');
      assert.equal(env.frames.length, 0, 'nothing was taken yet: the child was busy');
      assert.equal(env.queued[paneId], PROMPT, 'the brief waits in the child, queued and not dropped');
      assert.equal(env.pastes.length, 1, 'a send into a busy child is delivery, so it is never pasted again');
      assert.ok(readTaskRecord(env.cwd, taskId) !== null, 'the task is recorded as running');
      // The child finishes its own turn, and the queued brief becomes its next one.
      env.endOwnTurn(paneId);
      await waitFor(() => env.frames.length === 1);
      assert.deepEqual(env.frames.map((f) => f.channel), ['core']);
      assert.deepEqual(env.frames.map((f) => f.text), [PROMPT], 'delivered exactly once, and whole');
      assert.equal(env.turns[paneId], 2, 'the queued message started the child\'s next turn');
      assert.equal(env.queued[paneId], undefined, 'the queue is empty: nothing was left behind');
      assert.deepEqual(env.retired, [], 'a running child is never retired');
      delete env.statuses.p2;
      env.ownTurns = 0;
    });

    await t.test('a child blocked after a turn is reported as running, never as one that missed its first message', async () => {
      const noticesBefore = env.pi.userSent.length;
      const pastesBefore = env.pastes.length;
      env.statuses.p2 = 'blocked'; // a dialog needs a person
      env.ownTurns = 1;            // and it has already run a turn of its own
      const text = (await runSubagent(env.pi, { description: 'busy but blocked', prompt: PROMPT }, env.cwd)).content[0]!.text;
      assert.match(text, /^started subagent/);
      const taskId = /\(task ([0-9a-f-]+),/.exec(text)![1];
      await waitFor(() => env.pi.userSent.length > noticesBefore);
      const notice = env.pi.userSent.slice(noticesBefore).map((m) => m.content).join('\n');
      assert.deepEqual(env.pastes.slice(pastesBefore), [], 'nothing is typed into a pane that needs an answer');
      assert.match(notice, /blocked on a dialog/, 'the verdict for a dialog is unchanged');
      // The lie the live run produced: the notice said the child never took its first message while the
      // core itself reported a turn behind it.
      assert.doesNotMatch(notice, /did not take its first message/);
      assert.match(notice, /is running \(turn 1\)/, 'the turn the core counted is named, not denied');
      assert.match(notice, /read it with action "output"/, 'and the action that follows from it is named');
      assert.match(notice, /then retry task /);
      assert.deepEqual(env.retired, [], 'a pane a person must answer is not retired');
      assert.ok(readTaskRecord(env.cwd, taskId) !== null, 'the task survives so it can be retried');
      delete env.statuses.p2;
      env.ownTurns = 0;
    });

    await t.test('with no word and no turn the boot is still a failure, and says which proof is missing', async () => {
      const noticesBefore = env.pi.userSent.length;
      const framesBefore = env.frames.length;
      env.notReady.add('p2');     // the program reports nothing at all
      env.agentNeverTakes = true; // and its agent takes nothing, so no turn can ever start
      const spawned = await runSubagent(env.pi, { description: 'silent and inert', prompt: PROMPT }, env.cwd);
      const paneId = spawned.details?.paneId as string;
      await waitFor(() => env.pi.userSent.length > noticesBefore, 10_000);
      const notice = env.pi.userSent.slice(noticesBefore).map((m) => m.content).join('\n');
      assert.equal(env.turns[paneId], 0, 'no turn ever started on that pane');
      assert.equal(env.frames.length, framesBefore, 'and nothing was ever taken');
      assert.match(notice, /took no turn from its first message/, 'the delivery, not readiness, is what failed');
      assert.match(notice, /is up but did not take its first message/, 'with no turn there is nothing to claim');
      assert.doesNotMatch(notice, /is running/, 'an inert child is never described as running');
      assert.match(notice, /read it with action "output"/);
      env.agentNeverTakes = false;
      env.notReady.delete('p2');
    });
  }, { policy: { readinessTimeoutMs: 800 } });
});

/* ── placement from the child's cwd (S1/S2/S4/S5) ───────────────── */

/** The app's answer for a workspace: one space, its tab, and the terminal the core runs there. */
const repoSpace = (): AppSpace[] => ([
  { id: 'sp-repo', tabs: [{ id: 'tb-repo', terminals: ['t-repo'] }] },
]);

test('spawn cwd: the pane names that directory\'s space and joins its tab (S1/S2)', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const subdir = join(env.cwd, 'packages', 'ext');
    mkdirSync(subdir, { recursive: true });
    // The join S2 asks for: the app says which terminals a space holds, the core says where each
    // runs.
    env.terminals.push(terminalInfo({ id: 't-repo', cwd: env.cwd }));
    const result = await runSubagent(
      env.pi,
      { description: 'repo task', prompt: PROMPT, cwd: subdir },
      env.cwd,
    );
    assert.match(result.content[0]!.text, /^started subagent/);
    // A subdirectory is inside the repo's space, and the pane joins the tab that space already has
    // instead of making one in the caller's space.
    assert.equal(env.spawnLabels[0]!['herdr.space'], 'sp-repo', 'the directory names the space');
    assert.equal(env.spawnLabels[0]!['herdr.tab'], 'tb-repo', 'the tab the space already has');
  }, { appSpaces: repoSpace });
});

test('spawn cwd: a repo kept in two spaces lands in the caller\'s workspace (S2)', async () => {
  // The same directory, claimed by two spaces: one per workspace the person keeps. The lowest id
  // is the other workspace's, and before the caller was read that is where the pane went.
  const two = (): AppSpace[] => ([
    { id: 'sp-aaa', tabs: [{ id: 'tb-aaa', terminals: ['t-other'] }] },
    { id: 'sp-zzz', tabs: [{ id: 'tb-zzz', terminals: ['t-mine'] }] },
  ]);
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    env.terminals.push(terminalInfo({ id: 't-other', cwd: env.cwd }));
    env.terminals.push(terminalInfo({ id: 't-mine', cwd: env.cwd }));
    const result = await runSubagent(
      env.pi,
      { description: 'lead', prompt: PROMPT, cwd: env.cwd },
      env.cwd,
    );
    assert.match(result.content[0]!.text, /^started subagent/);
    // The caller keeps sp-zzz: its workspace decides the tie, not the id.
    assert.equal(env.spawnLabels[0]!['herdr.space'], 'sp-zzz', 'the caller\'s workspace wins');
    assert.equal(env.spawnLabels[0]!['herdr.tab'], 'tb-zzz', 'and the tab that space has');
  }, {
    appSpaces: two,
    appWorkspaces: (spaceId) => (spaceId === 'sp0' ? ['sp0', 'sp-zzz'] : null),
  });
});

test('spawn cwd: a space is found where its shell is now, not where it launched (S2)', async () => {
  // The space was made from another folder and the person walked it into the repo: the core keeps
  // `cwd` as the launch folder and the current one in `foreground.cwd`.
  const moved = (): AppSpace[] => ([
    { id: 'sp-moved', tabs: [{ id: 'tb-moved', terminals: ['t-moved'] }] },
    { id: 'sp-parent', tabs: [{ id: 'tb-parent', terminals: ['t-parent'] }] },
  ]);
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    env.terminals.push(terminalInfo({
      id: 't-moved',
      cwd: join(env.cwd, 'launched-here'),
      foreground: { pid: 1, name: 'bash', argv: ['bash'], cwd: env.cwd },
    }));
    // The containing folder is a space too: read from the launch folders, it would have claimed the
    // repo and the lead would open beside the master.
    env.terminals.push(terminalInfo({ id: 't-parent', cwd: dirname(env.cwd) }));
    const result = await runSubagent(
      env.pi,
      { description: 'lead', prompt: PROMPT, cwd: env.cwd },
      env.cwd,
    );
    assert.match(result.content[0]!.text, /^started subagent/);
    assert.equal(env.spawnLabels[0]!['herdr.space'], 'sp-moved', 'where its shell walked');
    assert.equal(env.spawnLabels[0]!['herdr.tab'], 'tb-moved');
  }, { appSpaces: moved });
});

test('spawn cwd: a one-shot opens no pane unless it is given a tab (S4)', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    mkdirSync(join(env.cwd, '.piher', 'agents'), { recursive: true });
    writeFileSync(
      join(env.cwd, '.piher', 'agents', 'sweeper.json'),
      JSON.stringify({
        name: 'sweeper', version: '1.0.0', lifecycle: 'one-shot', manifest: { tools: ['bash'] },
      }),
    );
    env.terminals.push(terminalInfo({ id: 't-repo', cwd: env.cwd }));
    // A process that exits right after its report leaves no pane: its resolved space is no reason
    // to open one, and the spawn is still a success.
    const quiet = await runSubagent(
      env.pi,
      { description: 'sweep once', prompt: PROMPT, agent: 'sweeper', cwd: env.cwd },
      env.cwd,
    );
    assert.match(quiet.content[0]!.text, /one-shot/);
    assert.equal('herdr.space' in env.spawnLabels[0]!, false, 'no space label for a one-shot');
    assert.equal('herdr.tab' in env.spawnLabels[0]!, false, 'and no tab label either');
    // Naming a tab is what asks a one-shot for a pane, and from P2 that pane lives in the space its
    // cwd names — the caller's space is only for a spawn that resolves no directory at all.
    await runSubagent(
      env.pi,
      {
        description: 'sweep in a tab', prompt: PROMPT, agent: 'sweeper', cwd: env.cwd, tab: 'review',
      },
      env.cwd,
    );
    assert.equal(env.spawnLabels[1]!['herdr.space'], 'sp-repo', 'the space its cwd names');
    assert.equal(env.spawnLabels[1]!['herdr.tab'], 'tb-repo', 'in the tab that space already has');
  }, { appSpaces: repoSpace, paneSeq: true });
});

test('spawn cwd+tab: the space decides, and the next spawn joins its tab (S1/S3)', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const subdir = join(env.cwd, 'packages', 'ext');
    mkdirSync(subdir, { recursive: true });
    env.terminals.push(terminalInfo({ id: 't-repo', cwd: env.cwd }));
    const first = await runSubagent(
      env.pi,
      { description: 'repo work', prompt: PROMPT, cwd: subdir, tab: 'work' },
      env.cwd,
    );
    assert.match(first.content[0]!.text, /^started subagent/);
    // A named tab does not pull the pane into the caller's space: the directory decides, and the
    // tab is one that space already has.
    assert.equal(
      env.spawnLabels[0]!['herdr.space'], 'sp-repo', 'the directory\'s space, not the caller\'s',
    );
    assert.equal(env.spawnLabels[0]!['herdr.tab'], 'tb-repo', 'the tab that space already has');
    // The app adopts that pane into its tab and writes the tab id back onto the terminal, which is
    // where the next spawn reads it: a live sibling outranks the app's own listing.
    env.terminals.push(terminalInfo({
      id: 't-adopted', cwd: subdir, labels: { 'herdr.space': 'sp-repo', 'herdr.tab': 'tb-two' },
    }));
    const second = await runSubagent(
      env.pi,
      { description: 'repo work again', prompt: PROMPT, cwd: subdir, tab: 'work' },
      env.cwd,
    );
    const third = await runSubagent(
      env.pi,
      { description: 'repo work once more', prompt: PROMPT, cwd: subdir, tab: 'work' },
      env.cwd,
    );
    assert.match(second.content[0]!.text, /^started subagent/);
    assert.match(third.content[0]!.text, /^started subagent/);
    assert.equal(env.spawnLabels[1]!['herdr.space'], 'sp-repo');
    assert.equal(env.spawnLabels[2]!['herdr.space'], 'sp-repo');
    assert.equal(env.spawnLabels[1]!['herdr.tab'], 'tb-two', 'the tab the space has, read back');
    assert.equal(env.spawnLabels[2]!['herdr.tab'], 'tb-two', 'repeats join, never alternate');
  }, { appSpaces: repoSpace, paneSeq: true });
});

test('spawn cwd+tab: no app means no placement, and the spawn still succeeds (S5)', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    env.terminals.push(terminalInfo({ id: 't-repo', cwd: env.cwd }));
    const result = await runSubagent(
      env.pi,
      { description: 'no window', prompt: PROMPT, cwd: env.cwd, tab: 'work' },
      env.cwd,
    );
    assert.match(result.content[0]!.text, /^started subagent/, 'the spawn succeeds with no window');
    assert.equal(
      'herdr.space' in env.spawnLabels[0]!, false, 'never the caller\'s space as a fallback',
    );
    assert.equal('herdr.tab' in env.spawnLabels[0]!, false, 'no tab either');
  }, { appSpaces: () => null });
});

test('spawn tab without cwd: a leaf opens no pane beside the caller (S32)', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    await runSubagent(env.pi, { description: 'beside me', prompt: PROMPT, tab: 'review' }, env.cwd);
    // S32 supersedes the old S8 placement: a tab with no directory would land the leaf in the
    // caller's own space, beside the person working — so it stays pane-less in the agents view.
    assert.equal('herdr.space' in env.spawnLabels[0]!, false, 'no pane in the caller\'s space');
    assert.equal('herdr.tab' in env.spawnLabels[0]!, false, 'and no tab of the caller\'s either');
  }, { appSpaces: repoSpace });
});

test('spawn cwd in caller\'s space: leaf pane-less, lead paneled (S32)', async () => {
  // The caller's labelled space is sp0; the directory resolves there too (t-repo runs in env.cwd).
  const callerSpace = (): AppSpace[] => ([
    { id: 'sp0', tabs: [{ id: 'tb0', terminals: ['t-repo'] }] },
  ]);
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    mkdirSync(join(env.cwd, '.piher', 'agents'), { recursive: true });
    writeFileSync(
      join(env.cwd, '.piher', 'agents', 'lead.json'),
      JSON.stringify({
        name: 'lead', version: '1.0.0', manifest: { tools: ['bash', 'subagent'], delegate: {} },
      }),
    );
    env.terminals.push(terminalInfo({ id: 't-repo', cwd: env.cwd }));
    // A plain worker in the same directory, even naming a tab: no pane contaminates the space.
    await runSubagent(
      env.pi,
      { description: 'leaf here', prompt: PROMPT, cwd: env.cwd, tab: 'review' },
      env.cwd,
    );
    assert.equal('herdr.space' in env.spawnLabels[0]!, false, 'the leaf opens no pane here');
    assert.equal('herdr.tab' in env.spawnLabels[0]!, false, 'and no tab either');
    // A lead in the same directory is the hierarchy being worked in, and keeps its pane.
    await runSubagent(
      env.pi,
      { description: 'lead here', prompt: PROMPT, agent: 'lead', cwd: env.cwd },
      env.cwd,
    );
    assert.equal(env.spawnLabels[1]!['herdr.space'], 'sp0', 'the lead names the space');
    assert.equal(env.spawnLabels[1]!['herdr.tab'], 'tb0', 'in the tab that space already has');
  }, { appSpaces: callerSpace });
});

test('spawn cwd: an app that does not answer costs the pane, never the spawn (S5/S6)', async () => {
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    env.terminals.push(terminalInfo({ id: 't-repo', cwd: env.cwd }));
    const result = await runSubagent(
      env.pi,
      { description: 'pane-less task', prompt: PROMPT, cwd: env.cwd },
      env.cwd,
    );
    assert.match(result.content[0]!.text, /^started subagent/, 'the spawn succeeds with no window');
    const noSpace = 'herdr.space' in env.spawnLabels[0]!;
    assert.equal(noSpace, false, 'no space: no placement, no fallback');
    assert.equal('herdr.tab' in env.spawnLabels[0]!, false, 'and no tab of the caller\'s either');
  }, { appSpaces: () => null });
});

test('resume: a relaunched task lands in the recorded space and tab (S7)', async () => {
  // The app answers with a space that no longer holds a terminal in that directory, so a relaunch
  // that re-resolved would find nothing: only the record can place this pane.
  let spaces: AppSpace[] = [{ id: 'sp-repo', tabs: [{ id: 'tb-repo', terminals: ['t-repo'] }] }];
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    const subdir = join(env.cwd, 'packages', 'ext');
    mkdirSync(subdir, { recursive: true });
    env.terminals.push(terminalInfo({ id: 't-repo', cwd: env.cwd }));
    const spawned = await runSubagent(
      env.pi,
      { description: 'placed once', prompt: PROMPT, cwd: subdir, tab: 'work' },
      env.cwd,
    );
    const taskId = spawned.details?.taskId as string;
    assert.equal(env.spawnLabels[0]!['herdr.space'], 'sp-repo');
    assert.equal(env.spawnLabels[0]!['herdr.tab'], 'tb-repo');
    // The record keeps the placement: the pane's space and tab are a fact about the task, not about
    // whatever the window says later.
    await waitFor(() => readTaskRecord(env.cwd, taskId)?.gen.sessionFile != null);
    const recorded = readTaskRecord(env.cwd, taskId)!;
    assert.equal(recorded.gen.spaceId, 'sp-repo', 'the space is written down');
    assert.equal(recorded.gen.tabId, 'tb-repo', 'so is the tab');

    // A restart, and a window whose space holds no terminal in that directory any more.
    await env.remount!('restart');
    spaces = [{ id: 'sp-repo', tabs: [] }];
    env.paneGone = true;
    const resumed = await runSubagent(env.pi, { action: 'resume', taskId }, env.cwd);
    assert.match(resumed.content[0]!.text, /resumed subagent/);
    assert.equal(env.spawnLabels[1]!['herdr.space'], 'sp-repo', 'the recorded space, not a lookup');
    assert.equal(env.spawnLabels[1]!['herdr.tab'], 'tb-repo', 'and the recorded tab');
  }, { appSpaces: () => spaces, sessionFile: (cwd) => join(cwd, 'sub-session.jsonl') });
});

test('resume: a space that is gone means no placement, and no error (S7)', async () => {
  let spaces: AppSpace[] = [{ id: 'sp-repo', tabs: [{ id: 'tb-repo', terminals: ['t-repo'] }] }];
  let appReads = 0;
  await withWorkerEnv(async (env) => {
    env.parkPollers();
    env.terminals.push(terminalInfo({ id: 't-repo', cwd: env.cwd }));
    const spawned = await runSubagent(
      env.pi,
      { description: 'placed once more', prompt: PROMPT, cwd: env.cwd, tab: 'work' },
      env.cwd,
    );
    const taskId = spawned.details?.taskId as string;
    await waitFor(() => readTaskRecord(env.cwd, taskId)?.gen.sessionFile != null);
    await env.remount!('restart');
    // The person closed that space: the record still names it, so the relaunch simply opens none.
    spaces = [];
    const readsBefore = appReads;
    env.paneGone = true;
    const resumed = await runSubagent(env.pi, { action: 'resume', taskId }, env.cwd);
    assert.match(resumed.content[0]!.text, /resumed subagent/, 'the worker returns with no window');
    assert.equal(
      'herdr.space' in env.spawnLabels[1]!, false, 'no placement: never a different space',
    );
    assert.equal('herdr.tab' in env.spawnLabels[1]!, false, 'and no tab of anybody\'s');
    assert.equal(appReads - readsBefore, 1, 'one read that the space is gone, never a retry');
  }, {
    appSpaces: () => {
      appReads += 1;
      return spaces;
    },
    sessionFile: (cwd) => join(cwd, 'sub-session.jsonl'),
  });
});
