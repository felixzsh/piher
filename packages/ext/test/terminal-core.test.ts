/** terminal-core: handles, argv plans, log slices, adoption and the two notices a terminal can produce. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TIMEOUT_S,
  MAX_LOG_LINES,
  MAX_TIMEOUT_S,
  MIN_TIMEOUT_S,
  TERMINAL_LABEL_KEY,
  TERMINAL_META_LABEL,
  TERMINAL_NOTICE_CUSTOM_TYPE,
  chooseTail,
  clampTimeoutS,
  clock,
  decodeTerminalMeta,
  defaultTerminalName,
  encodeTerminalMeta,
  formatDuration,
  formatForeignTerminalListLine,
  formatTerminalBlocked,
  formatTerminalCheckIn,
  formatTerminalListLine,
  formatTerminalNotice,
  formatTerminalStatus,
  listedTerminals,
  machineFromAddress,
  ownsTerminal,
  planAdoption,
  planForeignTerminals,
  planTerminalArgv,
  readLogSlice,
  shellQuote,
  stripOutput,
  tailLines,
  terminalCoreName,
  terminalHandle,
  terminalNoticeDetails,
  terminalOutcome,
  terminalSlug,
  unknownMachineMessage,
  type TerminalRecord,
} from '../src/terminal-core.ts';

function terminal(overrides: Partial<TerminalRecord> = {}): TerminalRecord {
  return {
    id: 't7',
    handle: 'build-release@t7',
    name: 'build release',
    command: 'cargo build --release',
    cwd: '/repo',
    machine: null,
    logPath: '/tmp/piher-terminals/t7.log',
    startedAt: 1_000,
    status: 'finished',
    exitCode: 0,
    endedAt: 81_000,
    checkInSent: false,
    delivered: false,
    blocking: true,
    notify: true,
    timeoutS: 300,
    ...overrides,
  };
}

test('the handle is name@id, with the name slugged and a sensible default', () => {
  assert.equal(terminalSlug('Build Release!'), 'build-release');
  assert.equal(terminalSlug(''), 'terminal');
  assert.equal(terminalHandle('tests', 't42'), 'tests@t42');
  assert.equal(terminalHandle('build release', 't7'), 'build-release@t7');
  assert.equal(defaultTerminalName({ command: 'npm test' }), 'npm');
  assert.equal(defaultTerminalName({ argv: ['/usr/bin/bun', 'dev'] }), 'bun');
  assert.equal(defaultTerminalName({}), 'terminal');
  assert.equal(TERMINAL_NOTICE_CUSTOM_TYPE, 'piher.terminal-exit');
});

test('the core terminal name leads with the slug, stays unique across a reload and fits core limits', () => {
  assert.equal(terminalCoreName('build release', 3, 'k3'), 'build-release-3xk3');
  const long = terminalCoreName('a'.repeat(80), 12, 'k3');
  assert.equal(long.length, 32);
  assert.ok(long.endsWith('-12xk3'));
  assert.match(long, /^[a-z0-9_-]{1,32}$/);
});

test('quoting survives an apostrophe in the log path', () => {
  assert.equal(shellQuote('/tmp/a b.log'), `'/tmp/a b.log'`);
  assert.equal(shellQuote("/tmp/it's.log"), `'/tmp/it'\\''s.log'`);
});

test('a shell line runs under bash with pipefail and a tee log', () => {
  const argv = planTerminalArgv({ command: 'cargo build\n' }, "/tmp/it's.log");
  assert.deepEqual(argv.slice(0, 4), ['bash', '-o', 'pipefail', '-c']);
  assert.equal(argv[4], `{\ncargo build\n} 2>&1 | tee -a '/tmp/it'\\''s.log'`);
});

test('a multiline shell line stays one script and a ; list reaches the log whole', () => {
  const multiline = planTerminalArgv({ command: 'set -e\nfor i in 1 2; do echo "$i"; done' }, '/tmp/l.log');
  assert.ok(multiline[4]!.includes('for i in 1 2'));
  const list = planTerminalArgv({ command: 'echo one; echo two' }, '/tmp/l.log');
  assert.equal(list[4], `{\necho one; echo two\n} 2>&1 | tee -a '/tmp/l.log'`);
  // A trailing comment or backgrounded command cannot swallow the closing brace.
  assert.equal(planTerminalArgv({ command: 'echo x # why not' }, '/tmp/l')[4], `{\necho x # why not\n} 2>&1 | tee -a '/tmp/l'`);
  assert.equal(planTerminalArgv({ command: 'serve &' }, '/tmp/l')[4], `{\nserve &\n} 2>&1 | tee -a '/tmp/l'`);
});

test('argv runs the exact program arguments with no shell parsing and still tees the log', () => {
  const argv = planTerminalArgv({ argv: ['bun', 'dev', '--flag'] }, '/tmp/l.log');
  assert.deepEqual(argv.slice(0, 4), ['bash', '-o', 'pipefail', '-c']);
  assert.equal(argv[4], 'log=$1; shift; "$@" 2>&1 | tee -a "$log"');
  assert.equal(argv[5], 'piher-terminal');
  assert.equal(argv[6], '/tmp/l.log');
  assert.deepEqual(argv.slice(7), ['bun', 'dev', '--flag']);
});

test('a remote address names its machine and a remote plan writes under the remote home', () => {
  assert.equal(machineFromAddress('rohan/t7'), 'rohan');
  assert.equal(machineFromAddress('t7'), null);
  assert.equal(machineFromAddress(''), null);
  assert.match(unknownMachineMessage('ghost'), /unknown machine "ghost"/);
  assert.match(unknownMachineMessage('ghost'), /hc machine ls/);
  const remote = planTerminalArgv({ command: 'echo hi' }, '.piher-terminals/x.log', { homeRelative: true });
  assert.match(remote[4]!, /mkdir -p/);
  assert.match(remote[4]!, /\$HOME/);
  assert.match(remote[4]!, /\.piher-terminals/);
  assert.doesNotMatch(remote[4]!, /\/tmp\/piher-terminals/);
  const remoteArgv = planTerminalArgv({ argv: ['echo', 'hi'] }, '.piher-terminals/x.log', { homeRelative: true });
  assert.match(remoteArgv[4]!, /mkdir -p/);
  assert.match(remoteArgv[4]!, /\$HOME/);
  assert.match(remoteArgv[4]!, /"\$@"/);
});

test('the check-in seconds are clamped, and a garbled value falls back to the default', () => {
  assert.equal(clampTimeoutS(120), 120);
  assert.equal(clampTimeoutS(1), MIN_TIMEOUT_S);
  assert.equal(clampTimeoutS(9_999), MAX_TIMEOUT_S);
  assert.equal(clampTimeoutS(undefined), DEFAULT_TIMEOUT_S);
  assert.equal(clampTimeoutS('nonsense'), DEFAULT_TIMEOUT_S);
  assert.equal(clampTimeoutS(42.9), 42);
  assert.equal(clampTimeoutS(0, DEFAULT_TIMEOUT_S, { min: 0 }), 0, 'a harness may allow an immediate check-in');
});

test('log text loses escape sequences and carriage returns before it is shown', () => {
  assert.equal(stripOutput('\x1b[31mred\x1b[0m\r\nplain'), 'red\nplain');
});

test('a tail keeps the newest lines and bounds an endless one', () => {
  const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n');
  const tail = tailLines(`${lines}\n`, 3);
  assert.equal(tail, 'line 48\nline 49\nline 50', 'a trailing newline costs no line');
  const endless = 'x'.repeat(5_000);
  const clipped = tailLines(endless, 1);
  assert.ok(clipped.length < 5_000);
  assert.ok(clipped.startsWith('…'));
});

test('a log slice reads either end, filters with grep and reports what it is not showing', () => {
  const log = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
  const head = readLogSlice(log, { mode: 'head', lines: 3 });
  assert.ok(head.ok);
  assert.equal(head.text, 'line 1\nline 2\nline 3');
  assert.equal(head.total, 30);

  const tail = readLogSlice(log, { mode: 'tail', lines: 2 });
  assert.ok(tail.ok);
  assert.equal(tail.text, 'line 29\nline 30');

  const grep = readLogSlice(`${log}\nERROR boom`, { mode: 'tail', lines: 10, grep: 'ERROR' });
  assert.ok(grep.ok);
  assert.equal(grep.total, 1);
  assert.equal(grep.text, 'ERROR boom');
});

test('a log slice caps the line count and reports an unusable grep', () => {
  const many = Array.from({ length: 900 }, (_, i) => `${i}`).join('\n');
  const slice = readLogSlice(many, { mode: 'head', lines: 10_000 });
  assert.ok(slice.ok);
  assert.equal(slice.shown, MAX_LOG_LINES);

  const bad = readLogSlice(many, { grep: '(' });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.error, /invalid grep/);
});

test('an empty log is not an error', () => {
  const slice = readLogSlice('', { mode: 'tail', lines: 10 });
  assert.ok(slice.ok);
  assert.equal(slice.total, 0);
});

test('elapsed time reads as one token', () => {
  assert.equal(formatDuration(8_000), '8s');
  assert.equal(formatDuration(80_000), '1m 20s');
  assert.equal(formatDuration(3_900_000), '1h 05m');
});

test('the exit notice carries the outcome, the last lines and how to read more', () => {
  const notice = formatTerminalNotice(terminal(), 'compiling piher\nfinished');
  assert.match(notice, /Terminal build-release@t7 exited with code 0 after 1m 20s\./);
  assert.match(notice, /Command: cargo build --release/);
  assert.match(notice, /Last output:\ncompiling piher\nfinished/);
  assert.match(notice, /Full output: \/tmp\/piher-terminals\/t7\.log/);
  assert.match(notice, /action: "read", terminal: "build-release@t7"/);
});

test('a failed terminal names its exit code and one without output says so', () => {
  const failed = formatTerminalNotice(terminal({ exitCode: 101 }), '');
  assert.match(failed, /exited with code 101/);
  assert.match(failed, /No output\./);
});

test('a terminal that never started reports why, not an exit code', () => {
  const failed = formatTerminalNotice(terminal({ status: 'failed', exitCode: null, error: 'spawn EACCES' }), '');
  assert.match(failed, /could not start: spawn EACCES/);
});

test('a blocked notice says it waits for input and how to answer it', () => {
  const notice = formatTerminalBlocked(terminal({ status: 'running', exitCode: null, endedAt: null }), { kind: 'question', msg: 'Ship?' });
  assert.match(notice, /Terminal build-release@t7 is blocked \(question: Ship\?\)/);
  assert.match(notice, /action: "send", force: true, terminal: "build-release@t7"/);
  assert.match(notice, /action: "keys", terminal: "build-release@t7"/);
  assert.match(notice, /hc attach t7/);
  assert.match(notice, /keeps running/);
  const bare = formatTerminalBlocked(terminal({ status: 'running', exitCode: null, endedAt: null }));
  assert.match(bare, /is blocked and waits for input/);
});

test('a check-in says the terminal is alive first, so it cannot be read as a failure', () => {
  const notice = formatTerminalCheckIn(terminal({ status: 'running', exitCode: null, endedAt: null }), 181_000, 'still going', 8_192);
  assert.match(notice, /was still running after 3m 00s, 8 KB of log \(checked at \d\d:\d\d:\d\d\)\./);
  assert.match(notice, /It was NOT stopped and needs no retry\./);
  assert.match(notice, /If its exit notice has arrived since, this check-in is already history\./);
  assert.match(notice, /action: "kill", terminal: "build-release@t7"/);
});

test('a check-in dates itself, so a late delivery cannot read as the present', () => {
  const at = new Date(2026, 10, 6, 16, 55, 14).getTime();
  const notice = formatTerminalCheckIn(terminal({ status: 'running', exitCode: null, endedAt: null, startedAt: at - 5_000 }), at, '', null);
  assert.match(notice, /\(checked at 16:55:14\)/);
  assert.equal(clock(at), '16:55:14');
});

test('a check-in with no output yet still shows the command', () => {
  const notice = formatTerminalCheckIn(terminal({ status: 'running', exitCode: null, endedAt: null }), 301_000, '', null);
  assert.match(notice, /No output yet\./);
  assert.match(notice, /Command: cargo build --release/);
});

test('status and list lines never paste a whole log', () => {
  const status = formatTerminalStatus(terminal({ status: 'running', exitCode: null, endedAt: null }), 5_000);
  assert.match(status, /state: running · 4s/);
  assert.match(status, /pane: t7/);
  const list = formatTerminalListLine(terminal({ exitCode: 2 }), 81_000);
  assert.match(list, /^build-release@t7 · exited with code 2 · build release · 1m 20s · /);
});

test('outcome text is shared by the notice, status and list', () => {
  assert.equal(terminalOutcome(terminal()), 'exited with code 0');
  assert.equal(terminalOutcome(terminal({ status: 'running', exitCode: null, endedAt: null })), 'running');
  assert.equal(terminalOutcome(terminal({ status: 'stopped', exitCode: null })), 'stopped');
  assert.equal(terminalOutcome(terminal({ status: 'finished', exitCode: null })), 'finished without an exit code');
});

test('the renderer details carry the facts, never the notice body', () => {
  const details = terminalNoticeDetails(terminal(), 81_000, false);
  assert.deepEqual(details, {
    handle: 'build-release@t7',
    paneId: 't7',
    name: 'build release',
    status: 'finished',
    exitCode: 0,
    durationMs: 80_000,
    command: 'cargo build --release',
    logPath: '/tmp/piher-terminals/t7.log',
    checkIn: false,
  });
});

test('a running terminal measures elapsed time against now', () => {
  const details = terminalNoticeDetails(terminal({ status: 'running', endedAt: null }), 6_000, true);
  assert.equal(details.durationMs, 5_000);
  assert.equal(details.checkIn, true);
});

test('the notice falls back to the pane when the log was never written', () => {
  assert.equal(chooseTail(null, 'bash: syntax error near unexpected token', 5), 'bash: syntax error near unexpected token');
  assert.equal(chooseTail('   \n', 'line on the pane', 5), 'line on the pane');
  assert.equal(chooseTail('one\ntwo\nthree\n', 'pane text', 2), 'two\nthree');
  assert.equal(chooseTail(null, '   ', 5), '');
});

test('terminal metadata roundtrips, clips a long command and degrades tolerantly', () => {
  const meta = {
    name: 'build release', log: '/tmp/l.log', started: 1_000, timeout: 300, command: 'cargo build',
    blocking: true, notify: true,
  };
  assert.deepEqual(decodeTerminalMeta(encodeTerminalMeta(meta)), meta);
  assert.equal(decodeTerminalMeta(encodeTerminalMeta({ ...meta, blocking: false }))!.blocking, false);
  assert.equal(decodeTerminalMeta(encodeTerminalMeta({ ...meta, notify: false }))!.notify, false);
  assert.equal(decodeTerminalMeta(encodeTerminalMeta({ ...meta, notify: true }))!.notify, true);
  const long = encodeTerminalMeta({ ...meta, command: 'x'.repeat(400) });
  assert.ok(long.length < 400 + 120, 'the label stays metadata-sized');
  assert.match(decodeTerminalMeta(long)!.command, /…$/);
  assert.equal(decodeTerminalMeta(undefined), null);
  assert.equal(decodeTerminalMeta('not json'), null);
  assert.equal(decodeTerminalMeta('[1,2]'), null);
  assert.deepEqual(decodeTerminalMeta('{}'), {
    name: '', log: '', started: 0, timeout: 0, command: '', blocking: true, notify: true,
  });
});

test('adoption picks up a live terminal with its remaining check-in budget', () => {
  const now = 100_000;
  const meta = encodeTerminalMeta({ name: 'tests', log: '/tmp/j.log', started: now - 40_000, timeout: 300, command: 'npm test', blocking: true });
  const plans = planAdoption([{
    id: 't9', cwd: '/repo', labels: { [TERMINAL_LABEL_KEY]: '1', [TERMINAL_META_LABEL]: meta },
    state: 'live', exitCode: null,
  }], new Set(), now);
  assert.equal(plans.length, 1);
  const plan = plans[0]!;
  assert.equal(plan.finished, false);
  assert.equal(plan.terminal.handle, 'tests@t9');
  assert.equal(plan.terminal.name, 'tests');
  assert.equal(plan.terminal.id, 't9');
  assert.equal(plan.terminal.status, 'running');
  assert.equal(plan.remainingMs, 260_000, '300s budget minus the 40s already spent');
  assert.equal(plan.terminal.checkInSent, false);
});

test('adoption reports a terminal that exited while nobody was watching', () => {
  const now = 100_000;
  const plans = planAdoption([{
    id: 't9', cwd: '/repo', labels: { [TERMINAL_LABEL_KEY]: '1', [TERMINAL_META_LABEL]: encodeTerminalMeta({ name: 'check', log: '', started: now - 9_000, timeout: 300, command: 'false', blocking: true }) },
    state: 'finished', exitCode: 1,
  }], new Set(), now);
  assert.equal(plans.length, 1);
  assert.equal(plans[0]!.finished, true);
  assert.equal(plans[0]!.terminal.exitCode, 1, "core's exit code survives the reload");
});

test('adoption ignores what it already tracks, foreign panes, old job labels, and fires no late check-in', () => {
  const now = 1_700_000_000_000;
  const live = (id: string, labels: Record<string, string>, parent: string | null = 't0') => ({
    id: `t-${id}`, parent, cwd: '/repo', labels, state: 'live' as const, exitCode: null,
  });
  const plans = planAdoption([
    live('known', { [TERMINAL_LABEL_KEY]: '1' }),
    live('foreign', { 'herdr.tab': 'abc' }),
    live('legacy', { 'piher.job': 'job-1', 'piher.job.meta': '{"c":"old"}' }),
    live('stale', { [TERMINAL_LABEL_KEY]: '1', [TERMINAL_META_LABEL]: encodeTerminalMeta({ name: 'sleep', log: '', started: now - 600_000, timeout: 300, command: 'sleep', blocking: true }) }),
  ], new Set(['t-known']), now);
  assert.deepEqual(plans.map((plan) => plan.terminal.id), ['t-stale']);
  assert.equal(plans[0]!.terminal.checkInSent, true, 'a terminal already past its budget is not discovered again');
  assert.equal(plans[0]!.terminal.command, 'sleep');
});

test('a terminal from a build without metadata is still adopted with what core knows', () => {
  const now = 100_000;
  const plans = planAdoption([{
    id: 't7', parent: 't0', cwd: '/repo', labels: { [TERMINAL_LABEL_KEY]: '1' }, state: 'live', exitCode: null,
  }], new Set(), now);
  assert.equal(plans.length, 1);
  assert.equal(plans[0]!.terminal.logPath, '');
  assert.match(plans[0]!.terminal.command, /command unknown/);
  assert.equal(plans[0]!.terminal.startedAt, now);
  assert.equal(plans[0]!.terminal.handle, 'terminal@t7');
});

test('list keeps this session\'s finished terminals and leaves stopped ones, sorted newest first', () => {
  const records = [
    terminal({ id: 't1', handle: 'a@t1', delivered: true, startedAt: 1_000 }),
    terminal({ id: 't2', handle: 'b@t2', status: 'running', exitCode: null, endedAt: null, startedAt: 3_000 }),
    terminal({ id: 't3', handle: 'c@t3', status: 'stopped', delivered: true, startedAt: 2_000 }),
  ];
  assert.deepEqual(listedTerminals(records).map((entry) => entry.handle), ['b@t2', 'a@t1']);
  assert.deepEqual(listedTerminals([]), []);
});

test('list cwd: only terminals inside that directory, and never a sibling with the same prefix', () => {
  const records = [
    terminal({ id: 'h', handle: 'here@h', cwd: '/work/piher' }),
    terminal({ id: 'b', handle: 'below@b', cwd: '/work/piher/packages/ext' }),
    terminal({ id: 's', handle: 'sibling@s', cwd: '/work/piher-extra' }),
    terminal({ id: 'e', handle: 'elsewhere@e', cwd: '/work/other' }),
  ];
  assert.deepEqual(listedTerminals(records, { cwd: '/work/piher' }).map((entry) => entry.handle).sort(), ['below@b', 'here@h']);
  assert.equal(listedTerminals(records, { cwd: '/work' }).length, 4, 'the parent keeps all of them');
});

test('a list line says where a terminal ran when it is outside the session checkout', () => {
  const inside = formatTerminalListLine(terminal({ id: 't1', handle: 'build@t1', name: 'build', cwd: '/work/piher/packages/ext' }), 81_000, '/work/piher');
  assert.doesNotMatch(inside, /in \/work/, 'same checkout: no noise');
  const outside = formatTerminalListLine(terminal({ id: 't2', handle: 'deploy@t2', name: 'deploy', cwd: '/work/other' }), 81_000, '/work/piher');
  assert.match(outside, /· in \/work\/other/, 'another project says so');
});

test('terminal metadata carries its owner session and degrades when absent', () => {
  const meta = {
    name: 'build', log: '/tmp/l.log', started: 1_000, timeout: 300, command: 'make', blocking: true,
    notify: true, owner: 'sess-a',
  };
  assert.deepEqual(decodeTerminalMeta(encodeTerminalMeta(meta)), meta);
  const without = encodeTerminalMeta({ ...meta, owner: undefined });
  assert.equal(decodeTerminalMeta(without)?.owner, undefined);
});

test('ownership: owner label decides, parent lineage is the fallback, workers never belong to terminal', () => {
  const now = 100_000;
  const withOwner = (owner: string, parent: string | null, id = 't-own') => ({
    id, parent, cwd: '/repo', state: 'live' as const, exitCode: null,
    labels: {
      [TERMINAL_LABEL_KEY]: '1',
      [TERMINAL_META_LABEL]: encodeTerminalMeta({ name: 'job', log: '', started: now - 1_000, timeout: 300, command: 'make', blocking: true, owner }),
    },
  });
  // A remote terminal has no local parent: only its owner label can claim it.
  assert.equal(ownsTerminal(withOwner('sess-a', null), { parent: 't0', sessionId: 'sess-a' }), true);
  assert.equal(ownsTerminal(withOwner('sess-b', 't0'), { parent: 't0', sessionId: 'sess-a' }), false);
  const label = { [TERMINAL_LABEL_KEY]: '1', [TERMINAL_META_LABEL]: encodeTerminalMeta({ name: 'x', log: '', started: now, timeout: 300, command: 'x', blocking: true }) };
  assert.equal(ownsTerminal({ parent: 't0', labels: label }, { parent: 't0' }), true, 'older label falls back to parent');
  assert.equal(ownsTerminal({ parent: 'tOTHER', labels: label }, { parent: 't0' }), false);
  const worker = { parent: 't0', labels: { ...label, 'piher.task': 'task-1' } };
  assert.equal(ownsTerminal(worker, { parent: 't0' }), false);
});

test('adoption excludes other sessions and worker terminals, and keeps a remote one by its owner label', () => {
  const now = 100_000;
  const meta = (owner: string) => encodeTerminalMeta({ name: 'job', log: '', started: now - 1_000, timeout: 300, command: 'make', blocking: true, owner });
  const plans = planAdoption([
    { id: 't-remote', parent: null, cwd: '/repo', state: 'live', exitCode: null, labels: { [TERMINAL_LABEL_KEY]: '1', [TERMINAL_META_LABEL]: meta('sess-a') } },
    { id: 't-foreign', parent: 't0', cwd: '/repo', state: 'live', exitCode: null, labels: { [TERMINAL_LABEL_KEY]: '1', [TERMINAL_META_LABEL]: meta('sess-b') } },
    { id: 't-worker', parent: 't0', cwd: '/repo', state: 'live', exitCode: null, labels: { [TERMINAL_LABEL_KEY]: '1', 'piher.task': 'task-9', [TERMINAL_META_LABEL]: meta('sess-a') } },
  ], new Set(), now, { parent: 't0', sessionId: 'sess-a' });
  assert.deepEqual(plans.map((plan) => plan.terminal.id), ['t-remote']);
});

test('foreign listing shows only other sessions\' live piher terminals, marked read-only', () => {
  const now = 100_000;
  const meta = (owner: string, over: Record<string, unknown> = {}) => encodeTerminalMeta({ name: 'job', log: '/tmp/j.log', started: now - 2_000, timeout: 300, command: 'make', blocking: true, owner, ...over });
  const rows = planForeignTerminals([
    { id: 't-foreign', parent: 'tOTHER', cwd: '/repo', state: 'live', exitCode: null, labels: { [TERMINAL_LABEL_KEY]: '1', [TERMINAL_META_LABEL]: meta('sess-b') } },
    { id: 't-remote', parent: null, cwd: '/repo', state: 'live', exitCode: null, labels: { [TERMINAL_LABEL_KEY]: '1', [TERMINAL_META_LABEL]: meta('sess-b', { name: 'remote' }) } },
    { id: 't-finished', parent: 'tOTHER', cwd: '/repo', state: 'finished', exitCode: 0, labels: { [TERMINAL_LABEL_KEY]: '1', [TERMINAL_META_LABEL]: meta('sess-b') } },
    { id: 't-worker', parent: 'tOTHER', cwd: '/repo', state: 'live', exitCode: null, labels: { [TERMINAL_LABEL_KEY]: '1', 'piher.task': 'task-1', [TERMINAL_META_LABEL]: meta('sess-b') } },
    { id: 't-own', parent: 't0', cwd: '/repo', state: 'live', exitCode: null, labels: { [TERMINAL_LABEL_KEY]: '1', [TERMINAL_META_LABEL]: meta('sess-a') } },
    { id: 't-plain', parent: null, cwd: '/repo', state: 'live', exitCode: null, labels: {} },
  ], new Set(), { parent: 't0', sessionId: 'sess-a' }, now);
  assert.deepEqual(rows.map((row) => row.id), ['t-foreign', 't-remote']);
  assert.match(formatForeignTerminalListLine(rows[0]!, now, '/repo'), /^\[otra sesión\] job@t-foreign · running/);
});
