/** Subagent domain units: pure planners and notices (launch line, validation, tab placement,
 * readiness, liveness, task-id resolution) plus plugin wiring. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DisposeLedger } from '../src/ledger.ts';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  TempHome, fakePi, fire, mountSubagent, runSubagent, runSubagentRejects, seedTaskDocuments, readTaskRecord,
  repoTasksDir, taskRow, terminalInfo,
} from './test-utils.ts';
import { forgetTaskPrompt, readTaskPrompt, saveTaskPrompt } from '../src/prompt-store.ts';
import {
  MAIN_TAB_NAME, TAB_NAME_MAX, Semaphore, agoText, buildAliveNotice, buildBlockedGateNotice,
  attachSubagentStructuredContent, buildLaunchLine, buildLaunchParts, entryScript, formatAgentCatalog, classifyWorktreeZone, formatSpawnFailure, isAlive,
  planLaunchValidation, planTabPlacement, resolveTaskIdPrefix,
  flattenToolParams, idParam, sleepWhileSubsRunningNote, tabNameForTask, type AliveProbe,
} from '../src/subagent-core.ts';
import {
  allocateTaskSlug, parseTaskDocument, slugifyTask, taskRef, type TaskEntry,
} from '../src/task-row.ts';
import { CoreError } from '../src/core-client.ts';
import { formatSettlementEvent, parseSettlementCursor } from '../src/settlement-ledger.ts';
import { writeTaskRecord } from '../src/task-store.ts';
import {
  formatBootFailureNotice, keepsPane, keepsPaneForCoreError, planReadyAttempt, readyBackoffMs, readyFailureText,
  tookTurn, unreportedGraceMs,
} from '../src/subagent-spawn.ts';

const RT = { nodePath: '/usr/local/bin/node', cliPath: '/opt/pi/dist/cli.js', extPath: '/ext/index.ts' };

/** [case, command, running workers, note expected] */
const SLEEP_NOTE_CASES: Array<[string, string, number, boolean]> = [
  ['a long sleep while a worker runs', 'sleep 120; echo waited', 1, true],
  ['the longest of several sleeps counts', 'sleep 5 && make && sleep 300', 1, true],
  ['an `s` suffix is still seconds', 'cd x && sleep 90s; tail log', 2, true],
  ['exactly the threshold', 'sleep 60', 1, true],
  ['a short poll is left alone', 'sleep 30; tail -5 build.log', 1, false],
  ['no background worker → no note', 'sleep 840', 0, false],
  ['a minute suffix is not misread as seconds', 'sleep 2m', 1, false],
  ['a word containing sleep is not a sleep', 'grep nosleep 600 x', 1, false],
];

test('sleepWhileSubsRunningNote: long sleeps while background workers run get the auto-notice reminder', () => {
  for (const [name, command, workers, expected] of SLEEP_NOTE_CASES) {
    const running = Array.from({ length: workers }, (_, i) => ({ paneId: `p${i}`, slug: `task-${i}` }));
    const note = sleepWhileSubsRunningNote(command, running);
    assert.equal(note !== null, expected, name);
    if (note) assert.ok(note.includes('task-0@p0') && /arrives automatically/.test(note), name);
  }
});

test('buildLaunchLine: win32 uses PowerShell & syntax, POSIX starts via sh', () => {
  const parts = ['/usr/local/bin/node', '/opt/pi/dist/cli.js', '-e', '/ext/index.ts'];
  const posix = `'/usr/local/bin/node' '/opt/pi/dist/cli.js' '-e' '/ext/index.ts'`;
  assert.equal(buildLaunchLine(parts, 'win32'), `& ${posix}`);
  assert.equal(buildLaunchLine(parts, 'darwin'), posix);
  assert.equal(buildLaunchLine(parts, 'linux'), buildLaunchLine(parts, 'darwin'));
  // A quoted path stays a single literal under both syntaxes.
  assert.equal(buildLaunchLine(["it's a path"], 'darwin'), `'it'\\''s a path'`);
  assert.equal(buildLaunchLine(["it's a path"], 'win32'), `& 'it''s a path'`);
});

test('flattenToolParams: nested parameters fill missing top-level ids and do not override them', () => {
  const flat = flattenToolParams({ action: 'output', parameters: { agentId: 'wA:p3Z', max_chars: 5000 } });
  assert.equal(flat?.agentId, 'wA:p3Z');
  assert.equal(flat?.max_chars, 5000);
  assert.equal(idParam(flat, 'agentId', 'taskId'), 'wA:p3Z');
  assert.equal(idParam({ action: 'output', parameters: { agentId: 'wA:p3Z' } }, 'agentId'), 'wA:p3Z');
  assert.equal(flattenToolParams({ agentId: 'top', parameters: { agentId: 'nested' } })?.agentId, 'top');
});

test('buildLaunchParts: a compiled binary is not named twice (a duplicate becomes the first prompt)', () => {
  const binary = { nodePath: '/$bunfs/root/pi', cliPath: '/$bunfs/root/pi', extPath: '/ext/index.ts' };
  const parts = buildLaunchParts(binary, {}, { PIHER_TUI: 'regular' });
  assert.equal(parts[0], '/$bunfs/root/pi');
  assert.equal(parts[1], '-e', 'the entrypoint appears once, then the flags');
  assert.equal(parts.filter((part) => part === '/$bunfs/root/pi').length, 1);
  // An interpreter still needs its script.
  const script = { nodePath: '/usr/bin/node', cliPath: '/opt/pi/cli.js', extPath: '/ext/index.ts' };
  assert.deepEqual(buildLaunchParts(script, {}, { PIHER_TUI: 'regular' }).slice(0, 2), ['/usr/bin/node', '/opt/pi/cli.js']);
  // A binary with no script at all (argv[1] missing) must not become an empty argument.
  const bare = { nodePath: '/$bunfs/root/pi', cliPath: '', extPath: '/ext/index.ts' };
  assert.equal(buildLaunchParts(bare, {}, { PIHER_TUI: 'regular' })[1], '-e');
});

test('entryScript: an embedded bun path is not a script, a real file is', () => {
  // A compiled pi reports argv[1] as /$bunfs/root/pi, which no filesystem has. Passing it made it the
  // worker's first prompt: the child greeted "/$bunfs/root/pi" and then answered its real task, so
  // the launch looked like the message was injected twice.
  // The predicate lies inside a compiled binary: bun's fs answers for its own virtual root. The rule
  // must not ask it.
  assert.equal(entryScript('/$bunfs/root/pi', () => true), '');
  assert.equal(entryScript('/bunfs/root/pi', () => true), '');
  assert.equal(entryScript('B:\\~BUN\\root\\pi', () => true), '');
  assert.equal(entryScript('/opt/pi/cli.js', () => true), '/opt/pi/cli.js');
  assert.equal(entryScript('/opt/gone/cli.js', () => false), '');
  assert.equal(entryScript(undefined, () => true), '');
  assert.equal(entryScript('', () => true), '');
  // With no script, the relaunch line carries no positional prompt at all.
  const parts = buildLaunchParts(
    { nodePath: '/bin/pi', cliPath: entryScript('/$bunfs/root/pi', () => false), extPath: '/e.ts' },
    {},
    { PIHER_TUI: 'regular' },
  );
  assert.deepEqual(parts, ['/bin/pi', '-e', '/e.ts']);
});

test('buildLaunchParts: fullscreen TUI by default (static frames); PIHER_TUI=regular opts out', () => {
  const base = ['/usr/local/bin/node', '/opt/pi/dist/cli.js', '-e', '/ext/index.ts'];
  assert.deepEqual(buildLaunchParts(RT, {}, {}), [...base, '--tui-mode', 'fullscreen']);
  assert.deepEqual(buildLaunchParts(RT, {}, { PIHER_TUI: 'regular' }), base);
  assert.deepEqual(buildLaunchParts(RT, { approve: true, agentModel: 'zai/glm-4.7', resumeFile: '/s.jsonl' }, {}), [
    '/usr/local/bin/node', '/opt/pi/dist/cli.js', '-a', '-e', '/ext/index.ts',
    '--tui-mode', 'fullscreen', '--provider', 'zai', '--model', 'glm-4.7', '--session', '/s.jsonl',
  ]);
});

test('buildLaunchParts: the agent thinking level rides the argv, right after its model', () => {
  assert.deepEqual(buildLaunchParts(RT, { agentModel: 'opencode-go/deepseek-v4.1-flash', agentThinking: 'high' }, {}), [
    '/usr/local/bin/node', '/opt/pi/dist/cli.js', '-e', '/ext/index.ts',
    '--tui-mode', 'fullscreen', '--provider', 'opencode-go', '--model', 'deepseek-v4.1-flash', '--thinking', 'high',
  ]);
  // An agent without a thinking level inherits the process default: no flag at all.
  assert.deepEqual(buildLaunchParts(RT, { agentModel: 'zai/glm-4.7' }, {}).includes('--thinking'), false);
  assert.deepEqual(buildLaunchParts(RT, { agentThinking: 'low' }, {}).includes('--thinking'), true);
});

test('buildLaunchParts: the provider is split off at the first "/" only', () => {
  const modelArgs = (agentModel: string) => {
    const parts = buildLaunchParts(RT, { agentModel }, { PIHER_TUI: 'regular' });
    return parts.slice(parts.indexOf('-e') + 2);
  };
  assert.deepEqual(modelArgs('openrouter/moonshotai/kimi-k2'), ['--provider', 'openrouter', '--model', 'moonshotai/kimi-k2']);
  assert.deepEqual(modelArgs('glm-5.3'), ['--model', 'glm-5.3'], 'a bare model id is not also passed as the provider');
  assert.deepEqual(modelArgs('/odd'), ['--model', '/odd']);
});

test('attachSubagentStructuredContent: stamps the action onto details; non-objects pass through', () => {
  const result = attachSubagentStructuredContent('spawn', {
    content: [{ type: 'text', text: 'started subagent p2' }],
    details: { paneId: 'p2', taskId: 'task-9', agent: 'worker-default' },
  }) as { structuredContent: Record<string, unknown> };
  assert.deepEqual(result.structuredContent, { action: 'spawn', paneId: 'p2', taskId: 'task-9', agent: 'worker-default' });
  assert.equal(
    (attachSubagentStructuredContent('list', { content: [], details: {} }) as { structuredContent: { action: string } }).structuredContent.action,
    'list',
    'empty details still yield the action',
  );
  assert.equal(attachSubagentStructuredContent('output', undefined), undefined);
});

test('Semaphore: queues past the cap, releases in order, reusable after drain', async () => {
  const sem = new Semaphore(2);
  const rel1 = await sem.acquire();
  const rel2 = await sem.acquire();
  assert.equal(sem.activeCount, 2);
  let queued = true;
  const p3 = sem.acquire().then((r) => { queued = false; return r; });
  assert.equal(queued, true, 'a third acquire queues while the cap is full');
  rel1();
  const rel3 = await p3;
  assert.equal(queued, false, 'release admits the queue head');
  assert.equal(sem.activeCount, 2);
  rel2();
  rel3();
  assert.equal(sem.activeCount, 0);
  (await sem.acquire())();
  assert.equal(sem.activeCount, 0);
});

test('formatSpawnFailure: a start that never happened names the pane failure', () => {
  const text = formatSpawnFailure('scan', 'pane w1:p2 exited before its pipe became ready');
  assert.match(text, /failed to spawn subagent "scan"/);
  assert.match(text, /exited before its pipe became ready/);
});

const NOW = 1_800_000_000_000;
const probe = (over: Partial<AliveProbe>): AliveProbe => ({ paneExists: true, agentStatus: null, lastActivityMs: null, ...over });

test('isAlive: gone pane is death; working/blocked is life; idle/unknown ride session freshness', () => {
  assert.equal(isAlive(probe({ paneExists: false, agentStatus: 'working', lastActivityMs: NOW - 1000 }), NOW), false);
  assert.equal(isAlive(probe({ agentStatus: 'working' }), NOW), true);
  assert.equal(isAlive(probe({ agentStatus: 'blocked', lastActivityMs: NOW - 999_999 }), NOW), true);
  assert.equal(isAlive(probe({ agentStatus: 'idle', lastActivityMs: NOW - 119_999 }), NOW), true);
  assert.equal(isAlive(probe({ agentStatus: 'idle', lastActivityMs: NOW - 120_001 }), NOW), false);
  assert.equal(isAlive(probe({}), NOW), false);
  assert.equal(isAlive(probe({ agentStatus: 'idle', lastActivityMs: NOW - 30_001 }), NOW, 30_000), false);
});

test('agoText: relative times, clock skew clamps to zero', () => {
  assert.equal(agoText(NOW - 12_000, NOW), '12s ago');
  assert.equal(agoText(NOW - 180_000, NOW), '3m ago');
  assert.equal(agoText(NOW - 7_200_000, NOW), '2h ago');
  assert.equal(agoText(NOW + 5_000, NOW), '0s ago');
});

test('buildAliveNotice: a failing call on a live worker is not its outcome', () => {
  const text = buildAliveNotice(
    { paneId: 'wA:p3', description: 'Explore HR', probe: probe({ agentStatus: 'idle', lastActivityMs: NOW - 45_000 }) },
    NOW,
  );
  assert.match(text, /is ALIVE in pane wA:p3/);
  assert.match(text, /agent_status=idle/);
  assert.match(text, /last session activity 45s ago/);
  assert.match(text, /NOT the task's outcome/);
  assert.match(text, /settlement notice/);
  assert.match(text, /Do NOT redo its work/);
  assert.ok(!buildAliveNotice({ paneId: 'wA:p4', description: 'X', probe: probe({ agentStatus: 'working' }) }, NOW)
    .includes('last session activity'), 'unknown activity omits the clause');
});

test('buildBlockedGateNotice: the master must not take over or answer for the human', () => {
  const text = buildBlockedGateNotice({ paneId: 'wB:p3', description: 'Explore HR', question: 'which data source?' });
  assert.match(text, /BLOCKED waiting for a HUMAN decision in pane wB:p3/);
  assert.match(text, /question: "which data source\?"/);
  assert.match(text, /Do NOT take over its work/);
  assert.match(text, /Tell the user to open that terminal in the Herdr app/);
  assert.match(text, /subagent\(action: "send"\)/);
  assert.match(text, /do not redo the work yourself/);
  assert.ok(!buildBlockedGateNotice({ paneId: 'wB:p4', description: 'X', question: null }).includes('question:'));
});

test('planLaunchValidation: core availability, prompt, cwd and agent/kind normalization', () => {
  const errorText = (result: { kind: string; text?: string }): string => (result.kind === 'error' ? result.text! : '');
  assert.match(errorText(planLaunchValidation({ prompt: 'x' }, false)), /herdr-core terminal/);
  assert.match(errorText(planLaunchValidation({ prompt: '   ' }, true)), /prompt/);
  // A missing `prompt` passes the schema (it is optional) and is refused here, where the mistake is
  // made: the refusal has to state the real constraint, not just that a string was empty.
  const noPrompt = errorText(planLaunchValidation({}, true));
  assert.match(noPrompt, /does not see this conversation/);
  assert.match(noPrompt, /self-contained/);

  const ok = planLaunchValidation({
    description: 'scan',
    prompt: 'do it',
    allowed_tools: ['read', 1, 'write'],
    tab: 'feat',
  }, true);
  assert.equal(ok.kind, 'ok');
  if (ok.kind !== 'ok') return;
  assert.equal(ok.spec.description, 'scan');
  assert.equal(ok.manifestAgent, 'worker-default');
  assert.deepEqual(ok.suggested, ['read', 'write']);
  assert.equal(ok.tab, 'feat');
  assert.equal(ok.agentKind, 'task');
  const agent = planLaunchValidation({ prompt: 'x', agent: 'resident' }, true);
  assert.equal(agent.kind === 'ok' && agent.agentKind, 'task', 'legacy agent labels fold to task');
});

test('planLaunchValidation: blocking defaults true; only an explicit false is background', () => {
  const blockingOf = (params: Record<string, unknown>): boolean => {
    const ok = planLaunchValidation({ prompt: 'x', ...params }, true);
    assert.equal(ok.kind, 'ok');
    return ok.kind === 'ok' && ok.spec.blocking;
  };
  assert.equal(blockingOf({}), true, 'absent is blocking: the safe default');
  assert.equal(blockingOf({ blocking: false }), false, 'an explicit false declares background');
  assert.equal(blockingOf({ blocking: true }), true);
  assert.equal(blockingOf({ blocking: 'no' }), true, 'a mistyped value never silences a wake');
});

test('readyBackoffMs: exponential with a cap (500ms → 1s → 2s → 4s → 4s)', () => {
  for (const [attempt, ms] of [[0, 500], [1, 1000], [2, 2000], [3, 4000], [4, 4000], [99, 4000], [-3, 500], [1.7, 1000]] as const) {
    assert.equal(readyBackoffMs(attempt), ms, `attempt ${attempt}`);
  }
});

test('planReadyAttempt: ready wins; a gone pane fails fast; a dialog and an error are said at once', () => {
  const plan = (over: Partial<Parameters<typeof planReadyAttempt>[0]>) =>
    planReadyAttempt({ elapsedMs: 10, attempt: 0, timeoutMs: 90_000, alive: true, status: 'unknown', ...over });
  assert.deepEqual(plan({ status: 'idle' }), { kind: 'ready' });
  assert.deepEqual(plan({ status: 'done' }), { kind: 'ready' }, 'done is not working: the composer takes input');
  assert.deepEqual(plan({ alive: false }), { kind: 'give-up', reason: 'pane-gone' });
  assert.deepEqual(plan({ alive: null }), { kind: 'retry', delayMs: 500 });
  // A dialog or a reported error is not "wait longer": the boot says so at once and keeps the pane.
  assert.deepEqual(plan({ status: 'blocked' }), { kind: 'give-up', reason: 'blocked' });
  assert.deepEqual(plan({ status: 'error' }), { kind: 'give-up', reason: 'error' });
  // A dead pane outranks the timeout: the more accurate reason wins.
  assert.deepEqual(plan({ elapsedMs: 120_000, attempt: 9, alive: false }), { kind: 'give-up', reason: 'pane-gone' });
});

test('planReadyAttempt: an agent that is working has taken something and is ready (plan L14)', () => {
  const plan = (over: Partial<Parameters<typeof planReadyAttempt>[0]>) =>
    planReadyAttempt({ elapsedMs: 10, attempt: 0, timeoutMs: 90_000, alive: true, status: 'unknown', ...over });
  // The measured defect: a child that went straight to `working` and never passed through `idle` was
  // waited for until the budget ran out and then called a failed start.
  assert.deepEqual(plan({ status: 'working' }), { kind: 'ready' });
  assert.deepEqual(plan({ status: 'working', turn: 1 }), { kind: 'ready' });
  assert.deepEqual(plan({ status: 'working', attempt: 7, elapsedMs: 1_000 }), { kind: 'ready' }, 'ready at the first look, not at the deadline');
  // The core's own turn count is a fact, not a word: it proves the agent is running even when the
  // status cannot be read.
  assert.deepEqual(plan({ status: 'unknown', turn: 1 }), { kind: 'ready' });
  assert.deepEqual(plan({ status: null, turn: 3, elapsedMs: 0 }), { kind: 'ready' });
  // A turn of zero, or no turn at all, is no evidence in either direction: the same shape stays on the
  // grace/timeout path, and a boot that never takes a turn is still a failure (pinned end to end).
  assert.deepEqual(plan({ status: 'unknown', turn: 0 }), { kind: 'retry', delayMs: 500 });
  assert.deepEqual(plan({ status: null, turn: 0 }), { kind: 'retry', delayMs: 500 });
  assert.equal(tookTurn(0), false);
  assert.equal(tookTurn(null), false);
  assert.equal(tookTurn(undefined), false);
  assert.equal(tookTurn(1), true);
  // What needs a person stays what needs a person, however many turns the child has run.
  assert.deepEqual(plan({ status: 'blocked', turn: 4 }), { kind: 'give-up', reason: 'blocked' });
  assert.deepEqual(plan({ status: 'error', turn: 4 }), { kind: 'give-up', reason: 'error' });
  assert.deepEqual(plan({ alive: false, status: 'working', turn: 4 }), { kind: 'give-up', reason: 'pane-gone' });
});

test('planReadyAttempt: a program that never reports status is handed its task after the grace', () => {
  const plan = (over: Partial<Parameters<typeof planReadyAttempt>[0]>) =>
    planReadyAttempt({ attempt: 1, timeoutMs: 90_000, alive: true, status: 'unknown', elapsedMs: 0, ...over });
  assert.equal(unreportedGraceMs(90_000), 3_000, 'a grace, not the whole budget');
  assert.equal(unreportedGraceMs(300), 150, 'never more than half the budget');
  assert.deepEqual(plan({ elapsedMs: 2_999 }), { kind: 'retry', delayMs: 1000 }, 'still booting');
  assert.deepEqual(plan({ elapsedMs: 3_000 }), { kind: 'ready' }, 'nobody can tell, so the delivery decides');
  assert.deepEqual(plan({ status: null, elapsedMs: 3_000 }), { kind: 'ready' });
  // A program that does report status is still waited for: the grace is not a release from readiness.
  assert.deepEqual(plan({ status: 'unknown', turn: 0, elapsedMs: 2_999 }), { kind: 'retry', delayMs: 1000 }, 'a turn of zero is no evidence');
});

test('readyFailureText: crash, blocked, error, working-but-slow and never-reported are distinguishable', () => {
  const crashed = readyFailureText({
    paneId: 'wX:p9',
    reason: 'pane-gone',
    elapsedMs: 4_200,
    timeoutMs: 90_000,
    tail: "TypeError: Cannot read properties of undefined (reading 'total')",
  });
  assert.match(crashed, /wX:p9 exited before its agent reported ready/);
  assert.match(crashed, /last output of wX:p9/);

  const slow = readyFailureText({
    paneId: 'wX:p9', reason: 'timeout', elapsedMs: 90_000, timeoutMs: 90_000, lastStatus: 'unknown', turn: 2,
  });
  assert.match(slow, /was not ready within 90s/);
  assert.match(slow, /alive and already running a turn of its own \(turn 2\)/);
  assert.match(slow, /pane is kept/, 'the advice must survive the boot keeping the pane');
  assert.doesNotMatch(slow, /never reported/, 'a pane that ran a turn is not described as one that reported nothing');

  const blocked = readyFailureText({
    paneId: 'wX:p9', reason: 'blocked', elapsedMs: 10, timeoutMs: 90_000, lastStatus: 'blocked',
  });
  assert.match(blocked, /blocked on a dialog/);
  assert.match(blocked, /answer that dialog in the pane, then retry this task/);
  assert.match(blocked, /pane is kept/);

  const errored = readyFailureText({
    paneId: 'wX:p9', reason: 'error', elapsedMs: 10, timeoutMs: 90_000, lastStatus: 'error',
  });
  assert.match(errored, /reported an error before it was ready/);
  assert.match(errored, /pane is kept/);

  const stuck = readyFailureText({ paneId: 'wX:p9', reason: 'timeout', elapsedMs: 90_000, timeoutMs: 90_000, lastStatus: 'unknown' });
  assert.match(stuck, /never reported `idle`/);
  assert.match(stuck, /PI_PROGRAM_STATUS=0/, 'a program that reports nothing is named as such');
  assert.ok(!stuck.includes('last output'));
  assert.ok(!stuck.includes('failed to load the piher extension'), 'the pipe is not the diagnosis any more');
});

test('keepsPane: only a gone pane is retired; every live failure keeps its terminal and row', () => {
  assert.equal(keepsPane('pane-gone'), false);
  for (const reason of ['timeout', 'blocked', 'error'] as const) assert.equal(keepsPane(reason), true, reason);
});

test('formatBootFailureNotice: a child that ran a turn is never said to have missed its first message', () => {
  const notice = (over: Partial<Parameters<typeof formatBootFailureNotice>[0]>) => formatBootFailureNotice({
    description: 'survey the fee table',
    paneId: 'wX:p9',
    taskId: 'task-1',
    reason: 'subagent pane wX:p9 is blocked on a dialog (trust, auth or a question)',
    kept: true,
    turn: null,
    armed: true,
    ...over,
  });
  // The measured lie (plan L14): the pane was reading files while the notice said its turn never began.
  const running = notice({ turn: 2 });
  assert.doesNotMatch(running, /did not take its first message/);
  assert.match(running, /is running \(turn 2\)/);
  assert.match(running, /read it with action "output" \(agentId wX:p9\)/, 'the way to watch it is named');
  assert.match(running, /then retry task task-1 or retire it/);
  assert.match(running, /silence budget/, 'and the watchdog the kept row has');
  // No turn is no evidence: the old text is still right there, and so is the unarmed-watch variant.
  for (const turn of [null, 0] as const) {
    const idle = notice({ turn });
    assert.match(idle, /is up but did not take its first message/);
    assert.doesNotMatch(idle, /is running/);
    assert.match(notice({ turn, armed: false }), /No settlement watch could be armed for it/);
  }
  // A pane nobody keeps is not described as a place to read, whatever it did before it went.
  const gone = notice({ kept: false, turn: 5 });
  assert.match(gone, /failed to start/);
  assert.match(gone, /Nothing is running there/);
  assert.doesNotMatch(gone, /read it with action "output"/);
});

test('readyFailureText: a caller that cannot keep the pane says so instead of promising actions on it', () => {
  const retired = readyFailureText({ paneId: 'pX', reason: 'blocked', elapsedMs: 5, timeoutMs: 1000, kept: false });
  assert.match(retired, /pane it created was retired/);
  assert.match(retired, /not left behind/);
  assert.doesNotMatch(retired, /answer that dialog in the pane, then retry this task/);
  assert.doesNotMatch(retired, /read it with action "output"/);
});

test('keepsPaneForCoreError: a pane the core cannot find is not kept; a refusal is', () => {
  assert.equal(keepsPaneForCoreError(new CoreError('terminal.send', 'not_found', 'no t2', null)), false);
  assert.equal(keepsPaneForCoreError(new CoreError('terminal.send', 'finished', 'over', null)), false);
  assert.equal(keepsPaneForCoreError(new CoreError('terminal.send', 'blocked', 'dialog', null)), true);
  assert.equal(keepsPaneForCoreError(new CoreError('terminal.send', 'unavailable', 'blip', null)), true);
  assert.equal(keepsPaneForCoreError(new Error('socket timeout')), true, 'an unknown failure is not a death');
});

test('resolveTaskIdPrefix: exact beats length, prefixes need four chars and report ambiguity', () => {
  const candidates = [
    'c1b5274d-1111-2222-3333-444455556666',
    'c1b5899a-aaaa-bbbb-cccc-ddddeeeeffff',
    'a2f48901-0000-1111-2222-333344445555',
    'p2',
  ];
  const resolved = resolveTaskIdPrefix('c1b5274d', candidates);
  assert.equal(resolved.kind === 'resolved' && resolved.taskId, candidates[0]);
  const four = resolveTaskIdPrefix('A2F4', candidates);
  assert.equal(four.kind === 'resolved' && four.taskId, candidates[2], 'prefix match is case-insensitive');
  const ambiguous = resolveTaskIdPrefix('c1b5', candidates);
  assert.ok(ambiguous.kind === 'ambiguous');
  if (ambiguous.kind === 'ambiguous') assert.deepEqual(ambiguous.candidates, [candidates[0], candidates[1]]);
  assert.equal(resolveTaskIdPrefix('c1b', candidates).kind, 'too_short');
  assert.equal(resolveTaskIdPrefix('ffff', candidates).kind, 'not_found');
  assert.equal(resolveTaskIdPrefix('  ', candidates).kind, 'not_found');
  const exact = resolveTaskIdPrefix('p2', candidates);
  assert.equal(exact.kind === 'resolved' && exact.taskId, 'p2');
});

test('tabNameForTask: collapse, truncate, fall back', () => {
  assert.equal(tabNameForTask('  Field   notes  '), 'Field notes');
  assert.equal(tabNameForTask('a'.repeat(30)), 'a'.repeat(TAB_NAME_MAX));
  assert.equal(tabNameForTask('   '), 'task');
});

test('planTabPlacement: a named tab or a worktree gets its own stable app tab; the main checkout joins the master', () => {
  const cases: Array<[string, Parameters<typeof planTabPlacement>[0], unknown]> = [
    ['an explicit tab is its own tab', { desiredTab: 'research', description: 'x' }, { tabName: 'research', tabId: 'tbpiher-research' }],
    ['the same tab name always maps to the same app tab', { desiredTab: 'Spike Two', description: 'x' }, { tabName: 'Spike Two', tabId: 'tbpiher-spike-two' }],
    ['a whitespace-only tab name counts as absent', { desiredTab: '   ', description: 'spike', zone: { zone: 'main', tabName: null } }, { tabName: MAIN_TAB_NAME, tabId: null }],
    ['the main checkout joins the master tab', { description: 'notes', zone: { zone: 'main', tabName: null } }, { tabName: MAIN_TAB_NAME, tabId: null }],
    ['a worktree gets a tab named after its directory', { description: 'bug#2', zone: { zone: 'worktree', tabName: 'hotfix-2' } }, { tabName: 'hotfix-2', tabId: 'tbpiher-hotfix-2' }],
    ['no zone derives the name from the description', { description: 'field notes' }, { tabName: 'field notes', tabId: 'tbpiher-field-notes' }],
    ['a tab literally named main joins the master tab', { desiredTab: 'main', description: 'x' }, { tabName: MAIN_TAB_NAME, tabId: null }],
    // A non-ASCII tab name sanitizes to nothing, so the id falls back to a stable hash.
    ['a non-ASCII tab name keeps a hashed id', { desiredTab: '\u8c03\u7814', description: 'x' }, { tabName: '\u8c03\u7814', tabId: 'tbpiher-' + fnvSlug('\u8c03\u7814') }],
  ];
  for (const [name, input, expected] of cases) assert.deepEqual(planTabPlacement(input), expected, name);
  assert.equal(planTabPlacement({ desiredTab: 'research', description: 'x' }).tabId, planTabPlacement({ desiredTab: 'research', description: 'y' }).tabId, 'repeat spawns join one tab');
});

/** Mirrors the id derivation in subagent-core for non-ASCII names (FNV-1a over code points). */
function fnvSlug(name: string): string {
  let hash = 0x811c9dc5;
  for (const ch of name) {
    hash ^= ch.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

test('classifyWorktreeZone: main checkout, sibling worktree, unrelated dir, prefix trap', () => {
  const worktrees = ['F:/repo', 'F:/wt/hotfix-2', 'F:/wt/hotfix-3'];
  const cases: Array<[string, string, unknown]> = [
    ['the main checkout and its children', 'F:\\repo\\packages', { zone: 'main', tabName: null }],
    ['a sibling worktree, named after its directory', 'F:\\wt\\hotfix-2\\src', { zone: 'worktree', tabName: 'hotfix-2' }],
    ['case-insensitive matching', 'f:/WT/HOTFIX-3', { zone: 'worktree', tabName: 'hotfix-3' }],
    ['an unrelated directory is main', 'C:\\temp', { zone: 'main', tabName: null }],
    ['a name prefix is not a parent (/repo-x vs /repo)', 'F:/repo-x', { zone: 'main', tabName: null }],
  ];
  for (const [name, cwd, expected] of cases) {
    assert.deepEqual(classifyWorktreeZone({ cwd, masterCwd: 'F:/repo', worktrees }), expected, name);
  }
});

/* ── plugin wiring ──────────────────────────────────────────────── */

test('subagent plugin: one tool, lifecycle hooks, port binding and unbinding', async () => {
  const { root, pi, port } = await mountSubagent();
  assert.ok(pi.tools.has('subagent'));
  assert.ok(!pi.tools.has('list_agents'), 'no legacy tool aliases');
  assert.ok((pi.listeners.get('session_start') ?? []).length >= 1);
  assert.ok(port.current, 'port bound at mount');
  assert.equal(typeof port.current.listRunningSubs, 'function', 'the port shows the running workers');
  const shape = port.current as unknown as Record<string, unknown>;
  assert.ok(!('listRows' in shape), 'the tree projection left the port');
  // P5: the pipe is gone, and with it every port member that only served it.
  for (const gone of ['applyReplySession', 'consumeReply', 'settlementCard']) {
    assert.ok(!(gone in shape), `port member ${gone} went with the pipe`);
  }

  // A cwd with no repository and no tasks: `list` answers from memory alone there.
  assert.match((await runSubagent(pi, { action: 'list' }, mkdtempSync(join(tmpdir(), 'piher-no-ledger-')))).content[0]!.text, /No subagents started/);
  await assert.rejects(runSubagent(pi, { action: 'explode' }), /unknown action "explode"/);

  // The notice buffer lives in index.ts and the ledger lives here, so a delivery's single cursor
  // step crosses this seam: without it a collapsed batch would be recorded notice by notice.
  assert.equal(typeof port.current.openDeliveryBatch, 'function', 'the batch seam is bound');
  const batch = port.current.openDeliveryBatch!();
  assert.ok(batch, "a batch opens against this session's ledger");
  batch!.end();
  await root.fiber.dispose();
  assert.equal(port.current, null, 'port unbound on dispose');
});

test('subagent plugin: ledger tombstone makes the tool inert', async () => {
  const ledger = new DisposeLedger();
  const { root, pi, port } = await mountSubagent({ ledger });
  assert.equal(ledger.disposeKey(new URL('../src/plugins/subagent.ts', import.meta.url).href), 1);
  assert.match((await runSubagent(pi, { action: 'list' })).content[0]!.text, /disposed/);
  const shapeOrNull = port.current as unknown as Record<string, unknown> | null;
  assert.equal(typeof shapeOrNull?.['listRows'], 'undefined');
  await root.fiber.dispose();
});

test('subagent plugin: a reload restores the session view from the records and drops retired rows', async () => {
  // A main checkout is a directory holding `.git`; the task directory lives inside it.
  const repo = mkdtempSync(join(tmpdir(), 'piher-list-restore-'));
  mkdirSync(join(repo, '.git'), { recursive: true });
  const home = new TempHome('piher-list-restore-');
  try {
    const sessionFile = join(home.dir('sessions'), '2026-01-01T00-00-00-000Z_aaaaaaaa-0000-4000-8000-000000000000.jsonl');
    seedTaskDocuments(sessionFile, [
      {
        taskId: 'a1b2c3d4-0000-4000-8000-000000000001', paneId: 'w1:p9', cwd: repo,
        description: 'pruned worker', retiredAt: Date.now(), tabName: '',
      },
      // Unfinished business in the same directory: a consumed row is resumable, so it must still show.
      {
        taskId: 'b2c3d4e5-0000-4000-8000-000000000002', paneId: 'w1:p8', cwd: repo,
        description: 'settled worker', consumedAt: 6, tabName: '',
      },
      {
        taskId: 'live-1', paneId: 'w1:p4', cwd: repo, description: 'live worker', tabName: '',
      },
    ]);
    const { root, pi } = await mountSubagent({
      // No core behind the mount: a live row would arm a recovery poll. The probes below still
      // answer, because `list` probes the rows it touches.
      client: {
        available: false,
        getTerminal: async (id: string) => terminalInfo({
          id, status: id === 'w1:p4' ? 'working' : 'idle',
        }),
      },
      deps: { getSessionFile: () => sessionFile, getCwd: () => repo },
    });
    try {
      await fire(pi, 'session_start', { reason: 'reload' }, {});
      const text = (await runSubagent(pi, { action: 'list' }, repo)).content[0]!.text;
      assert.doesNotMatch(text, /pruned worker/, 'a retired task was a decision: it is not listed');
      assert.match(text, /w1:p8 \[idle [^\]]+\] \(task · persistent\) settled worker/);
      assert.match(text, /w1:p4 \[running [^\]]+\] \(task · persistent\) live worker/);
    } finally {
      await root.fiber.dispose();
    }
  } finally {
    home.dispose();
    rmSync(repo, { recursive: true, force: true });
  }
});

test('subagent plugin: a host with no way to take a message records no delivery (review #11)', async () => {
  // The fallback is a mount with no notice buffer: pi's own send IS the delivery, and `onAccepted` is
  // what writes the row's `consumedAt` and the ledger cursor. Claiming it without a message method
  // would hide the settlement from every later replay, which is the one thing the ledger exists for.
  const build = () => {
    const repo = mkdtempSync(join(tmpdir(), 'piher-no-send-'));
    mkdirSync(join(repo, '.git'), { recursive: true });
    const home = new TempHome('piher-no-send-');
    const sessionFile = join(home.dir('sessions'), '2026-01-05T00-00-00-000Z_eeeeeeee-0000-4000-8000-000000000000.jsonl');
    const taskId = 'e5f6a7b8-0000-4000-8000-000000000005';
    seedTaskDocuments(sessionFile, [{ taskId, paneId: 'w1:p6', cwd: repo, description: 'replayed worker', createdAt: 1_000 }]);
    const ledgerFile = join(repoTasksDir(repo)!, 'settlement-sess-send.jsonl');
    writeFileSync(
      ledgerFile,
      `${formatSettlementEvent({ seq: 1, at: 2_000, taskId, pane: 'w1:p6', turn: 1, kind: 'settled' })}\n`,
    );
    return { repo, home, sessionFile, taskId, ledgerFile };
  };
  const cursorOf = (file: string): number => {
    try {
      return parseSettlementCursor(readFileSync(`${file}.seq`, 'utf8'));
    } catch {
      return 0;
    }
  };
  const deps = (w: ReturnType<typeof build>) => ({
    getSessionFile: () => w.sessionFile,
    getCwd: () => w.repo,
    getSessionId: () => 'sess-send',
  });
  const client = { available: false, listTerminals: async () => [] };

  // ── a host with no send method: pi was given nothing, so nothing is recorded ──
  const silent = build();
  try {
    const pi = fakePi();
    delete (pi as { sendUserMessage?: unknown }).sendUserMessage;
    const { root } = await mountSubagent({ pi, client, deps: deps(silent) });
    try {
      await fire(pi, 'session_start', { reason: 'reload' }, {});
      assert.deepEqual(pi.userSent, [], 'there is no method to send with');
      assert.equal(
        readTaskRecord(silent.repo, silent.taskId)?.gen.consumedAt ?? null,
        null,
        'so the record does not claim a delivery',
      );
      assert.equal(cursorOf(silent.ledgerFile), 0, 'and the cursor stays below the fact, for the next start');
    } finally {
      await root.fiber.dispose();
    }
  } finally {
    silent.home.dispose();
    rmSync(silent.repo, { recursive: true, force: true });
  }

  // ── the same re-delivery through a host that does take it: recorded, once ──
  const heard = build();
  try {
    const pi = fakePi();
    const { root } = await mountSubagent({ pi, client, deps: deps(heard) });
    try {
      await fire(pi, 'session_start', { reason: 'reload' }, {});
      assert.equal(pi.userSent.length, 1, 'pi took the notice');
      assert.match(pi.userSent[0]!.content, /Re-delivered settlement \(piher ledger, seq 1, task e5f6a7b8/);
      assert.equal(readTaskRecord(heard.repo, heard.taskId)?.gen.consumedAt, 2_000, 'the delivery is recorded');
      assert.equal(cursorOf(heard.ledgerFile), 1);
    } finally {
      await root.fiber.dispose();
    }
  } finally {
    heard.home.dispose();
    rmSync(heard.repo, { recursive: true, force: true });
  }
});

test('subagent plugin: eleven settlements prune nothing, the oldest still closes', async () => {
  // Records are never pruned by count or age: twelve settled tasks all survive a reload, and the
  // oldest one still closes by the ref `list` printed.
  const repo = mkdtempSync(join(tmpdir(), 'piher-no-tail-'));
  mkdirSync(join(repo, '.git'), { recursive: true });
  const home = new TempHome('piher-no-tail-');
  try {
    const stamp = '2026-01-04T00-00-00-000Z_dddddddd-0000-4000-8000-000000000000.jsonl';
    const sessionFile = join(home.dir('sessions'), stamp);
    seedTaskDocuments(sessionFile, Array.from({ length: 12 }, (_, i) => ({
      taskId: `settle-${i}`, paneId: `p${i}`, cwd: repo, description: `settled worker ${i}`,
      createdAt: i, consumedAt: 1000 + i,
    })));
    const { root, pi } = await mountSubagent({
      client: { listTerminals: async () => [] },
      deps: { getSessionFile: () => sessionFile, getCwd: () => repo },
    });
    try {
      await fire(pi, 'session_start', { reason: 'reload' }, {});
      const text = (await runSubagent(pi, { action: 'list' }, repo)).content[0]!.text;
      assert.equal(text.split('\n').length, 12, 'every settled row survives the reload');
      // No document the suite wrote carries a status field: liveness is observed, never stored.
      const dir = repoTasksDir(repo)!;
      for (const name of readdirSync(dir)) {
        const parsed: unknown = JSON.parse(readFileSync(join(dir, name), 'utf8'));
        for (const row of parseTaskDocument(parsed).rows) assert.ok(!('status' in row));
      }
      const retired = await runSubagent(pi, { action: 'retire', agentId: 'p0' }, repo);
      assert.match(retired.content[0]!.text, /retired — pane and tab gone/);
      const oldest = readTaskRecord(repo, 'settle-0');
      assert.ok(oldest, 'the oldest record exists');
      assert.ok(oldest.retiredAt !== null, 'the oldest row retires');
    } finally {
      await root.fiber.dispose();
    }
  } finally {
    home.dispose();
    rmSync(repo, { recursive: true, force: true });
  }
});

test('subagent plugin: a restored row answers the ref `list` printed, and its retire lands in the record', async () => {
  // A reload restores the session's tasks from the view and the records, so a worker the master
  // still sees in `list` is addressable by the ref it printed — and retiring it writes `retiredAt`.
  const repo = mkdtempSync(join(tmpdir(), 'piher-record-ref-'));
  mkdirSync(join(repo, '.git'), { recursive: true });
  const home = new TempHome('piher-record-ref-');
  try {
    const sessionFile = join(home.dir('sessions'), '2026-01-02T00-00-00-000Z_bbbbbbbb-0000-4000-8000-000000000000.jsonl');
    const taskId = '407ca2e0-0000-4000-8000-000000000001';
    seedTaskDocuments(sessionFile, [{
      taskId,
      kind: 'task',
      paneId: 't195',
      slug: 't2-8a-2-shared-escalatio',
      tabId: '',
      cwd: repo,
      description: 'T2 8A.2 shared escalation log',
      createdAt: 5,
      consumedAt: 6,
    }]);
    const { root, pi } = await mountSubagent({
      client: { getTerminal: async (id: string) => terminalInfo({ id, status: 'idle' }) },
      tasks: [taskRow({ taskId: 'live-1', paneId: 'w1:p4', cwd: repo, description: 'live worker' })],
      deps: { getSessionFile: () => sessionFile, getCwd: () => repo },
    });
    try {
      await fire(pi, 'session_start', { reason: 'reload' }, {});
      const listed = (await runSubagent(pi, { action: 'list' }, repo)).content[0]!.text;
      assert.match(listed, /t2-8a-2-shared-escalatio@t195 \[idle [^\]]+\] \(task · persistent\)/);
      // The combined ref spawn prints is what a master copies back, and it used to answer "unknown".
      const retired = await runSubagent(pi, { action: 'retire', agentId: 't2-8a-2-shared-escalatio@t195' }, repo);
      assert.match(retired.content[0]!.text, /Subagent t2-8a-2-shared-escalatio@t195 retired/);
      const record = readTaskRecord(repo, taskId);
      assert.ok(record && record.retiredAt !== null, 'the decision lands in the record');
      // The bare pane id is the other form the master reached for.
      const again = await runSubagent(pi, { action: 'retire', agentId: 't195' }, repo);
      assert.match(again.content[0]!.text, /retire is final/, 'it answers by pane id too');
    } finally {
      await root.fiber.dispose();
    }
  } finally {
    home.dispose();
    rmSync(repo, { recursive: true, force: true });
  }
});

test('subagent plugin: tool_result hook only rewrites our errors, and stays silent for a dead pane', async () => {
  const { root, pi } = await mountSubagent({
    tasks: [taskRow({ paneId: 'w1:p2', cwd: '/tmp', description: 'dead worker', createdAt: 1 })],
  });
  const hook = (pi.listeners.get('tool_result') ?? [])[0]!;
  const call = (event: Record<string, unknown>) => hook(event) as Promise<unknown>;
  assert.equal(await call({ toolName: 'subagent', toolCallId: 'tc1', isError: true, content: [{ type: 'text', text: 'Error: failed to reach subagent w1:p2: pipe not ready' }] }), undefined);
  assert.equal(await call({ toolName: 'subagent', toolCallId: 'tc2', isError: false, content: [] }), undefined);
  assert.equal(await call({ toolName: 'bash', toolCallId: 'tc3', isError: true, content: [] }), undefined);
  assert.equal(await call({ toolName: 'subagent', toolCallId: 'tc4', isError: true, content: [{ type: 'text', text: 'Error: unknown action' }] }), undefined);
  await root.fiber.dispose();
});

test('formatAgentCatalog: name, description, lifecycle and tools — what a master needs to pick', () => {
  const text = formatAgentCatalog([
    { name: 'reviewer', description: 'Static reviewer of a bounded change', tools: ['read', 'bash'], lifecycle: 'one-shot' },
    { name: 'worker', description: null, tools: [], lifecycle: 'persistent' },
    { name: 'broken', invalid: 'manifest.tools must be an array' },
  ]);
  assert.match(text, /agent manifests available here/, 'discovery is the tool\'s job, not the filesystem\'s');
  assert.match(text, /- reviewer — Static reviewer of a bounded change \(one-shot · tools: read, bash\)/);
  assert.match(text, /- worker — no description \(persistent · tools: none declared\)/);
  assert.match(text, /- broken — INVALID: manifest\.tools must be an array/, 'a broken profile is reported, not hidden');
  assert.match(formatAgentCatalog([]), /none in this workspace/, 'an empty catalog still answers the question');
});

test('subagent plugin: help returns the manual, and a missing action normalizes to spawn', async () => {
  const { root, pi } = await mountSubagent();
  const def = pi.tools.get('subagent')!;
  const help = await runSubagent(pi, { action: 'help' });
  assert.match(help.content[0]!.text, /^subagent manual/);
  for (const topic of ['cwd', 'agent + allowed_tools', 'resume', 'tasks.json']) assert.ok(help.content[0]!.text.includes(topic), topic);
  // Either shape answers "which agents do I have"; the machine's own agent files decide which.
  assert.match(help.content[0]!.text, /agent manifests( available here| — none)/, 'help lists the launchable manifests, so no hunting for agent files');
  assert.equal(String(def.description).includes('history.jsonl'), false, 'ledger detail rides help, not every request');
  assert.deepEqual(def.prepareArguments?.({ description: 'x', prompt: 'y' }), { description: 'x', prompt: 'y', action: 'spawn' });
  assert.deepEqual(def.prepareArguments?.({ action: 'list' }), { action: 'list' });
  assert.deepEqual(def.prepareArguments?.(undefined), { action: 'spawn' });
  await root.fiber.dispose();
});

test('subagent plugin: retire records the decision even when the memory row is already retired', async () => {
  // A memory row can be retired while the record trails off at `consumed`: the record should still
  // say who ended it, or the row looks like work that stopped by itself.
  const repo = mkdtempSync(join(tmpdir(), 'piher-retire-idem-'));
  mkdirSync(join(repo, '.git'), { recursive: true });
  try {
    seedTaskDocuments(null, [{
      taskId: 'task-idem', description: 'already retired', paneId: 'pGone',
      createdAt: 1, consumedAt: 2, kind: 'worker', cwd: repo,
      tabId: 't1', tabName: 'w', lifecycle: 'persistent',
    }]);
    const { root, pi } = await mountSubagent({
      client: { listTerminals: async () => [] },
      tasks: [taskRow({ paneId: 'pGone', taskId: 'task-idem', cwd: repo, retiredAt: 1 })],
    });
    try {
      const res = await runSubagent(pi, { action: 'retire', agentId: 'task-idem' }, repo);
      assert.match(res.content[0]!.text, /retired by the master/);
      assert.match(res.content[0]!.text, /retire is final/);
      const record = readTaskRecord(repo, 'task-idem');
      assert.ok(record && record.retiredAt !== null, 'the record now carries the decision');
    } finally {
      await root.fiber.dispose();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('subagent plugin: a task retired in another session does not come back as settled', async () => {
  // The restore reads the view, then each referenced record: a record that says retired drops its
  // memory row. Without this the row a master retired yesterday keeps offering `action send revives`
  // in every new session of that project.
  const cwd = mkdtempSync(join(tmpdir(), 'piher-retired-record-'));
  mkdirSync(join(cwd, '.git'), { recursive: true });
  const home = new TempHome('piher-retired-record-');
  try {
    const sessionFile = join(home.dir('sessions'), '2026-01-03T00-00-00-000Z_cccccccc-0000-4000-8000-000000000000.jsonl');
    seedTaskDocuments(sessionFile, [{
      taskId: 'task-retired', description: 'already handled', paneId: 'pGone',
      createdAt: Date.now() - 60_000, retiredAt: Date.now() - 30_000, kind: 'worker',
      cwd, tabId: 't1', tabName: 'w', lifecycle: 'persistent',
    }]);
    const { root, pi } = await mountSubagent({
      client: { listTerminals: async () => [] },
      // The session holds a settled copy of the same task; the restore retires it from the record.
      tasks: [taskRow({ paneId: 'pGone', taskId: 'task-retired', tabId: 't1', tabName: 'w', cwd })],
      deps: { getSessionFile: () => sessionFile, getCwd: () => cwd },
    });
    try {
      const res = await runSubagent(pi, { action: 'list' }, cwd);
      assert.doesNotMatch(res.content[0]!.text, /already handled/, 'a retired task is not offered again');
    } finally {
      await root.fiber.dispose();
    }
  } finally {
    home.dispose();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('subagent plugin: resume refuses a record retired before its report was consumed (S9)', async () => {
  // Retire on a settled persistent worker writes `retiredAt` with `consumedAt` still null. The resume
  // verdict derives from those durable facts, so a disk-only row — another session's retired task —
  // can never revive, whatever status a memory copy would have synthesized for it.
  const repo = mkdtempSync(join(tmpdir(), 'piher-resume-retired-'));
  mkdirSync(join(repo, '.git'), { recursive: true });
  const taskId = 'c10aff1e-0000-4000-8000-000000000001';
  try {
    seedTaskDocuments(null, [{
      taskId, paneId: 'pGone', cwd: repo, description: 'retired before report',
      createdAt: 1, retiredAt: 2, consumedAt: null,
    }]);
    const { root, pi } = await mountSubagent({ deps: { getCwd: () => repo } });
    try {
      const refused = await runSubagentRejects(pi, { action: 'resume', taskId }, repo);
      assert.match(refused, /retired by the master/);
      assert.match(refused, /retire is final/);
    } finally {
      await root.fiber.dispose();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('subagent plugin: send to a disk-retired task never revives a new generation (S9/S24)', async () => {
  // Memory still holds the row as running when another session retires its record. The pane is gone,
  // so `send` reaches `reviveEntry` — which re-reads the disk authority and refuses instead of
  // putting a live pane behind a record that still says retired.
  const repo = mkdtempSync(join(tmpdir(), 'piher-send-retired-'));
  mkdirSync(join(repo, '.git'), { recursive: true });
  const taskId = 'c10aff1e-0000-4000-8000-000000000002';
  const seed = (retiredAt: number | null): void => {
    seedTaskDocuments(null, [{
      taskId, paneId: 'pDead', cwd: repo, description: 'retired elsewhere',
      createdAt: 1, retiredAt, consumedAt: null,
    }]);
  };
  try {
    seed(null);
    const { root, pi } = await mountSubagent({
      client: { getTerminal: async () => null },
      tasks: [taskRow({ paneId: 'pDead', taskId, cwd: repo })],
      deps: { getCwd: () => repo },
    });
    try {
      seed(2);
      const refused = await runSubagentRejects(pi, { action: 'send', agentId: 'pDead', message: 'x' }, repo);
      assert.match(refused, /retired by the master/);
      const record = readTaskRecord(repo, taskId);
      assert.equal(record?.gen.paneId, 'pDead', 'no new generation was revived');
    } finally {
      await root.fiber.dispose();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('subagent plugin: retire reclaims a running row whose pane is already gone', async () => {
  // A worker that stopped without a report leaves its row `running`. From a session that did not spawn
  // it there is no pane to probe alive, so refusing the retire would keep that row forever.
  const retired: string[] = [];
  const { root, pi } = await mountSubagent({
    client: {
      getTerminal: async () => null,
      kill: async (id: string) => { retired.push(id); },
      remove: async (id: string) => { retired.push(id); },
    },
    tasks: [taskRow({ paneId: 'pZombie', taskId: 'task-zombie', tabId: 't1', tabName: 'w' })],
  });
  try {
    // Outside any repository the decision has nowhere to land, so the test checkout stays clean.
    const cwd = mkdtempSync(join(tmpdir(), 'piher-retire-cwd-'));
    const res = await runSubagent(pi, { action: 'retire', agentId: 'pZombie' }, cwd);
    assert.match(res.content[0]!.text, /retired — pane and tab gone/);
    assert.deepEqual(retired, ['pZombie', 'pZombie'], 'the dead pane is still retired best-effort');
  } finally {
    await root.fiber.dispose();
  }
});

test('subagent plugin: a send whose command cannot be written fails fast and says nothing was delivered', async () => {
  // P3 (spec S15): a live pane is reached through the core, so there is no pipe to open and no
  // readiness budget to spend on it. What can fail is the write itself, and that failure must not
  // read as "queued": the document is the delivery.
  const { root, pi } = await mountSubagent({
    client: {
      getTerminal: async (id: string) => terminalInfo({ id, state: 'live', status: 'working' }),
      docSet: async () => { throw new Error('connect ENOENT /run/user/0/herdr-core/default.sock'); },
    },
    tasks: [taskRow({ paneId: 't-no-store', taskId: 'task-no-store', cwd: '/test/no-pipe' })],
    deps: { policy: { commandPickupMs: 0 } },
  });
  try {
    const startedAt = Date.now();
    const text = await runSubagentRejects(pi, { action: 'send', agentId: 't-no-store', message: 'hola' });
    assert.ok(Date.now() - startedAt < 20_000, `no readiness budget for a live pane (took ${Date.now() - startedAt}ms)`);
    assert.match(text, /nothing was delivered/);
    assert.match(text, /doc\.set failed/, 'the reason the core refused the write is named');
    assert.doesNotMatch(text, /did not confirm the write/, 'there is no private channel to blame any more');
  } finally {
    await root.fiber.dispose();
  }
});

test('subagent plugin: a live pane whose extension host is not watching is refused, as before P3', async () => {
  // S16 keeps the diagnosis: a live pane that takes no steering message is a pane whose extension host
  // is not running. Nothing in this stand-in reads documents, which is exactly that state — the write
  // lands, nothing reads it, and the caller must not read that as delivery.
  const { root, pi } = await mountSubagent({
    client: { getTerminal: async (id: string) => terminalInfo({ id, state: 'live', status: 'working' }) },
    tasks: [taskRow({ paneId: 't-silent', taskId: 'task-silent', cwd: '/test/no-pipe' })],
    deps: { policy: { commandPickupMs: 120 } },
  });
  try {
    const startedAt = Date.now();
    const text = await runSubagentRejects(pi, { action: 'send', agentId: 't-silent', message: 'hola' });
    assert.ok(Date.now() - startedAt < 5_000, 'the wait is the pickup budget, not a readiness budget');
    assert.match(text, /did not confirm the write/);
    assert.match(text, /extension host is not up yet/);
    assert.match(text, /Nothing is confirmed delivered/);
    assert.match(text, /piher\.cmd\.t-silent/, 'the refusal names the document that holds it');
    assert.doesNotMatch(text, /action "resume"/, 'resume cannot run from another workspace');
    assert.match(text, /action "output" before resending/, 'the command is queued, so a resend may double it');
    // A doc watch reconnecting after a core restart leaves the same trace while the host is alive and
    // will read seconds later: the refusal names that instead of asserting one cause.
    assert.match(text, /document watch is reconnecting and will read it within seconds/);
    assert.match(text, /raise PIHER_COMMAND_PICKUP_MS/);
  } finally {
    await root.fiber.dispose();
  }
});

test('subagent plugin: a zero pickup budget reports the write alone, as the knob documents', async () => {
  // PIHER_COMMAND_PICKUP_MS=0 is the operator saying "do not wait": the same silent worker is then not
  // a failure (nothing was asked of it) but an honest "the core holds it, the read is unconfirmed".
  const { root, pi } = await mountSubagent({
    client: { getTerminal: async (id: string) => terminalInfo({ id, state: 'live', status: 'working' }) },
    tasks: [taskRow({ paneId: 't-nowait', taskId: 'task-nowait', cwd: '/test/no-pipe' })],
    deps: { policy: { commandPickupMs: 0 } },
  });
  try {
    const res = await runSubagent(pi, { action: 'send', agentId: 't-nowait', message: 'no ack wanted' });
    const text = res.content[0]!.text;
    assert.match(text, /^Message written for subagent /, 'the documented mode reports the write alone');
    assert.match(text, /PIHER_COMMAND_PICKUP_MS=0 does not wait/);
    assert.match(text, /piher\.cmd\.t-nowait/);
    assert.doesNotMatch(text, /did not confirm the write/, 'nothing failed: the ack was never asked for');
  } finally {
    await root.fiber.dispose();
  }
});

test('subagent plugin: an absence that landed two versions on is not this send\'s delivery', async () => {
  // The measured loss this guards: two sibling sends for one worker write v1 and v2, the worker applies
  // the second and clears to v3 — and the first must not read that absence as its own ack. Nor may it
  // claim the opposite: no read can say the first was never applied (spec S7 forbids a second
  // delivery), so the result says the fate cannot be told.
  const repo = mkdtempSync(join(tmpdir(), 'piher-race-repo-'));
  mkdirSync(join(repo, '.git'));
  try {
    const seeded = taskRow({ paneId: 't-race', taskId: 'task-race', cwd: repo, consumedAt: 5 });
    // On disk too, so "the row was not re-armed" is read from the same record the master reads.
    writeTaskRecord(repo, seeded);
    const { root, pi } = await mountSubagent({
      client: {
        getTerminal: async (id: string) => terminalInfo({ id, state: 'live', status: 'working' }),
        // Ours landed at version 1; the document is now empty at 3.
        docSet: async () => 1,
        docGet: async () => ({ value: null, version: 3 }),
      },
      tasks: [seeded],
      deps: { policy: { commandPickupMs: 80 } },
    });
    try {
      const res = await runSubagent(pi, { action: 'send', agentId: 't-race', message: 'first of two' });
      const text = res.content[0]!.text;
      assert.doesNotMatch(text, /^Message sent/, 'an empty document two steps on is not our ack');
      assert.match(text, /^Message written for subagent /);
      assert.match(text, /cannot be told/);
      assert.doesNotMatch(text, /nothing of it was applied|never read/,
        'no read can prove a steer was not applied, so the result must not say so');
      // Nothing of this send was applied, so no turn is coming: the settled row stays settled rather
      // than being listed as running and then reported silent.
      assert.equal(readTaskRecord(repo, 'task-race')?.gen.consumedAt, 5,
        'a send that was not applied does not re-arm the row');
    } finally {
      await root.fiber.dispose();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('subagent plugin: an empty message is refused instead of writing a command nothing can apply', async () => {
  const { root, pi } = await mountSubagent({
    client: { getTerminal: async (id: string) => terminalInfo({ id, state: 'live', status: 'idle' }) },
    tasks: [taskRow({ paneId: 't-empty', taskId: 'task-empty', cwd: '/test/no-pipe' })],
  });
  try {
    for (const message of ['', '   ']) {
      const text = await runSubagentRejects(pi, { action: 'send', agentId: 't-empty', message });
      assert.match(text, /needs a non-empty message/);
    }
    const absent = await runSubagentRejects(pi, { action: 'send', agentId: 't-empty' });
    assert.match(absent, /needs a non-empty message/, 'a send with no message at all is the same refusal');
  } finally {
    await root.fiber.dispose();
  }
});

test('subagent plugin: a message over the core ceiling is refused with its size', async () => {
  const written: string[] = [];
  const { root, pi } = await mountSubagent({
    client: {
      getTerminal: async (id: string) => terminalInfo({ id, state: 'live', status: 'idle' }),
      docSet: async (name, _value, version) => { written.push(name); return version + 1; },
    },
    tasks: [taskRow({ paneId: 't-huge', taskId: 'task-huge', cwd: '/test/no-pipe' })],
  });
  try {
    const text = await runSubagentRejects(pi, { action: 'send', agentId: 't-huge', message: 'x'.repeat(1_048_576) });
    assert.match(text, /refuses a \d+-byte command document/);
    assert.match(text, /the message plus its envelope/, 'the size names what it measured');
    assert.match(text, /1048576 bytes per document/);
    assert.deepEqual(written, [], 'nothing was written: a steer cut in half is worse than one not sent');
  } finally {
    await root.fiber.dispose();
  }
});

test('subagent plugin: a cancelled send stops waiting and still re-arms the row', async () => {
  // A cancelled call, or a doc.get that failed, is `unknown`: the command is in the core and may be
  // applied a moment later. The row must watch for that turn — left `consumed` it would count as
  // reaping evidence and its report would be dropped as already-delivered.
  const repo = mkdtempSync(join(tmpdir(), 'piher-cancel-repo-'));
  mkdirSync(join(repo, '.git'));
  try {
    const seeded = taskRow({ paneId: 't-cancel', taskId: 'task-cancel', cwd: repo, consumedAt: 5 });
    writeTaskRecord(repo, seeded);
    const { root, pi } = await mountSubagent({
      client: { getTerminal: async (id: string) => terminalInfo({ id, state: 'live', status: 'working' }) },
      tasks: [seeded],
      deps: { policy: { commandPickupMs: 60_000 } },
    });
    try {
      const controller = new AbortController();
      const execute = pi.tools.get('subagent')!.execute!;
      const pending = execute('tc', { action: 'send', agentId: 't-cancel', message: 'stop me' },
        controller.signal, undefined, { cwd: repo });
      controller.abort();
      const res = await pending as { content: Array<{ text: string }> };
      // The aborted call reports what it knows instead of waiting out the budget: 60 s would be a hang.
      assert.match(res.content[0]!.text, /delivery is unconfirmed: cancelled/);
      assert.equal(readTaskRecord(repo, 'task-cancel')?.gen.consumedAt, null,
        'an unread fate may still be a turn, so the row is re-armed');
    } finally {
      await root.fiber.dispose();
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('subagent plugin: spawn with taskId reuses the stored brief, and names the reason when there is none', async () => {
  // An upstream failure says nothing about the task: rewriting the brief costs real tokens. The brief
  // piher stored is what a relaunch carries, and a row without one must say so instead of spawning
  // something empty.
  const home = new TempHome('prompt-reuse');
  try {
    const taskId = 'task-reuse-1';
    saveTaskPrompt(taskId, 'the original brief');
    assert.equal(readTaskPrompt(taskId), 'the original brief');
    const { root, pi } = await mountSubagent({
      client: { available: false },
      tasks: [taskRow({ paneId: 't-reuse', taskId, cwd: '/test/no-pipe' })],
    });
    try {
      const relaunch = await runSubagentRejects(pi, { action: 'spawn', taskId });
      assert.doesNotMatch(relaunch, /no stored prompt/, 'the stored brief was found');
      assert.match(relaunch, /herdr-core/, 'it went to spawn, carrying that brief');

      // A prompt beside the reference would contradict it: one source of truth per spawn.
      const both = await runSubagentRejects(pi, { action: 'spawn', taskId, prompt: 'another brief' });
      assert.match(both, /either prompt or taskId, not both/);

      forgetTaskPrompt(taskId);
      const missing = await runSubagentRejects(pi, { action: 'spawn', taskId });
      assert.match(missing, /no stored prompt/, 'a row without a brief names the reason instead of spawning nothing');
    } finally {
      await root.fiber.dispose();
    }
  } finally {
    home.dispose();
  }
});

test('subagent plugin: spawn with taskId relaunches a spent one-shot instead of refusing like resume', async () => {
  // A one-shot reviewer that already reported has no pane and no resumable session, which is exactly
  // what `resume` refuses. Relaunching must still happen: same brief, same agent, same checkout.
  const home = new TempHome('prompt-oneshot');
  try {
    const taskId = 'task-shot-1';
    saveTaskPrompt(taskId, 'the review brief');
    const { root, pi } = await mountSubagent({
      client: { available: false },
      tasks: [taskRow({
        paneId: 't-shot', taskId, consumedAt: 5, lifecycle: 'one-shot', kind: 'reviewer',
        description: 'review X', cwd: '/test/checkout',
      })],
    });
    try {
      const text = await runSubagentRejects(pi, { action: 'spawn', taskId });
      assert.doesNotMatch(text, /already delivered its verdict/, 'resume refuses a spent one-shot; spawn must not');
      assert.doesNotMatch(text, /no stored prompt/, 'the stored brief was found');
      assert.match(text, /herdr-core/, 'it went to spawn, which is how a spent one-shot comes back');
    } finally {
      await root.fiber.dispose();
    }
  } finally {
    home.dispose();
  }
});

test('subagent plugin: spawn with taskId works from a retired row too, by starting a new worker', async () => {
  // A row can be retired by the master. `send` and `resume` refuse it, but a retry
  // is a request for the work, not a resurrection: it starts a fresh worker with the same brief.
  const home = new TempHome('prompt-retired');
  try {
    const taskId = 'task-retired-1';
    saveTaskPrompt(taskId, 'a brief');
    const { root, pi } = await mountSubagent({
      client: { available: false },
      tasks: [taskRow({
        paneId: 't-retired', taskId, retiredAt: 5, kind: 'reviewer', description: 'review Y',
      })],
    });
    try {
      const text = await runSubagentRejects(pi, { action: 'spawn', taskId });
      assert.doesNotMatch(text, /retire is final/);
      assert.doesNotMatch(text, /no stored prompt/);
      assert.match(text, /herdr-core/, 'it went to spawn with the stored brief');
    } finally {
      await root.fiber.dispose();
    }
  } finally {
    home.dispose();
  }
});

test('subagent plugin: retire reclaims a running row whose pane has no turn in flight', async () => {
  // A settlement the poller missed leaves the row `running` while the agent is idle: refusing the
  // retire then strands the task forever, and `interrupt` cannot help because there is no turn to stop.
  const repo = mkdtempSync(join(tmpdir(), 'piher-retire-repo-'));
  mkdirSync(join(repo, '.git'), { recursive: true });
  for (const status of ['idle', 'done', 'error'] as const) {
    // One task per iteration: a retire persists, so a shared id would read back already retired.
    const taskId = `task-idle-${status}`;
    const retired: string[] = [];
    const { root, pi } = await mountSubagent({
      client: {
        getTerminal: async (id: string) => terminalInfo({ id, state: 'live', status }),
        kill: async (id: string) => { retired.push(id); },
        remove: async (id: string) => { retired.push(id); },
      },
      tasks: [taskRow({ paneId: 'p-idle', taskId, cwd: repo })],
    });
    try {
      const res = await runSubagent(pi, { action: 'retire', agentId: 'p-idle' }, repo);
      assert.match(res.content[0]!.text, /retired — pane and tab gone/, `status ${status} must be retirable`);
      const record = readTaskRecord(repo, taskId);
      assert.ok(record && record.retiredAt !== null, 'the record carries the decision');
    } finally {
      await root.fiber.dispose();
    }
  }
  rmSync(repo, { recursive: true, force: true });
});

test('subagent plugin: retire refuses a running worker with a pointer at interrupt', async () => {
  const retired: string[] = [];
  const { root, pi } = await mountSubagent({
    client: {
      available: false, // no pipe, no pollers: the refusal happens before anything touches core
      // The refusal is about a pane that could still report: a live one.
      getTerminal: async (id: string) => terminalInfo({ id, state: 'live' }),
      kill: async (id: string) => { retired.push(`kill:${id}`); },
      remove: async (id: string) => { retired.push(`remove:${id}`); },
    },
    tasks: [taskRow({ paneId: 'p-busy', taskId: 'task-busy' })],
  });
  try {
    const refused = await runSubagentRejects(pi, { action: 'retire', agentId: 'p-busy' });
    assert.match(refused, /still running[\s\S]*interrupt/);
    assert.match(refused, /once it has finished/, 'S12: no turn is ever called settled');
    assert.deepEqual(retired, [], 'a refused retire touches nothing');
  } finally {
    await root.fiber.dispose();
  }
});

test('subagent plugin: interrupt names the way back for a settled and for a retired worker', async () => {
  const { root, pi } = await mountSubagent({
    // Both refusals happen before anything touches a pane: no pipe, no core calls.
    client: { available: false },
    tasks: [
      taskRow({ paneId: 'p-settled', taskId: 'task-settled', consumedAt: 1 }),
      taskRow({ paneId: 'p-retired', taskId: 'task-retired', retiredAt: 1 }),
      taskRow({ paneId: 'p-level', taskId: 'task-level', consumedAt: 1, subtree: { kind: 'unaccounted' } }),
    ],
  });
  try {
    const settled = await runSubagentRejects(pi, { action: 'interrupt', agentId: 'p-settled' });
    assert.match(settled, /no running turn/, 'a settled worker has no turn to stop, and says so');
    assert.match(settled, /\(its pane is gone\)/, 'the refusal names what it observed');
    assert.match(settled, /action "retire"/, 'and points at retire, not a wait');
    assert.match(settled, /resume[\s\S]*task-settled/, 'the refusal names resume(taskId)');
    const retired = await runSubagentRejects(pi, { action: 'interrupt', agentId: 'p-retired' });
    assert.match(retired, /retired/, 'a retired worker says it is retired');
    assert.match(retired, /new subagent/, 'and points at new work, not a revive');
    assert.match(retired, /task-retired/, 'naming the task that ended');
    // A row that states a subtree says the subtree was not reached, rather than leaving a level with
    // running workers behind a sentence about there being nothing to stop (S17).
    const level = await runSubagentRejects(pi, { action: 'interrupt', agentId: 'p-level' });
    assert.match(level, /has no running turn/);
    assert.match(level, /Its subtree could not be enumerated, so the workers below it were not reached\./);
  } finally {
    await root.fiber.dispose();
  }
});

test('subagent plugin: interrupt presses the pane\'s own stop key in the core and states what it saw', async () => {
  // The core's `terminal.interrupt` IS the stop key in that pane (esc/ctrl+c, the vendored contract),
  // so the action is only as good as the call and the wording of its result. Both are pinned here.
  const outcomes = [
    { outcome: 'stopped' as const, detail: /The core reports the turn stopped\./ },
    { outcome: 'still_working' as const, detail: /The core reports the turn still running; it was asked to stop\./ },
    { outcome: 'exited' as const, detail: /Its process had already exited\./ },
    { outcome: 'unknown' as const, detail: null },
  ];
  for (const { outcome, detail } of outcomes) {
    const calls: string[] = [];
    const { root, pi } = await mountSubagent({
      client: {
        getTerminal: async (id: string) => terminalInfo({ id, status: 'working' }),
        interrupt: async (id: string) => { calls.push(id); return outcome; },
      },
      tasks: [taskRow({ paneId: 'p-work', taskId: 'task-work' })],
    });
    try {
      const res = await runSubagent(pi, { action: 'interrupt', agentId: 'p-work' });
      assert.deepEqual(calls, ['p-work'], 'the core stops the turn; nothing is written and nothing is killed');
      const text = res.content[0]!.text;
      assert.match(text, /Interrupt accepted for subagent p-work \(fire-and-return\)\./);
      if (detail) assert.match(text, detail);
      else assert.match(text, /\(fire-and-return\)\.$/, 'a core that does not say adds no claim (S17)');
      assert.equal(/is retired|nothing to stop/i.test(text), false, 'the accepted path refuses nothing');
    } finally {
      await root.fiber.dispose();
    }
  }
});

test('subagent plugin: interrupt acts on a consumed row whose worker is still turning (isSpent is not the question)', async () => {
  // `isSpent` says the master already holds this task's report, not that the worker has no turn: a
  // person may type into a persistent worker's attachable pane afterwards (S21), and that turn is
  // exactly what someone wants stopped. The probe decides, so a consumed row with a live turn stops.
  const calls: string[] = [];
  const { root, pi } = await mountSubagent({
    client: {
      getTerminal: async (id: string) => terminalInfo({ id, status: 'working' }),
      interrupt: async (id: string) => { calls.push(id); return 'stopped'; },
    },
    tasks: [taskRow({ paneId: 'p-typed', taskId: 'task-typed', consumedAt: 1_000 })],
  });
  try {
    await runSubagent(pi, { action: 'interrupt', agentId: 'p-typed' });
    assert.deepEqual(calls, ['p-typed'], 'a consumed persistent row can still be interrupted');
  } finally {
    await root.fiber.dispose();
  }
});

test('subagent plugin: retire reclaims a finished worker and keeps its task resumable', async () => {
  const retired: string[] = [];
  const { root, pi } = await mountSubagent({
    client: {
      available: true,
      kill: async (id: string) => { retired.push(`kill:${id}`); },
      remove: async (id: string) => { retired.push(`remove:${id}`); },
    },
    tasks: [taskRow({ paneId: 'p-done', taskId: 'task-done', consumedAt: 5 })],
  });
  try {
    // Outside any repository the decision has nowhere to land, so the test checkout stays clean.
    const cwd = mkdtempSync(join(tmpdir(), 'piher-retire-cwd-'));
    const retiredRes = await runSubagent(pi, { action: 'retire', agentId: 'p-done' }, cwd);
    assert.match(retiredRes.content[0]!.text, /p-done.*retired/);
    assert.match(retiredRes.content[0]!.text, /new subagent/, 'a retired task points at new work');
    assert.deepEqual(retired, ['kill:p-done', 'remove:p-done'], 'the kill+rm pair retire uses: pane and tab go');
    assert.equal(retiredRes.details?.taskId, 'task-done', 'the record keeps the taskId, so resume answers from it');

    // Retiring an already-retired row is a no-op, with the finality spelled out.
    const again = await runSubagent(pi, { action: 'retire', agentId: 'p-done' }, cwd);
    assert.match(again.content[0]!.text, /retire is final/);
    assert.deepEqual(retired, ['kill:p-done', 'remove:p-done']);
  } finally {
    await root.fiber.dispose();
  }
});

test('subagent plugin: list shows every row with its live state', async () => {
  const worker = (paneId: string, taskId: string, description: string): TaskEntry => taskRow({
    paneId, taskId, tabId: 't-1', tabName: '', cwd: '/workspace/repo', description, createdAt: 1,
  });
  const { root, pi } = await mountSubagent({
    client: {
      available: false, // keeps the session-recovery pollers out of a rendering-only test
      getTerminal: async (id) => terminalInfo({ id, status: 'working', labels: { 'herdr.tab': 't-1' } }),
    },
    tasks: [worker('p-1', 'task-1', 'Worker 1'), worker('p-2', 'task-2', 'Worker 2')],
  });
  try {
    const lines = (await runSubagent(pi, { action: 'list' })).content[0]!.text.split('\n');
    assert.match(lines[0]!, /^p-1 \[running \d+[smhd]\] \(task · persistent\) Worker 1$/);
    assert.match(lines[1]!, /^p-2 \[running \d+[smhd]\] \(task · persistent\) Worker 2$/);
  } finally {
    await root.fiber.dispose();
  }
});

test('subagent plugin: list shows how long the current state has held, for every state', async () => {
  const now = Date.now();
  const recent = taskRow({
    paneId: 'p-recent', taskId: 'task-recent', description: 'recent idle', createdAt: 1,
    consumedAt: now - 4 * 60_000,
  });
  const stale = taskRow({
    paneId: 'p-stale', taskId: 'task-stale', description: 'stale idle', createdAt: 2,
    consumedAt: now - 16 * 60_000,
  });
  const statuses = new Map<string, 'done' | 'working'>([['p-recent', 'done'], ['p-stale', 'done']]);
  const { root, pi } = await mountSubagent({
    client: {
      available: false,
      getTerminal: async (id) => terminalInfo({ id, status: statuses.get(id) ?? 'done' }),
    },
    deps: { initialTasks: [recent, stale], getCwd: () => '/workspace/repo' },
  });
  try {
    const listed = (await runSubagent(pi, { action: 'list' }, '/workspace/repo')).content[0]!.text;
    assert.match(listed, /p-recent \[idle 4m\] \(task · persistent\) recent idle/);
    assert.match(listed, /p-stale \[idle 16m\] \(task · persistent\) stale idle/);
    assert.doesNotMatch(listed, /pane live|consider retire/, 'no cost or retire nudge in the line');

    statuses.set('p-recent', 'working');
    const changed = (await runSubagent(pi, { action: 'list' }, '/workspace/repo')).content[0]!.text;
    assert.match(changed, /p-recent \[running 0s\] \(task · persistent\) recent idle/, 'the running span restarts at the change');
    assert.match(changed, /p-stale \[idle 16m\] \(task · persistent\) stale idle/, 'the unchanged state keeps its start');
  } finally {
    await root.fiber.dispose();
  }
});

/* ── Phase 2 task slugs (RFC rfc-delegation-identity §3.1) ──────── */

test('slugifyTask / allocateTaskSlug / taskRef: kebab-case, non-ASCII fallback, dedupe, display form', () => {
  const CJK = '\u4e2d\u6587'; // a non-ASCII (CJK) word: wide glyphs, no ASCII letters
  assert.equal(slugifyTask('Fix Auth Flow!'), 'fix-auth-flow');
  assert.equal(slugifyTask('  read--me  '), 'read-me');
  assert.equal(slugifyTask('a'.repeat(40)), 'a'.repeat(24), 'slug caps at 24 chars');
  assert.equal(slugifyTask(CJK), '', 'non-ASCII words sanitize to nothing');
  const taken = new Set(['fix-auth']);
  assert.equal(allocateTaskSlug('fix auth', 'taskid', taken), 'fix-auth-2');
  assert.equal(allocateTaskSlug('fix auth', 'taskid', new Set(['fix-auth', 'fix-auth-2'])), 'fix-auth-3');
  assert.equal(allocateTaskSlug(CJK, '9faaa0e5-rest', new Set()), 'task-9faaa0', 'non-ASCII falls back to a taskId prefix');
  assert.equal(taskRef({ paneId: 'p2', slug: 'fix-auth' }), 'fix-auth@p2');
  assert.equal(taskRef({ paneId: 'p2', slug: '' }), 'p2', 'slug-less rows keep the bare paneId (back-compat)');
});


test('subagent plugin: a retired memory row is not resurrected from its record', async () => {
  // The restore seeds only unresolved rows, so a record left at `consumed` never brings back a
  // task the master already ended — a retire that never took effect on screen.
  const repo = mkdtempSync(join(tmpdir(), 'piher-no-resurrect-'));
  mkdirSync(join(repo, '.git'), { recursive: true });
  seedTaskDocuments(null, [{
    taskId: 'task-ended', description: 'ended worker', paneId: 'pGone',
    createdAt: 10, consumedAt: 20, kind: 'worker', cwd: repo,
    tabId: 't1', tabName: 'w', lifecycle: 'persistent',
  }]);
  const { root, pi } = await mountSubagent({
    client: { listTerminals: async () => [] },
    tasks: [taskRow({ paneId: 'pGone', taskId: 'task-ended', cwd: repo, retiredAt: 20 })],
  });
  try {
    const text = (await runSubagent(pi, { action: 'list' }, repo)).content[0]!.text;
    assert.doesNotMatch(text, /ended worker/, 'retired is retired, whatever the record still holds');
  } finally {
    await root.fiber.dispose();
    rmSync(repo, { recursive: true, force: true });
  }
});
