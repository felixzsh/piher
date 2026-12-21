/** terminal plugin at the plugin seam: run/read/status/list/kill/help, placement, adoption and check-in. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  TERMINAL_LABEL_KEY,
  TERMINAL_META_LABEL,
  TERMINAL_NOTICE_CUSTOM_TYPE,
  encodeTerminalMeta,
} from '../src/terminal-core.ts';
import { CoreError, type RunOptions, type TerminalInfo, type WaitOutcome, type WorkerWatch } from '../src/core-client.ts';
import { createNoticeService } from '../src/notice-service.ts';
import { fakeCore, fakePi, fire, mountTerminal, runTerminal, runTerminalRejects, terminalInfo, withCleanup, type FakePi } from './test-utils.ts';

async function waitFor(cond: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A watch whose change is triggered by the test, like an event arriving from core. */
function controlledWatch(current: () => readonly TerminalInfo[]): { watch: WorkerWatch; bump(): void; waiting(): number } {
  let version = 0;
  const waiters = new Set<() => void>();
  return {
    watch: {
      connected: true,
      ready: async () => true,
      get: (id) => current().find((terminal) => terminal.id === id),
      list: () => [...current()],
      version: () => version,
      changed: async (_id, since) => {
        if (version > since) return true;
        await new Promise<void>((resolve) => { waiters.add(resolve); });
        return true;
      },
      close: () => {},
    },
    bump() {
      version += 1;
      for (const resolve of waiters) resolve();
      waiters.clear();
    },
    waiting: () => waiters.size,
  };
}

function noticeMessages(pi: FakePi): Array<{ content: string; details: Record<string, unknown> }> {
  return pi.sent
    .filter((entry) => entry.msg.customType === TERMINAL_NOTICE_CUSTOM_TYPE)
    .map((entry) => ({
      content: String(entry.msg.content ?? ''),
      details: (entry.msg.details ?? {}) as Record<string, unknown>,
    }));
}

test('run exits 3: one notice with exit code and last lines, read returns the slice, list shows the handle, status reports', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const captured: RunOptions[] = [];
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        captured.push(opts);
        const info = terminalInfo({
          id: 't9',
          name: opts.name ?? null,
          cwd: opts.cwd ?? '/repo',
          labels: { ...opts.labels },
          parent: 't0',
        });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
      setLabels: async (labels, terminalId) => {
        const target = terminals.find((terminal) => terminal.id === terminalId);
        if (!target) return;
        for (const [key, value] of Object.entries(labels)) {
          if (value === null) delete target.labels[key];
          else target.labels[key] = value;
        }
      },
    },
  });
  try {
    const started = await runTerminal(pi, { action: 'run', command: 'echo one; echo two; exit 3', name: 'fail', cwd: '/repo' });
    const startedText = started.content.map((block) => block.text).join('\n');
    assert.match(startedText, /fail@t9/);
    assert.equal((started.details as { handle?: string }).handle, 'fail@t9');
    const logPath = (started.details as { logPath: string }).logPath;
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.labels![TERMINAL_LABEL_KEY] !== undefined, true, 'the terminal carries its ownership label');
    assert.equal(captured[0]!.labels![TERMINAL_META_LABEL] !== undefined, true, 'and the metadata a reload adopts');

    await writeFile(logPath, 'one\ntwo\nerror line\n');
    terminals[0] = { ...terminals[0]!, state: 'finished', exitCode: 3 };
    watchCtl.bump();
    await waitFor(() => noticeMessages(pi).length > 0);

    const notices = noticeMessages(pi);
    assert.equal(notices.length, 1, 'exactly one exit notice');
    assert.match(notices[0]!.content, /exited with code 3/);
    assert.match(notices[0]!.content, /Last output:\none\ntwo\nerror line/);
    assert.match(notices[0]!.content, /Full output: /);
    assert.equal(notices[0]!.details.exitCode, 3);

    const read = await runTerminal(pi, { action: 'read', terminal: 'fail@t9', mode: 'tail', lines: 2 });
    const readText = read.content.map((block) => block.text).join('\n');
    assert.match(readText, /2\/3 matching lines/);
    assert.match(readText, /two\nerror line/);

    const list = await runTerminal(pi, { action: 'list' });
    const listText = list.content.map((block) => block.text).join('\n');
    assert.match(listText, /fail@t9 · exited with code 3 · fail · /);

    const status = await runTerminal(pi, { action: 'status', terminal: 'fail' });
    const statusText = status.content.map((block) => block.text).join('\n');
    assert.match(statusText, /state: exited with code 3/);
    assert.match(statusText, /pane: t9/);
    assert.match(statusText, /Last output:\none\ntwo\nerror line/);
  } finally {
    await root.fiber.dispose();
  }
}));

test('kill ends the process tree, notifies nothing and leaves the list', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const killed: string[] = [];
  const removed: string[] = [];
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: 't10', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
      kill: async (id) => { killed.push(id); },
      remove: async (id) => { removed.push(id); },
    },
  });
  try {
    await runTerminal(pi, { action: 'run', command: 'sleep 30', name: 'sleeper', cwd: '/repo' });
    const killedRes = await runTerminal(pi, { action: 'kill', terminal: 'sleeper@t10' });
    const killedText = killedRes.content.map((block) => block.text).join('\n');
    assert.match(killedText, /stopped sleeper@t10/);
    assert.deepEqual(killed, ['t10']);
    assert.deepEqual(removed, ['t10']);
    assert.equal(noticeMessages(pi).length, 0, 'a killed terminal never notifies');
    const list = await runTerminal(pi, { action: 'list' });
    assert.doesNotMatch(list.content.map((block) => block.text).join('\n'), /sleeper@t10/);
  } finally {
    await root.fiber.dispose();
  }
}));

test('finished terminals stay listed and addressable past the fifth delivery', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  let nextId = 0;
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({
          id: `t${++nextId}`,
          cwd: opts.cwd ?? '/repo',
          labels: { ...opts.labels },
          parent: 't0',
        });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
    },
  });
  try {
    const handles: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const started = await runTerminal(pi, { action: 'run', command: `echo out-${i}`, name: `term-${i}`, cwd: '/repo' });
      handles.push(String(started.details?.handle));
      const logPath = String(started.details?.logPath);
      await writeFile(logPath, `out-${i}\n`);
      terminals[terminals.length - 1] = { ...terminals[terminals.length - 1]!, state: 'finished', exitCode: 0 };
      watchCtl.bump();
      await waitFor(() => noticeMessages(pi).length === i + 1);
    }
    const list = await runTerminal(pi, { action: 'list' });
    const listText = list.content.map((block) => block.text).join('\n');
    assert.match(listText, new RegExp(handles[0]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the oldest finished terminal is still listed');
    assert.match(listText, new RegExp(handles[5]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    const read = await runTerminal(pi, { action: 'read', terminal: handles[0]!, mode: 'tail', lines: 10 });
    assert.match(read.content.map((block) => block.text).join('\n'), /out-0/);
    const status = await runTerminal(pi, { action: 'status', terminal: handles[0]! });
    assert.match(status.content.map((block) => block.text).join('\n'), /exited with code 0/);
  } finally {
    await root.fiber.dispose();
  }
}));

test('a failed kill leaves the terminal running and retryable', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const killed: string[] = [];
  let attempts = 0;
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: 't14', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
      kill: async (id) => {
        attempts += 1;
        if (attempts === 1) throw new Error('core refused');
        killed.push(id);
      },
      remove: async () => {},
    },
  });
  try {
    await runTerminal(pi, { action: 'run', command: 'sleep 30', name: 'guarded', cwd: '/repo' });
    const refused = await runTerminalRejects(pi, { action: 'kill', terminal: 'guarded@t14' });
    assert.match(refused, /kill failed .*core refused/);
    assert.deepEqual(killed, [], 'core did not accept the kill');
    const status = await runTerminal(pi, { action: 'status', terminal: 'guarded@t14' });
    assert.match(status.content.map((block) => block.text).join('\n'), /state: running/);
    const list = await runTerminal(pi, { action: 'list' });
    assert.match(list.content.map((block) => block.text).join('\n'), /guarded@t14 · running/);
    const retried = await runTerminal(pi, { action: 'kill', terminal: 'guarded@t14' });
    assert.match(retried.content.map((block) => block.text).join('\n'), /stopped guarded@t14/);
    assert.deepEqual(killed, ['t14']);
    assert.equal(noticeMessages(pi).length, 0);
  } finally {
    await root.fiber.dispose();
  }
}));

test('a check-in is a glance that leaves the run alive', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: 't11', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
    },
    deps: { policy: { minTimeoutS: 0 } },
  });
  try {
    await runTerminal(pi, { action: 'run', command: 'sleep 30', name: 'slow', timeout_s: 0, cwd: '/repo' });
    await waitFor(() => noticeMessages(pi).length > 0);
    const notices = noticeMessages(pi);
    assert.equal(notices.length, 1);
    assert.match(notices[0]!.content, /was still running after/);
    assert.match(notices[0]!.content, /It was NOT stopped and needs no retry\./);
    assert.equal(notices[0]!.details.checkIn, true);
    assert.equal(
      pi.sent.filter((entry) => entry.msg.customType === TERMINAL_NOTICE_CUSTOM_TYPE).at(-1)?.opts?.triggerTurn,
      false,
      'a check-in never wakes the master',
    );
    const status = await runTerminal(pi, { action: 'status', terminal: 'slow@t11' });
    assert.match(status.content.map((block) => block.text).join('\n'), /state: running/);
    const list = await runTerminal(pi, { action: 'list' });
    assert.match(list.content.map((block) => block.text).join('\n'), /slow@t11 · running · slow/);
  } finally {
    await root.fiber.dispose();
  }
}));

test('placement: a cwd inside a space carries its labels; a cwd in no space opens no pane and still runs', withCleanup(async () => {
  let labelsInSpace: Record<string, string> | null = null;
  const inSpace = await mountTerminal({
    client: {
      placementLabels: async () => ({ 'herdr.space': 'sp-master', 'herdr.tab': 'tb-master' }),
      listTerminals: async () => [
        terminalInfo({ id: 't0', cwd: '/repo', labels: { 'herdr.space': 'sp-repo', 'herdr.tab': 'tb-existing' } }),
      ],
      run: async (opts) => {
        labelsInSpace = { ...(opts.labels ?? {}) };
        return terminalInfo({ id: 't12', cwd: opts.cwd ?? '/repo', labels: { ...(opts.labels ?? {}) } });
      },
      getTerminal: async () => null,
      watchChildren: () => controlledWatch(() => []).watch,
    },
    deps: {
      appSpaces: {
        list: async () => [{ id: 'sp-repo', tabs: [{ id: 'tb-first', terminals: ['t0'] }] }],
      },
    },
  });
  try {
    await runTerminal(inSpace.pi, { action: 'run', command: 'echo hi', name: 'placed', cwd: '/repo/sub' });
    assert.equal(labelsInSpace!['herdr.space'], 'sp-repo', 'the directory names the space');
    assert.equal(labelsInSpace!['herdr.tab'], 'tb-existing', 'joins the tab a sibling already sits in');
  } finally {
    await inSpace.root.fiber.dispose();
  }

  let labelsOutside: Record<string, string> | null = null;
  let ran = false;
  const noSpace = await mountTerminal({
    client: {
      placementLabels: async () => ({ 'herdr.space': 'sp-master', 'herdr.tab': 'tb-master' }),
      listTerminals: async () => [terminalInfo({ id: 't0', cwd: '/elsewhere' })],
      run: async (opts) => {
        ran = true;
        labelsOutside = { ...(opts.labels ?? {}) };
        return terminalInfo({ id: 't13', cwd: opts.cwd ?? '/nowhere', labels: { ...(opts.labels ?? {}) } });
      },
      getTerminal: async () => null,
      watchChildren: () => controlledWatch(() => []).watch,
    },
  });
  try {
    const result = await runTerminal(noSpace.pi, { action: 'run', command: 'echo hi', name: 'unplaced', cwd: '/nowhere' });
    assert.equal(ran, true, 'a cwd in no space still runs');
    assert.equal(labelsOutside!['herdr.space'], undefined, 'no space placement');
    assert.equal(labelsOutside!['herdr.tab'], undefined, 'and no tab placement either');
    assert.match(result.content.map((block) => block.text).join('\n'), /unplaced@t13/);
  } finally {
    await noSpace.root.fiber.dispose();
  }
}));

test('adoption: a live terminal is listed and watched, a finished one reports its exit code, foreign and old labels are ignored', withCleanup(async () => {
  const now = Date.now();
  const live = terminalInfo({
    id: 't20',
    parent: 't0',
    cwd: '/repo',
    labels: {
      [TERMINAL_LABEL_KEY]: '1',
      [TERMINAL_META_LABEL]: encodeTerminalMeta({ name: 'build', log: '/tmp/t.log', started: now - 1_000, timeout: 300, command: 'cargo build', blocking: true }),
    },
  });
  const watchCtl = controlledWatch(() => [live]);
  const liveCalls: Array<Record<string, unknown> | undefined> = [];
  const adopted = await mountTerminal({
    client: {
      listTerminals: async (opts) => { liveCalls.push(opts); return opts?.all ? [live] : []; },
      getTerminal: async (id) => (id === 't20' ? live : null),
      watchChildren: () => watchCtl.watch,
    },
  });
  try {
    await fire(adopted.pi, 'session_start', {}, {});
    assert.deepEqual(liveCalls, [{ all: true }], 'adoption asks core for finished terminals too');
    assert.equal(noticeMessages(adopted.pi).length, 0, 'a running terminal says nothing on mount');
    const list = await runTerminal(adopted.pi, { action: 'list' });
    assert.match(list.content.map((block) => block.text).join('\n'), /build@t20 · running · build/);
  } finally {
    await adopted.root.fiber.dispose();
  }

  const cleared: Array<{ labels: Record<string, string | null>; terminal: string | undefined }> = [];
  const finished = terminalInfo({
    id: 't21',
    parent: 't0',
    cwd: '/repo',
    state: 'finished',
    exitCode: 101,
    labels: {
      [TERMINAL_LABEL_KEY]: '1',
      [TERMINAL_META_LABEL]: encodeTerminalMeta({ name: 'tests', log: '/tmp/t.log', started: now - 1_000, timeout: 300, command: 'npm test', blocking: true }),
    },
  });
  const finishedCalls: Array<Record<string, unknown> | undefined> = [];
  const delivered = await mountTerminal({
    client: {
      listTerminals: async (opts) => { finishedCalls.push(opts); return opts?.all ? [finished] : []; },
      getTerminal: async (id) => (id === 't21' ? finished : null),
      setLabels: async (labels, terminal) => { cleared.push({ labels, terminal }); },
      watchChildren: () => controlledWatch(() => [finished]).watch,
    },
  });
  try {
    await fire(delivered.pi, 'session_start', {}, {});
    await fire(delivered.pi, 'session_start', {}, {});
    assert.ok(finishedCalls.length > 0);
    assert.ok(finishedCalls.every((opts) => opts?.all === true), 'every adoption read asks for finished terminals too');
    const notices = noticeMessages(delivered.pi);
    assert.equal(notices.length, 1, 'an owed exit notice is delivered once');
    assert.match(notices[0]!.content, /exited with code 101/);
    assert.equal(notices[0]!.details.handle, 'tests@t21');
    assert.deepEqual(cleared.map((entry) => entry.terminal), ['t21'], 'the pane label is cleared on the pane itself');
  } finally {
    await delivered.root.fiber.dispose();
  }

  const foreign = terminalInfo({
    id: 't22',
    parent: 'tOTHER',
    cwd: '/repo',
    labels: {
      [TERMINAL_LABEL_KEY]: '1',
      [TERMINAL_META_LABEL]: encodeTerminalMeta({ name: 'other', log: '', started: now, timeout: 300, command: 'x', blocking: true }),
    },
  });
  const legacy = terminalInfo({ id: 't23', parent: 't0', cwd: '/repo', labels: { 'piher.job': 'job-1', 'piher.job.meta': '{"c":"old"}' } });
  const isolated = await mountTerminal({
    client: {
      listTerminals: async () => [foreign, legacy],
      getTerminal: async () => null,
      watchChildren: () => controlledWatch(() => []).watch,
    },
  });
  try {
    await fire(isolated.pi, 'session_start', {}, {});
    assert.equal(noticeMessages(isolated.pi).length, 0);
    const list = await runTerminal(isolated.pi, { action: 'list' });
    assert.match(list.content.map((block) => block.text).join('\n'), /No terminals/);
  } finally {
    await isolated.root.fiber.dispose();
  }
}));

test('send reports delivery from the core result: started proves it, a paste with no turn is unproven', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const sends: Array<{ id: string; text: string; opts?: { force?: boolean; if?: 'idle' | 'working' } }> = [];
  const keyed: Array<{ id: string; keys: string[] }> = [];
  const answers = [
    { started: true, status: 'working', turn: 1 },
    { started: null, status: 'idle', turn: 0 },
    { started: true, status: 'working', turn: 2 },
  ];
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: 't16', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
      send: async (id, text, opts) => {
        sends.push({ id, text, ...(opts !== undefined ? { opts } : {}) });
        return answers.shift()!;
      },
      keys: async (id, keys) => { keyed.push({ id, keys: [...keys] }); },
    },
  });
  try {
    await runTerminal(pi, { action: 'run', command: 'sleep 30', name: 'chat', cwd: '/repo' });
    const proven = await runTerminal(pi, { action: 'send', terminal: 'chat@t16', text: 'hello' });
    const provenText = proven.content.map((block) => block.text).join('\n');
    assert.match(provenText, /turn began/);
    assert.equal(proven.details?.delivered, true);
    assert.equal(proven.details?.started, true);
    assert.equal(sends[0]?.id, 't16');
    assert.equal(sends[0]?.text, 'hello');
    assert.equal(sends[0]?.opts?.if, undefined);

    const unproven = await runTerminal(pi, { action: 'send', terminal: 'chat@t16', text: 'again', if: 'idle' });
    const unprovenText = unproven.content.map((block) => block.text).join('\n');
    assert.match(unprovenText, /unproven/i);
    assert.doesNotMatch(unprovenText, /turn began/i);
    assert.equal(unproven.details?.delivered, false);
    assert.equal(unproven.details?.started, null);
    assert.equal(sends[1]?.opts?.if, 'idle');

    assert.match(await runTerminalRejects(pi, { action: 'send', terminal: 'chat@t16', text: '   ' }), /text .*empty|empty .*text/i);

    const enterFalse = await runTerminal(pi, { action: 'send', terminal: 'chat@t16', text: 'abc', enter: false });
    assert.match(enterFalse.content.map((block) => block.text).join('\n'), /unproven/i);
    assert.equal(sends.length, 2, 'enter false types the text without submitting it');
    assert.deepEqual(keyed, [{ id: 't16', keys: ['a', 'b', 'c'] }]);

    const guarded = await runTerminal(pi, { action: 'send', terminal: 'chat@t16', text: 'go', if: 'working' });
    assert.equal(sends[2]?.opts?.if, 'working');
    assert.equal(guarded.details?.delivered, true);
  } finally {
    await root.fiber.dispose();
  }
}));

test('keys presses raw keys and interrupt reports stopped while the terminal stays alive', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const keyed: Array<{ id: string; keys: string[] }> = [];
  const interrupted: string[] = [];
  const killed: string[] = [];
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: 't17', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
      keys: async (id, keys) => { keyed.push({ id, keys: [...keys] }); },
      interrupt: async (id) => { interrupted.push(id); return 'stopped'; },
      kill: async (id) => { killed.push(id); },
    },
  });
  try {
    await runTerminal(pi, { action: 'run', command: 'sleep 30', name: 'tui', cwd: '/repo' });
    assert.match(await runTerminalRejects(pi, { action: 'keys', terminal: 'tui@t17', keys: [] }), /keys/i);
    const pressed = await runTerminal(pi, { action: 'keys', terminal: 'tui@t17', keys: ['enter', 'esc'] });
    assert.match(pressed.content.map((block) => block.text).join('\n'), /enter, esc|pressed/);
    assert.deepEqual(keyed, [{ id: 't17', keys: ['enter', 'esc'] }]);

    const stopped = await runTerminal(pi, { action: 'interrupt', terminal: 'tui@t17' });
    const stoppedText = stopped.content.map((block) => block.text).join('\n');
    assert.match(stoppedText, /stopped/);
    assert.equal(stopped.details?.outcome, 'stopped');
    assert.deepEqual(interrupted, ['t17']);
    assert.deepEqual(killed, [], 'interrupt never kills the terminal');
    const status = await runTerminal(pi, { action: 'status', terminal: 'tui@t17' });
    assert.match(status.content.map((block) => block.text).join('\n'), /state: running/);
    const list = await runTerminal(pi, { action: 'list' });
    assert.match(list.content.map((block) => block.text).join('\n'), /tui@t17 · running/);
  } finally {
    await root.fiber.dispose();
  }
}));

test('wait preserves the core outcome, message reason and unavailable detail; children do too', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const waitRequests: Array<{ terminal?: string; children?: 'any' | 'all'; output?: string; timeoutMs: number }> = [];
  const outcomes: Array<WaitOutcome & { error?: string }> = [
    { terminal: 't18', ended: true, reason: 'output', status: 'working', exitCode: null, turn: 2, from: null, children: [] },
    { terminal: 't18', ended: true, reason: 'exit', status: null, exitCode: 7, turn: 2, from: null, children: [] },
    { terminal: 't18', ended: true, reason: 'status', status: 'blocked', exitCode: null, turn: 2, from: null, children: [] },
    { terminal: 't18', ended: true, reason: 'error', status: 'error', exitCode: null, turn: 2, from: null, children: [] },
    { terminal: 't18', ended: false, reason: 'timeout', status: 'working', exitCode: null, turn: 2, from: null, children: [] },
    { terminal: 't18', ended: false, reason: 'message', status: 'working', exitCode: null, turn: 2, from: 't0', children: [] },
    {
      terminal: 't0', ended: true, reason: 'children', status: null, exitCode: null, turn: 0, from: null,
      children: [{ terminal: 't18', ended: true, reason: 'exit', status: null, exitCode: 3, turn: 1, from: null, children: [] }],
    },
    { terminal: 't18', ended: false, reason: 'unavailable', status: null, exitCode: null, turn: 0, from: null, children: [], unavailable: true, error: 'unavailable: core overloaded' },
    { terminal: null, ended: false, reason: 'unavailable', status: null, exitCode: null, turn: 0, from: null, children: [], unavailable: true, error: 'needs_target: no children to wait on' },
  ];
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: 't18', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
      waitTerminal: async (req) => {
        waitRequests.push(req);
        return outcomes.shift()!;
      },
    },
  });
  try {
    await runTerminal(pi, { action: 'run', command: 'bun dev', name: 'web', cwd: '/repo' });

    const matched = await runTerminal(pi, { action: 'wait', terminal: 'web@t18', until: 'output', output: 'READY', timeout_s: 5 });
    assert.match(matched.content.map((block) => block.text).join('\n'), /READY|matched/);
    assert.equal(matched.details?.matched, true);
    assert.equal(matched.details?.reason, 'output');
    assert.deepEqual(waitRequests[0], { terminal: 't18', output: 'READY', timeoutMs: 5_000 });

    const exited = await runTerminal(pi, { action: 'wait', terminal: 'web@t18', until: 'output', output: 'READY', timeout_s: 5 });
    const exitedText = exited.content.map((block) => block.text).join('\n');
    assert.match(exitedText, /exited with code 7/);
    assert.equal(exited.details?.reason, 'exit');
    assert.equal(exited.details?.ended, true);
    assert.equal(exited.details?.exitCode, 7);
    assert.doesNotMatch(exitedText, /unavailable|timed out|could not wait/i);

    const blocked = await runTerminal(pi, { action: 'wait', terminal: 'web@t18', until: 'output', output: 'READY', timeout_s: 5 });
    const blockedText = blocked.content.map((block) => block.text).join('\n');
    assert.equal(blocked.details?.reason, 'status');
    assert.equal(blocked.details?.status, 'blocked');
    assert.match(blockedText, /status.*blocked|blocked/);
    assert.doesNotMatch(blockedText, /unavailable|timed out|could not wait/i);

    const errored = await runTerminal(pi, { action: 'wait', terminal: 'web@t18', until: 'output', output: 'READY', timeout_s: 5 });
    const erroredText = errored.content.map((block) => block.text).join('\n');
    assert.equal(errored.details?.reason, 'error');
    assert.equal(errored.details?.status, 'error');
    assert.doesNotMatch(erroredText, /unavailable|timed out|could not wait/i);

    const timedOut = await runTerminal(pi, { action: 'wait', terminal: 'web@t18', until: 'idle', timeout_s: 5 });
    assert.match(timedOut.content.map((block) => block.text).join('\n'), /timed out|check-in/i);
    assert.equal(timedOut.details?.ended, false);
    assert.equal(timedOut.details?.reason, 'timeout');
    assert.equal(timedOut.details?.timeout, true);
    assert.equal(waitRequests[4]?.terminal, 't18');
    assert.equal(waitRequests[4]?.output, undefined);

    const messaged = await runTerminal(pi, { action: 'wait', terminal: 'web@t18', until: 'idle', timeout_s: 5 });
    const messagedText = messaged.content.map((block) => block.text).join('\n');
    assert.match(messagedText, /message/);
    assert.match(messagedText, /t0/);
    assert.doesNotMatch(messagedText, /timed out|check-in|could not wait/i);
    assert.equal(messaged.details?.reason, 'message');
    assert.equal(messaged.details?.ended, false);
    assert.equal(messaged.details?.timeout, false);
    assert.equal(messaged.details?.from, 't0');

    const children = await runTerminal(pi, { action: 'wait', children: 'any', timeout_s: 5 });
    assert.equal(waitRequests[6]?.children, 'any');
    assert.equal(waitRequests[6]?.terminal, undefined);
    assert.equal(waitRequests[6]?.output, undefined);
    assert.equal(children.details?.reason, 'children');
    assert.match(children.content.map((block) => block.text).join('\n'), /t18|children/i);

    assert.match(await runTerminalRejects(pi, { action: 'wait', terminal: 'web@t18', until: 'idle', timeout_s: 5 }), /core overloaded/);
    assert.match(await runTerminalRejects(pi, { action: 'wait', children: 'any', timeout_s: 5 }), /no children to wait on/);

    assert.match(await runTerminalRejects(pi, { action: 'wait', terminal: 'web@t18', until: 'output' }), /output/i);
    assert.match(await runTerminalRejects(pi, { action: 'wait' }), /terminal|children/i);
  } finally {
    await root.fiber.dispose();
  }
}));

test('wait until exit wakes on the exit event and returns the exit code', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: 't19', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
    },
  });
  try {
    await runTerminal(pi, { action: 'run', command: 'exit 4', name: 'short', cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    const waiting = runTerminal(pi, { action: 'wait', terminal: 'short@t19', until: 'exit', timeout_s: 5 });
    await waitFor(() => watchCtl.waiting() >= 2);
    terminals[0] = { ...terminals[0]!, state: 'finished', exitCode: 4 };
    watchCtl.bump();
    const ended = await waiting;
    assert.match(ended.content.map((block) => block.text).join('\n'), /exit|ended/i);
    assert.equal(ended.details?.reason, 'exit');
    assert.equal(ended.details?.exitCode, 4);
    assert.equal(ended.details?.ended, true);
  } finally {
    await root.fiber.dispose();
  }
}));

test('a blocked status produces one notice per report and wakes even under blocking false', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: 't20', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
    },
  });
  try {
    await runTerminal(pi, { action: 'run', command: 'ask', name: 'prompt', blocking: false, cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[0] = { ...terminals[0]!, status: 'blocked', statusKind: 'question', statusMsg: 'Ship?' };
    watchCtl.bump();
    await waitFor(() => noticeMessages(pi).length >= 1);
    const notices = noticeMessages(pi);
    assert.equal(notices.length, 1, 'one notice for the blocked report');
    assert.match(notices[0]!.content, /blocked/);
    assert.match(notices[0]!.content, /Ship\?/);
    assert.match(notices[0]!.content, /action: "send"/);
    assert.match(notices[0]!.content, /action: "keys"/);
    assert.equal(notices[0]!.details.blocked, true);
    const wake = pi.sent.filter((entry) => entry.msg.customType === TERMINAL_NOTICE_CUSTOM_TYPE).at(-1);
    assert.equal(wake?.opts?.triggerTurn, true, 'a blocked program wakes even when blocking is false');

    await waitFor(() => watchCtl.waiting() >= 1);
    watchCtl.bump();
    await waitFor(() => watchCtl.waiting() >= 1);
    assert.equal(noticeMessages(pi).length, 1, 'the same blocked state is not repeated');

    terminals[0] = { ...terminals[0]!, status: 'working' };
    watchCtl.bump();
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[0] = { ...terminals[0]!, status: 'blocked', statusKind: 'question', statusMsg: 'Ship now?' };
    watchCtl.bump();
    await waitFor(() => noticeMessages(pi).length >= 2);
    assert.match(noticeMessages(pi)[1]!.content, /Ship now\?/);
  } finally {
    await root.fiber.dispose();
  }
}));

test('a blocked program is answered by send with force, and enter false refuses if', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const sends: Array<{ id: string; text: string; opts?: { force?: boolean; if?: 'idle' | 'working' } }> = [];
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: 't30', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
      send: async (id, text, opts) => {
        sends.push({ id, text, ...(opts !== undefined ? { opts } : {}) });
        const current = terminals.find((terminal) => terminal.id === id);
        if (current?.status === 'blocked' && opts?.force !== true) {
          throw new CoreError('terminal.send', 'blocked', 'the program is blocked; pass force to answer it', null);
        }
        return { started: true, status: 'working', turn: 1 };
      },
      keys: async () => { throw new Error('keys should not be reached'); },
    },
  });
  try {
    await runTerminal(pi, { action: 'run', command: 'ask', name: 'prompt', cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[0] = { ...terminals[0]!, status: 'blocked', statusKind: 'question', statusMsg: 'Continue?' };
    watchCtl.bump();
    await waitFor(() => noticeMessages(pi).length >= 1);

    const refused = await runTerminalRejects(pi, { action: 'send', terminal: 'prompt@t30', text: 'yes' });
    assert.match(refused, /blocked/);
    assert.equal(sends[0]?.opts?.force, undefined, 'a normal send is not forced');

    const answered = await runTerminal(pi, { action: 'send', terminal: 'prompt@t30', text: 'yes', force: true });
    assert.equal(answered.details?.delivered, true);
    assert.equal(sends[1]?.opts?.force, true, 'force reaches core to answer a blocked program');

    const refusedIf = await runTerminalRejects(pi, { action: 'send', terminal: 'prompt@t30', text: 'abc', enter: false, if: 'idle' });
    assert.match(refusedIf, /enter.*if|if.*enter/i);
    assert.equal(sends.length, 2, 'the refused combination sends nothing');
  } finally {
    await root.fiber.dispose();
  }
}));

test('a distinct blocked report notifies and wakes again while still blocked', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: 't31', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
    },
  });
  try {
    await runTerminal(pi, { action: 'run', command: 'ask', name: 'question', cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[0] = { ...terminals[0]!, status: 'blocked', statusKind: 'question', statusMsg: 'First?' };
    watchCtl.bump();
    await waitFor(() => noticeMessages(pi).length >= 1);

    await waitFor(() => watchCtl.waiting() >= 1);
    watchCtl.bump();
    await waitFor(() => watchCtl.waiting() >= 1);
    assert.equal(noticeMessages(pi).length, 1, 'the same blocked report stays quiet');

    terminals[0] = { ...terminals[0]!, status: 'blocked', statusKind: 'question', statusMsg: 'Second?' };
    watchCtl.bump();
    await waitFor(() => noticeMessages(pi).length >= 2, 600);
    assert.match(noticeMessages(pi)[1]!.content, /Second\?/);
    assert.equal(
      pi.sent.filter((entry) => entry.msg.customType === TERMINAL_NOTICE_CUSTOM_TYPE).at(-1)?.opts?.triggerTurn,
      true,
      'a new blocked report wakes even while blocked',
    );

    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[0] = { ...terminals[0]!, status: 'blocked', statusKind: 'permission', statusMsg: 'Second?' };
    watchCtl.bump();
    await waitFor(() => noticeMessages(pi).length >= 3, 600);
    assert.match(noticeMessages(pi)[2]!.content, /permission: Second\?/);

    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[0] = { ...terminals[0]!, status: 'working' };
    watchCtl.bump();
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[0] = { ...terminals[0]!, status: 'blocked', statusKind: 'permission', statusMsg: 'Second?' };
    watchCtl.bump();
    await waitFor(() => noticeMessages(pi).length >= 4, 600);
  } finally {
    await root.fiber.dispose();
  }
}));

test('observation is event-driven: watch wakes do not probe or poll the core', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  let getCalls = 0;
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: 't32', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => {
        getCalls += 1;
        return terminals.find((terminal) => terminal.id === id) ?? null;
      },
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
    },
  });
  try {
    await runTerminal(pi, { action: 'run', command: 'ask', name: 'snap', cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    const before = getCalls;
    terminals[0] = { ...terminals[0]!, status: 'blocked', statusKind: 'question', statusMsg: 'Ready?' };
    watchCtl.bump();
    await waitFor(() => noticeMessages(pi).length >= 1);
    assert.equal(getCalls, before, 'the wake reads the watch snapshot, not a fresh probe');
  } finally {
    await root.fiber.dispose();
  }
}));

test('a watch park timeout re-observes the snapshot without probing the core', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  let getCalls = 0;
  let parkCalls = 0;
  const watch: WorkerWatch = {
    connected: true,
    ready: async () => true,
    get: (id) => terminals.find((terminal) => terminal.id === id),
    list: () => [...terminals],
    version: () => 0,
    changed: async () => {
      parkCalls += 1;
      if (parkCalls === 1) return false;
      await new Promise<void>(() => {});
      return true;
    },
    close: () => {},
  };
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: 't33', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => {
        getCalls += 1;
        return terminals.find((terminal) => terminal.id === id) ?? null;
      },
      listTerminals: async () => [...terminals],
      watchChildren: () => watch,
    },
  });
  try {
    await runTerminal(pi, { action: 'run', command: 'sleep 30', name: 'parked', cwd: '/repo' });
    await waitFor(() => parkCalls >= 2);
    assert.equal(getCalls, 0, 'no core probe on a watch wake or park timeout');
  } finally {
    await root.fiber.dispose();
  }
}));

test('an event arriving during a fallback probe is not lost', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  let connected = false;
  let version = 0;
  const waiters = new Set<() => void>();
  const wake = (): void => {
    version += 1;
    for (const resolve of waiters) resolve();
    waiters.clear();
  };
  let firstProbe = true;
  const watch: WorkerWatch = {
    get connected() { return connected; },
    ready: async () => true,
    get: (id) => (connected ? terminals.find((terminal) => terminal.id === id) : undefined),
    list: () => (connected ? [...terminals] : []),
    version: () => version,
    changed: async (_id, since) => {
      if (version > since) return true;
      await new Promise<void>((resolve) => { waiters.add(resolve); });
      return true;
    },
    close: () => {},
  };
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: 't34', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => {
        if (firstProbe) {
          firstProbe = false;
          const before = terminalInfo({ id: 't34', cwd: '/repo', labels: { ...terminals[0]?.labels }, parent: 't0' });
          connected = true;
          terminals[0] = { ...terminals[0]!, status: 'blocked', statusKind: 'question', statusMsg: 'Raced?' };
          wake();
          return before;
        }
        return terminals.find((terminal) => terminal.id === id) ?? null;
      },
      listTerminals: async () => [...terminals],
      watchChildren: () => watch,
    },
  });
  try {
    await runTerminal(pi, { action: 'run', command: 'ask', name: 'raced', cwd: '/repo' });
    await waitFor(() => noticeMessages(pi).length >= 1, 600);
    assert.match(noticeMessages(pi)[0]!.content, /Raced\?/);
  } finally {
    await root.fiber.dispose();
  }
}));

test('read mode screen returns the screen and reports incompleteness for a working full-screen program', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const reads: Array<{ id: string; lines?: number }> = [];
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: 't21', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
      read: async (id, opts) => {
        reads.push({ id, ...(opts?.lines !== undefined ? { lines: opts.lines } : {}) });
        return { text: 'HOME\n$ vim', complete: false, how: 'screen', why: 'working' };
      },
    },
  });
  try {
    await runTerminal(pi, { action: 'run', command: 'vim', name: 'editor', cwd: '/repo' });
    const read = await runTerminal(pi, { action: 'read', terminal: 'editor@t21', mode: 'screen', lines: 40 });
    const text = read.content.map((block) => block.text).join('\n');
    assert.match(text, /incomplete/i);
    assert.match(text, /working/);
    assert.match(text, /HOME\n\$ vim/);
    assert.equal(read.details?.complete, false);
    assert.equal(read.details?.mode, 'screen');
    assert.deepEqual(reads, [{ id: 't21', lines: 40 }]);
  } finally {
    await root.fiber.dispose();
  }
}));

test('refusals: bad handles, ambiguous run input, unknown actions, and help carries the manual', withCleanup(async () => {
  const { pi, root } = await mountTerminal({
    client: { placementLabels: async () => ({}), watchChildren: () => controlledWatch(() => []).watch },
  });
  try {
    assert.match(await runTerminalRejects(pi, { action: 'read', terminal: 'ghost' }), /^unknown terminal "ghost" \(see action list\)$/);
    assert.match(await runTerminalRejects(pi, { action: 'run', command: 'echo hi', argv: ['echo', 'hi'] }), /exactly one of command .* or argv/);
    assert.match(await runTerminalRejects(pi, { action: 'run' }), /exactly one of command .* or argv/);
    assert.match(await runTerminalRejects(pi, { action: 'zap' }), /unknown action "zap" \(valid: run, send, keys, read, wait, interrupt, exec, file, put, status, list, kill, rm, help\)/);
    assert.match(await runTerminalRejects(pi, { action: 'wait' }), /terminal|children/i);
    assert.match(await runTerminalRejects(pi, { action: 'wait', until: 'later' }), /until|terminal|children/i);
    const help = await runTerminal(pi, { action: 'help' });
    const manual = help.content.map((block) => block.text).join('\n');
    for (const word of ['run', 'send', 'keys', 'read', 'wait', 'interrupt', 'exec', 'file', 'put', 'status', 'list', 'kill', 'rm', 'all', 'help', 'command', 'argv', 'name', 'cwd', 'env', 'labels', 'timeout_s', 'blocking', 'terminal', 'mode', 'lines', 'grep', 'text', 'enter', 'if', 'force', 'until', 'output', 'children', 'machine', 'op', 'path', 'offset', 'limit', 'data', 'edits']) {
      assert.match(manual, new RegExp(`\\b${word}\\b`), `manual names ${word}`);
    }
  } finally {
    await root.fiber.dispose();
  }
}));

test('machine run addresses the terminal machine/t7 and resolves it by its remote address', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const runs: RunOptions[] = [];
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        runs.push(opts);
        const info = terminalInfo({
          id: 'rohan/t7',
          name: opts.name ?? null,
          cwd: opts.cwd ?? '/repo',
          labels: { ...opts.labels },
          parent: 't0',
        });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
    },
  });
  try {
    const started = await runTerminal(pi, { action: 'run', command: 'echo hi', name: 'probe', machine: 'rohan', cwd: '/repo' });
    const text = started.content.map((block) => block.text).join('\n');
    assert.equal(runs[0]!.on, 'rohan');
    assert.equal(started.details?.handle, 'probe@rohan/t7');
    assert.match(text, /probe@rohan\/t7 started/);
    assert.match(text, /rohan\/t7/);
    const status = await runTerminal(pi, { action: 'status', terminal: 'rohan/t7' });
    const statusText = status.content.map((block) => block.text).join('\n');
    assert.match(statusText, /terminal: probe@rohan\/t7/);
    assert.match(statusText, /machine: rohan/);
  } finally {
    await root.fiber.dispose();
  }
}));

test('an unknown machine is refused naming hc machine ls', withCleanup(async () => {
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      watchChildren: () => controlledWatch(() => []).watch,
      run: async () => {
        throw new CoreError('terminal.run', 'machine_unknown', 'unknown machine "ghost"', 'machines: rohan');
      },
      machineExec: async () => {
        throw new CoreError('machine.exec', 'machine_unknown', 'unknown machine "ghost"', 'machines: rohan');
      },
    },
  });
  try {
    const runErr = await runTerminalRejects(pi, { action: 'run', command: 'echo hi', machine: 'ghost' });
    assert.match(runErr, /unknown machine "ghost"/);
    assert.match(runErr, /hc machine ls/);
    const execErr = await runTerminalRejects(pi, { action: 'exec', argv: ['echo', 'hi'], machine: 'ghost' });
    assert.match(execErr, /unknown machine "ghost"/);
    assert.match(execErr, /hc machine ls/);
  } finally {
    await root.fiber.dispose();
  }
}));

test('a remote run omits cwd and local environment unless the caller passes them', withCleanup(async (cleanup) => {
  cleanup.env().set('PIHER_TEST_SECRET', 'local-secret');
  const runs: RunOptions[] = [];
  const terminals: TerminalInfo[] = [];
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        runs.push(opts);
        const id = opts.on === 'rohan' ? 'rohan/t7' : `t${runs.length + 20}`;
        const info = terminalInfo({ id, name: opts.name ?? null, cwd: opts.cwd ?? '/remote/home', labels: { ...opts.labels } });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => controlledWatch(() => terminals).watch,
    },
  });
  try {
    const remote = await runTerminal(
      pi,
      { action: 'run', command: 'echo hi', name: 'nocwd', machine: 'rohan' },
      '/session/cwd',
    );
    assert.equal(runs[0]!.cwd, undefined, 'remote run leaves cwd to the machine home');
    assert.equal(runs[0]!.env, undefined, 'remote run sends no local environment');
    const status = await runTerminal(pi, { action: 'status', terminal: String(remote.details?.handle) });
    assert.match(status.content[0]!.text, /cwd: \/remote\/home/, 'the record takes cwd from the core result');
    await runTerminal(pi, { action: 'run', command: 'echo hi', name: 'withenv', machine: 'rohan', env: { PUBLIC: '1' } });
    assert.deepEqual(runs[1]!.env, { PUBLIC: '1' });
    assert.equal(JSON.stringify(runs[1]!.env ?? {}).includes('local-secret'), false);
    assert.equal(JSON.stringify(runs[1]!.env ?? {}).includes('PATH'), false);
    await runTerminal(pi, { action: 'run', command: 'echo hi', name: 'local' }, '/session/cwd');
    assert.equal(runs[2]!.cwd, '/session/cwd', 'local run keeps the session cwd default');
    assert.equal(runs[2]!.on, undefined);
  } finally {
    await root.fiber.dispose();
  }
}));

test('a remote run writes its log under the remote home and reads it bounded through remote files', withCleanup(async () => {
  const lines = Array.from({ length: 600 }, (_, i) => `line-${i + 1}`);
  const body = `${lines.join('\n')}\n`;
  const runs: RunOptions[] = [];
  const fileReads: Array<{ on: string; path: string; offset?: number; limit?: number }> = [];
  let screenReads = 0;
  const { pi, root } = await mountTerminal({
    deps: { logDir: '/local/piher-logs' },
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        runs.push(opts);
        return terminalInfo({
          id: 'rohan/t7', name: opts.name ?? null, cwd: '/remote/home', labels: { ...opts.labels }, parent: 't0',
        });
      },
      watchChildren: () => controlledWatch(() => []).watch,
      read: async () => {
        screenReads += 1;
        return { text: 'screen-fallback', complete: true };
      },
      fileRead: async (opts) => {
        fileReads.push(opts);
        const all = body.replace(/\n$/, '').split('\n');
        const from = opts.offset ?? 1;
        const slice = all.slice(from - 1, opts.limit === undefined ? undefined : from - 1 + opts.limit);
        return {
          text: slice.length === 0 ? '' : `${slice.join('\n')}\n`,
          first: slice.length === 0 ? 0 : from,
          last: slice.length === 0 ? 0 : from + slice.length - 1,
          lines: all.length,
        };
      },
    },
  });
  try {
    const started = await runTerminal(pi, { action: 'run', command: 'echo hi', name: 'remotelog', machine: 'rohan' });
    const logPath = String(started.details?.logPath);
    assert.match(logPath, /^\.piher-terminals\//);
    assert.doesNotMatch(logPath, /\/local\/piher-logs/);
    assert.doesNotMatch(runs[0]!.argv!.join(' '), /\/local\/piher-logs/);
    assert.match(runs[0]!.argv!.join(' '), /\$HOME/);
    const handle = String(started.details?.handle);
    const tail = await runTerminal(pi, { action: 'read', terminal: handle, mode: 'tail', lines: 5 });
    const tailText = tail.content[0]!.text;
    assert.match(tailText, /line-600/);
    assert.match(tailText, /line-596/);
    assert.doesNotMatch(tailText, /line-1\n/);
    assert.equal(tail.details?.shown, 5);
    assert.equal(tail.details?.total, 600);
    const head = await runTerminal(pi, { action: 'read', terminal: handle, mode: 'head', lines: 3 });
    assert.match(head.content[0]!.text, /line-1\n/);
    assert.doesNotMatch(head.content[0]!.text, /line-600/);
    const grep = await runTerminal(pi, { action: 'read', terminal: handle, mode: 'tail', lines: 10, grep: 'line-450' });
    assert.match(grep.content[0]!.text, /line-450/);
    assert.equal(grep.details?.shown, 1);
    const bounded = await runTerminal(pi, { action: 'read', terminal: handle, mode: 'head', lines: 500 });
    assert.equal(bounded.details?.shown, 400);
    assert.match(bounded.content[0]!.text, /line-400\b/);
    assert.doesNotMatch(bounded.content[0]!.text, /line-401\b/);
    assert.equal(screenReads, 0, 'remote log reads never fall back to screen text');
    assert.ok(fileReads.length > 0);
    assert.ok(fileReads.every((opts) => opts.on === 'rohan' && opts.path === logPath));
  } finally {
    await root.fiber.dispose();
  }
}));

test('exec returns stdout and exit code without creating a terminal', withCleanup(async () => {
  const calls: unknown[] = [];
  let ranTerminal = false;
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      watchChildren: () => controlledWatch(() => []).watch,
      run: async () => {
        ranTerminal = true;
        return terminalInfo();
      },
      machineExec: async (opts) => {
        calls.push(opts);
        return { stdout: 'hello\n', stderr: 'warn\n', code: 7, signal: null, truncated: false, timedOut: false, ms: 12 };
      },
    },
  });
  try {
    const result = await runTerminal(pi, {
      action: 'exec',
      argv: ['sh', '-c', 'echo hello'],
      machine: 'rohan',
      cwd: '/repo',
      env: { A: '1' },
      timeout_s: 30,
    });
    const text = result.content.map((block) => block.text).join('\n');
    assert.match(text, /hello/);
    assert.match(text, /exit code 7/);
    assert.equal(result.details?.exitCode, 7);
    assert.equal(result.details?.stdout, 'hello\n');
    assert.equal(result.details?.stderr, 'warn\n');
    assert.deepEqual(calls[0], {
      on: 'rohan', argv: ['sh', '-c', 'echo hello'], cwd: '/repo', env: { A: '1' }, timeout: 30,
    });
    assert.equal(ranTerminal, false, 'exec creates no terminal');
    const emptyArg = await runTerminal(pi, {
      action: 'exec', argv: ['git', 'commit', '-m', ''], machine: 'rohan', cwd: '/repo',
    });
    assert.equal(emptyArg.details?.exitCode, 7);
    assert.deepEqual((calls[1] as { argv?: string[] }).argv, ['git', 'commit', '-m', '']);
    const emptyList = await runTerminalRejects(pi, { action: 'exec', argv: [], machine: 'rohan' });
    assert.match(emptyList, /non-empty argv/);
    const localErr = await runTerminalRejects(pi, { action: 'exec', argv: ['echo', 'hi'] });
    assert.match(localErr, /bash/);
    assert.equal(calls.length, 2, 'a local exec and an empty argv never reach the core');
  } finally {
    await root.fiber.dispose();
  }
}));

test('file round-trips write/read/edit on a machine and an absent old text writes nothing', withCleanup(async () => {
  const files = new Map<string, string>();
  const key = (opts: { on: string; path: string; cwd?: string }) => `${opts.on}:${opts.cwd ?? ''}:${opts.path}`;
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      watchChildren: () => controlledWatch(() => []).watch,
      fileRead: async (opts) => {
        const body = files.get(key(opts)) ?? '';
        const all = body === '' ? [] : body.replace(/\n$/, '').split('\n');
        const from = opts.offset ?? 1;
        const slice = all.slice(from - 1, opts.limit === undefined ? undefined : from - 1 + opts.limit);
        return {
          text: slice.length === 0 ? '' : `${slice.join('\n')}\n`,
          first: slice.length === 0 ? 0 : from,
          last: slice.length === 0 ? 0 : from + slice.length - 1,
          lines: all.length,
        };
      },
      fileWrite: async (opts) => {
        files.set(key(opts), opts.data);
        return { path: opts.path, bytes: Buffer.byteLength(opts.data) };
      },
      fileEdit: async (opts) => {
        const before = files.get(key(opts)) ?? '';
        let next = before;
        for (const edit of opts.edits) {
          const count = before.split(edit.old).length - 1;
          if (edit.old === '' || count !== 1) {
            throw new CoreError('file.edit', 'conflict', `old text not found once: ${edit.old}`, '');
          }
          next = next.replace(edit.old, edit.new);
        }
        files.set(key(opts), next);
        return { path: opts.path, bytes: Buffer.byteLength(next) };
      },
    },
  });
  try {
    const written = await runTerminal(pi, {
      action: 'file', op: 'write', machine: 'rohan', cwd: '/w', path: 'notes.txt', data: 'alpha\nbeta\n',
    });
    assert.match(written.content[0]!.text, /wrote 11 bytes to notes\.txt on rohan/);
    assert.equal(files.get('rohan:/w:notes.txt'), 'alpha\nbeta\n');
    const read = await runTerminal(pi, { action: 'file', op: 'read', machine: 'rohan', cwd: '/w', path: 'notes.txt' });
    assert.equal(read.content.map((block) => block.text).join(''), 'alpha\nbeta\n');
    assert.equal(read.details?.lines, 2);
    await runTerminal(pi, {
      action: 'file', op: 'edit', machine: 'rohan', cwd: '/w', path: 'notes.txt', edits: [{ old: 'beta', new: 'gamma' }],
    });
    const edited = await runTerminal(pi, { action: 'file', op: 'read', machine: 'rohan', cwd: '/w', path: 'notes.txt' });
    assert.equal(edited.content.map((block) => block.text).join(''), 'alpha\ngamma\n');
    const refused = await runTerminalRejects(pi, {
      action: 'file', op: 'edit', machine: 'rohan', cwd: '/w', path: 'notes.txt', edits: [{ old: 'absent', new: 'x' }],
    });
    assert.match(refused, /old text not found once/);
    assert.equal(files.get('rohan:/w:notes.txt'), 'alpha\ngamma\n', 'absent old text writes nothing');
    const offsetErr = await runTerminalRejects(pi, {
      action: 'file', op: 'read', machine: 'rohan', cwd: '/w', path: 'notes.txt', offset: 0,
    });
    assert.match(offsetErr, /offset/);
    assert.match(offsetErr, /1/);
    for (const op of ['read', 'write', 'edit'] as const) {
      const params = op === 'read'
        ? { action: 'file', op, path: 'x' }
        : op === 'write'
          ? { action: 'file', op, path: 'x', data: 'd' }
          : { action: 'file', op, path: 'x', edits: [{ old: 'a', new: 'b' }] };
      const err = await runTerminalRejects(pi, params);
      assert.match(err, /read/);
      assert.match(err, /write/);
      assert.match(err, /edit/);
    }
  } finally {
    await root.fiber.dispose();
  }
}));

test('put sends a local file to a terminal on a machine and reports where it landed', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('put');
  const local = resolve(dir.path, 'upload.txt');
  await writeFile(local, 'payload\n');
  const putCalls: Array<{ terminal: string; name: string; data: string }> = [];
  const terminals: TerminalInfo[] = [];
  let nextLocal = 8;
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const id = opts.on === 'rohan' ? 'rohan/t7' : `t${nextLocal++}`;
        const info = terminalInfo({ id, name: opts.name ?? null, cwd: opts.cwd ?? '/repo', labels: { ...opts.labels } });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => controlledWatch(() => []).watch,
      putFile: async (terminal, name, data) => {
        putCalls.push({ terminal, name, data: data.toString('utf8') });
        return { path: `/remote/drop/${name}`, bytes: data.length };
      },
    },
  });
  try {
    const remoteRun = await runTerminal(pi, { action: 'run', command: 'sleep 1', name: 'bag', machine: 'rohan', cwd: '/repo' });
    const sent = await runTerminal(pi, { action: 'put', terminal: String(remoteRun.details?.handle), path: local });
    assert.match(sent.content[0]!.text, /\/remote\/drop\/upload\.txt/);
    assert.equal(sent.details?.path, '/remote/drop/upload.txt');
    assert.equal(sent.details?.bytes, 8);
    assert.deepEqual(putCalls, [{ terminal: 'rohan/t7', name: 'upload.txt', data: 'payload\n' }]);
    const localRun = await runTerminal(pi, { action: 'run', command: 'sleep 1', name: 'here', cwd: '/repo' });
    const refused = await runTerminalRejects(pi, { action: 'put', terminal: String(localRun.details?.handle), path: local });
    assert.match(refused, /local terminal/i);
    assert.equal(putCalls.length, 1, 'a local terminal never reaches the core');
  } finally {
    await root.fiber.dispose();
  }
}));

test('an unread exit notice is re-delivered once after a reload and never duplicated', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('terminal-ledger');
  const session = 'sess-reload-1';
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const cleared: string[] = [];
  const client = {
    placementLabels: async () => ({}),
    run: async (opts: RunOptions) => {
      const info = terminalInfo({ id: 't40', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
      terminals.push(info);
      return info;
    },
    getTerminal: async (id: string) => terminals.find((terminal) => terminal.id === id) ?? null,
    listTerminals: async () => [...terminals],
    watchChildren: () => watchCtl.watch,
    setLabels: async (labels: Record<string, string | null>, terminalId?: string) => {
      if (labels[TERMINAL_LABEL_KEY] === null) cleared.push(terminalId ?? '');
      const target = terminals.find((terminal) => terminal.id === terminalId);
      if (!target) return;
      for (const [key, value] of Object.entries(labels)) {
        if (value === null) delete target.labels[key];
        else target.labels[key] = value;
      }
    },
  };
  const deps = { getSessionId: () => session, getCwd: () => dir.path };
  const firstPi = fakePi();
  const refuse = (): never => { throw new Error('host refused the notice'); };
  firstPi.sendMessage = refuse;
  firstPi.sendUserMessage = refuse;
  const first = await mountTerminal({ pi: firstPi, client, deps });
  try {
    await runTerminal(firstPi, { action: 'run', command: 'exit 3', name: 'durable', cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[0] = { ...terminals[0]!, state: 'finished', exitCode: 3 };
    watchCtl.bump();
    await waitFor(() => cleared.length === 1);
    assert.equal(firstPi.sent.length, 0, 'nothing was accepted before the reload');
  } finally {
    await first.root.fiber.dispose();
  }

  const secondPi = fakePi();
  const second = await mountTerminal({ pi: secondPi, client, deps });
  try {
    await fire(secondPi, 'session_start', {}, { cwd: dir.path });
    await waitFor(() => noticeMessages(secondPi).length === 1);
    const notices = noticeMessages(secondPi);
    assert.match(notices[0]!.content, /exited with code 3/);
    assert.equal(notices[0]!.details.handle, 'durable@t40');
  } finally {
    await second.root.fiber.dispose();
  }

  const thirdPi = fakePi();
  const third = await mountTerminal({ pi: thirdPi, client, deps });
  try {
    await fire(thirdPi, 'session_start', {}, { cwd: dir.path });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(noticeMessages(thirdPi).length, 0, 'an accepted notice is not delivered again');
  } finally {
    await third.root.fiber.dispose();
  }
}));

test('a notice left unread across a compaction arrives once after the cut', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('terminal-compact');
  const session = 'sess-compact-1';
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const cleared: string[] = [];
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: 't41', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
      setLabels: async (labels, terminalId) => {
        if (labels[TERMINAL_LABEL_KEY] === null) cleared.push(terminalId ?? '');
      },
    },
    deps: { getSessionId: () => session, getCwd: () => dir.path },
  });
  try {
    await fire(pi, 'session_before_compact', { reason: 'manual' }, {});
    await runTerminal(pi, { action: 'run', command: 'echo compacted', name: 'held', cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[0] = { ...terminals[0]!, state: 'finished', exitCode: 0 };
    watchCtl.bump();
    await waitFor(() => cleared.length === 1);
    assert.equal(noticeMessages(pi).length, 0, 'nothing lands inside the span being summarized');

    await fire(pi, 'session_compact', { reason: 'manual' }, {});
    await waitFor(() => noticeMessages(pi).length === 1);
    assert.match(noticeMessages(pi)[0]!.content, /exited with code 0/);

    await fire(pi, 'session_compact_failed', { reason: 'manual' }, {});
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(noticeMessages(pi).length, 1, 'the same notice is not repeated');
  } finally {
    await root.fiber.dispose();
  }
}));

test('blocking false stores the exit notice silently while a failed run still wakes', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  let nextId = 50;
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: `t${nextId++}`, cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
    },
  });
  try {
    await runTerminal(pi, { action: 'run', command: 'echo ok', name: 'quiet', blocking: false, cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[0] = { ...terminals[0]!, state: 'finished', exitCode: 0 };
    watchCtl.bump();
    await waitFor(() => noticeMessages(pi).length === 1);
    const quiet = pi.sent.find((entry) => entry.msg.customType === TERMINAL_NOTICE_CUSTOM_TYPE);
    assert.equal(quiet?.opts?.triggerTurn, false, 'blocking false stores silently');

    await runTerminal(pi, { action: 'run', command: 'exit 2', name: 'bad', blocking: false, cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[1] = { ...terminals[1]!, state: 'finished', exitCode: 2 };
    watchCtl.bump();
    await waitFor(() => noticeMessages(pi).length === 2);
    const failed = pi.sent.filter((entry) => entry.msg.customType === TERMINAL_NOTICE_CUSTOM_TYPE).at(-1);
    assert.equal(failed?.opts?.triggerTurn, true, 'a failed run wakes regardless of blocking');
    assert.match(String(failed?.msg.content ?? ''), /exited with code 2/);

    await runTerminal(pi, { action: 'run', command: 'sleep 30', name: 'vanished', blocking: false, cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals.splice(terminals.length - 1, 1);
    watchCtl.bump();
    await waitFor(() => noticeMessages(pi).length === 3);
    const vanished = pi.sent.filter((entry) => entry.msg.customType === TERMINAL_NOTICE_CUSTOM_TYPE).at(-1);
    assert.equal(vanished?.opts?.triggerTurn, true, 'a terminal that failed to report wakes regardless of blocking');
    assert.match(String(vanished?.msg.content ?? ''), /could not start/);

    await runTerminal(pi, { action: 'run', command: 'exit unknown', name: 'code-less', blocking: false, cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[terminals.length - 1] = { ...terminals[terminals.length - 1]!, state: 'finished', exitCode: null };
    watchCtl.bump();
    await waitFor(() => noticeMessages(pi).length === 4);
    const codeLess = pi.sent.filter((entry) => entry.msg.customType === TERMINAL_NOTICE_CUSTOM_TYPE).at(-1);
    assert.equal(codeLess?.opts?.triggerTurn, true, 'a finished run without an exit code is a failure and wakes');
    assert.match(String(codeLess?.msg.content ?? ''), /finished without an exit code/);
  } finally {
    await root.fiber.dispose();
  }
}));

test('another session\'s live terminal lists only under all, marked and read-only', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('terminal-foreign');
  const now = Date.now();
  const foreign = terminalInfo({
    id: 't90',
    parent: 'tOTHER',
    cwd: '/repo',
    labels: {
      [TERMINAL_LABEL_KEY]: '1',
      [TERMINAL_META_LABEL]: encodeTerminalMeta({ name: 'other', log: '/tmp/other.log', started: now - 1_000, timeout: 300, command: 'make', blocking: true }),
    },
  });
  const worker = terminalInfo({
    id: 't91',
    parent: 't0',
    cwd: '/repo',
    labels: {
      [TERMINAL_LABEL_KEY]: '1',
      'piher.task': 'task-1',
      [TERMINAL_META_LABEL]: encodeTerminalMeta({ name: 'worker', log: '/tmp/worker.log', started: now - 1_000, timeout: 300, command: 'pi', blocking: true }),
    },
  });
  let probes = 0;
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      listTerminals: async () => [foreign, worker],
      getTerminal: async (id) => {
        probes += 1;
        return id === 't90' ? foreign : null;
      },
      watchChildren: () => controlledWatch(() => []).watch,
    },
    deps: { getSessionId: () => 'sess-A', getCwd: () => dir.path },
  });
  try {
    await fire(pi, 'session_start', {}, { cwd: dir.path });
    const plain = await runTerminal(pi, { action: 'list' });
    const plainText = plain.content.map((block) => block.text).join('\n');
    assert.match(plainText, /No terminals in this session/);
    assert.doesNotMatch(plainText, /other@t90|worker@t91/);

    const all = await runTerminal(pi, { action: 'list', all: true });
    const allText = all.content.map((block) => block.text).join('\n');
    assert.match(allText, /^\[otra sesión\] other@t90 · running/m);
    assert.doesNotMatch(allText, /worker@t91/, 'a subagent worker is never listed by terminal');

    for (const params of [
      { action: 'send', terminal: 'other@t90', text: 'hi' },
      { action: 'kill', terminal: 'other@t90' },
      { action: 'rm', terminal: 'other@t90' },
    ]) {
      const refused = await runTerminalRejects(pi, params);
      assert.match(refused, /unknown terminal "other@t90"/);
    }
    assert.equal(probes, 0, 'a foreign terminal is never adopted or probed');
  } finally {
    await root.fiber.dispose();
  }
}));

test('a removed terminal never notifies and leaves the list', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const killed: string[] = [];
  const removed: string[] = [];
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: 't60', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
      kill: async (id) => { killed.push(id); },
      remove: async (id) => { removed.push(id); },
    },
  });
  try {
    await runTerminal(pi, { action: 'run', command: 'sleep 30', name: 'gone', cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    const result = await runTerminal(pi, { action: 'rm', terminal: 'gone@t60' });
    assert.match(result.content.map((block) => block.text).join('\n'), /removed gone@t60/);
    assert.deepEqual(removed, ['t60']);
    assert.deepEqual(killed, ['t60'], 'removing a running terminal stops it first');

    terminals[0] = { ...terminals[0]!, state: 'finished', exitCode: 0 };
    watchCtl.bump();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(noticeMessages(pi).length, 0, 'a removed terminal never notifies');
    const list = await runTerminal(pi, { action: 'list' });
    assert.doesNotMatch(list.content.map((block) => block.text).join('\n'), /gone@t60/);
  } finally {
    await root.fiber.dispose();
  }
}));

test('a live terminal is adopted by its owner label after a reload and its exit notifies once', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('terminal-adopt-reload');
  const session = 'sess-live-reload';
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const client = {
    placementLabels: async () => ({}),
    run: async (opts: RunOptions) => {
      const info = terminalInfo({ id: 't42', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
      terminals.push(info);
      return info;
    },
    getTerminal: async (id: string) => terminals.find((terminal) => terminal.id === id) ?? null,
    listTerminals: async () => [...terminals],
    watchChildren: () => watchCtl.watch,
    setLabels: async (labels: Record<string, string | null>, terminalId?: string) => {
      const target = terminals.find((terminal) => terminal.id === terminalId);
      if (!target) return;
      for (const [key, value] of Object.entries(labels)) {
        if (value === null) delete target.labels[key];
        else target.labels[key] = value;
      }
    },
  };
  const deps = { getSessionId: () => session, getCwd: () => dir.path };
  const first = await mountTerminal({ client, deps });
  try {
    await runTerminal(first.pi, { action: 'run', command: 'sleep 30', name: 'kept', cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    assert.match(
      terminals[0]!.labels[TERMINAL_META_LABEL] ?? '',
      new RegExp(session),
      'the started terminal carries its owner session in the label',
    );
  } finally {
    await first.root.fiber.dispose();
  }

  const secondPi = fakePi();
  const second = await mountTerminal({ pi: secondPi, client, deps });
  try {
    await fire(secondPi, 'session_start', {}, { cwd: dir.path });
    const list = await runTerminal(secondPi, { action: 'list' });
    assert.match(list.content.map((block) => block.text).join('\n'), /kept@t42 · running/);
    await waitFor(() => watchCtl.waiting() >= 2);
    terminals[0] = { ...terminals[0]!, state: 'finished', exitCode: 0 };
    watchCtl.bump();
    await waitFor(() => noticeMessages(secondPi).length === 1);
    assert.match(noticeMessages(secondPi)[0]!.content, /exited with code 0/);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(noticeMessages(secondPi).length, 1, 'exactly one notice after the reload');
  } finally {
    await second.root.fiber.dispose();
  }
}));

test('owner labels decide ownership: a remote same-session terminal is adopted while a same-parent foreign one stays read-only', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('terminal-owner');
  const now = Date.now();
  const meta = (owner: string, name: string) => encodeTerminalMeta({
    name, log: `/tmp/${name}.log`, started: now - 1_000, timeout: 300, command: name, blocking: true, owner,
  });
  const ownRemote = terminalInfo({
    id: 'rohan/t7', parent: null, cwd: '/remote',
    labels: { [TERMINAL_LABEL_KEY]: '1', [TERMINAL_META_LABEL]: meta('sess-A', 'remote') },
  });
  const foreignSameParent = terminalInfo({
    id: 't88', parent: 't0', cwd: '/repo',
    labels: { [TERMINAL_LABEL_KEY]: '1', [TERMINAL_META_LABEL]: meta('sess-B', 'other') },
  });
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      listTerminals: async () => [ownRemote, foreignSameParent],
      getTerminal: async (id) => (id === ownRemote.id ? ownRemote : null),
      watchChildren: () => controlledWatch(() => [ownRemote]).watch,
    },
    deps: { getSessionId: () => 'sess-A', getCwd: () => dir.path },
  });
  try {
    await fire(pi, 'session_start', {}, { cwd: dir.path });
    const plain = await runTerminal(pi, { action: 'list' });
    const plainText = plain.content.map((block) => block.text).join('\n');
    assert.match(plainText, /remote@rohan\/t7 · running/, 'the owner label adopts a remote terminal with no parent');
    assert.doesNotMatch(plainText, /other@t88/, 'another session\'s terminal at the same parent is not listed');
    const all = await runTerminal(pi, { action: 'list', all: true });
    const allText = all.content.map((block) => block.text).join('\n');
    assert.match(allText, /remote@rohan\/t7/);
    assert.match(allText, /^\[otra sesión\] other@t88 · running/m);
  } finally {
    await root.fiber.dispose();
  }
}));

test('blocked dedupe is stable across reload while blocked and still notifies a later report', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('terminal-blocked-reload');
  const session = 'sess-blocked-reload';
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const client = {
    placementLabels: async () => ({}),
    run: async (opts: RunOptions) => {
      const info = terminalInfo({ id: 't70', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
      terminals.push(info);
      return info;
    },
    getTerminal: async (id: string) => terminals.find((terminal) => terminal.id === id) ?? null,
    listTerminals: async () => [...terminals],
    watchChildren: () => watchCtl.watch,
  };
  const deps = { getSessionId: () => session, getCwd: () => dir.path };
  const piA = fakePi();
  const first = await mountTerminal({ pi: piA, client, deps });
  try {
    await runTerminal(piA, { action: 'run', command: 'ask', name: 'asker', cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[0] = { ...terminals[0]!, status: 'blocked', statusKind: 'question', statusMsg: 'First?' };
    watchCtl.bump();
    await waitFor(() => noticeMessages(piA).length === 1);
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[0] = { ...terminals[0]!, status: 'blocked', statusKind: 'question', statusMsg: 'Second?' };
    watchCtl.bump();
    await waitFor(() => noticeMessages(piA).length === 2);
  } finally {
    await first.root.fiber.dispose();
  }

  const piB = fakePi();
  const second = await mountTerminal({ pi: piB, client, deps });
  try {
    await fire(piB, 'session_start', {}, { cwd: dir.path });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(noticeMessages(piB).length, 0, 'a reload while blocked does not duplicate the report');
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[0] = { ...terminals[0]!, status: 'blocked', statusKind: 'question', statusMsg: 'First?' };
    watchCtl.bump();
    await waitFor(() => noticeMessages(piB).length === 1, 600);
    assert.match(noticeMessages(piB)[0]!.content, /First\?/);
  } finally {
    await second.root.fiber.dispose();
  }

  const piC = fakePi();
  const third = await mountTerminal({ pi: piC, client, deps });
  try {
    await fire(piC, 'session_start', {}, { cwd: dir.path });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(noticeMessages(piC).length, 0, 'the later report is also stable across a reload');
  } finally {
    await third.root.fiber.dispose();
  }
}));

test('a notice held through a failed or cancelled compaction is flushed after it', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('terminal-compact-fail');
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const cleared: string[] = [];
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      run: async (opts) => {
        const info = terminalInfo({ id: 't71', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
        terminals.push(info);
        return info;
      },
      getTerminal: async (id) => terminals.find((terminal) => terminal.id === id) ?? null,
      listTerminals: async () => [...terminals],
      watchChildren: () => watchCtl.watch,
      setLabels: async (labels, terminalId) => {
        if (labels[TERMINAL_LABEL_KEY] === null) cleared.push(terminalId ?? '');
      },
    },
    deps: { getSessionId: () => 'sess-compact-fail', getCwd: () => dir.path },
  });
  try {
    await fire(pi, 'session_before_compact', { reason: 'manual' }, {});
    await runTerminal(pi, { action: 'run', command: 'echo held', name: 'held-fail', cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[0] = { ...terminals[0]!, state: 'finished', exitCode: 0 };
    watchCtl.bump();
    await waitFor(() => cleared.length === 1);
    assert.equal(noticeMessages(pi).length, 0, 'nothing lands while compaction is in flight');
    await fire(pi, 'session_compact_failed', { reason: 'manual', aborted: true }, {});
    await waitFor(() => noticeMessages(pi).length === 1, 600);
    assert.match(noticeMessages(pi)[0]!.content, /exited with code 0/);
  } finally {
    await root.fiber.dispose();
  }
}));

test('wait children hides subagent worker panes from content and details', withCleanup(async () => {
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      listTerminals: async () => [
        terminalInfo({ id: 'tW', parent: 't0', labels: { 'piher.task': 'task-1' } }),
        terminalInfo({ id: 'tC', parent: 't0', labels: {} }),
      ],
      watchChildren: () => controlledWatch(() => []).watch,
      waitTerminal: async () => ({
        terminal: 't0',
        ended: true,
        reason: 'children',
        status: null,
        exitCode: null,
        turn: 0,
        from: null,
        children: [
          { terminal: 'tW', ended: true, reason: 'exit', status: null, exitCode: 1, turn: 1, from: null, children: [] },
          { terminal: 'tC', ended: true, reason: 'exit', status: null, exitCode: 0, turn: 1, from: null, children: [] },
        ],
      }),
    },
  });
  try {
    const result = await runTerminal(pi, { action: 'wait', children: 'any', timeout_s: 5 });
    const text = result.content.map((block) => block.text).join('\n');
    assert.doesNotMatch(text, /tW/, 'a worker pane id never leaks through terminal wait');
    assert.match(text, /- tC: exit \(exit 0\)/);
    const childResults = (result.details as { childResults?: Array<{ terminal: string | null }> }).childResults ?? [];
    assert.deepEqual(childResults.map((child) => child.terminal), ['tC']);
  } finally {
    await root.fiber.dispose();
  }
}));

test('kill clears labels before remove so a failed remove never re-notifies on reload', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('terminal-kill-labels');
  const session = 'sess-kill-labels';
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  let failRemove = true;
  const client = {
    placementLabels: async () => ({}),
    run: async (opts: RunOptions) => {
      const info = terminalInfo({ id: 't80', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
      terminals.push(info);
      return info;
    },
    getTerminal: async (id: string) => terminals.find((terminal) => terminal.id === id) ?? null,
    listTerminals: async () => [...terminals],
    watchChildren: () => watchCtl.watch,
    kill: async (id: string) => {
      const target = terminals.find((terminal) => terminal.id === id);
      if (target) {
        target.state = 'finished';
        target.exitCode = 137;
      }
    },
    setLabels: async (labels: Record<string, string | null>, terminalId?: string) => {
      const target = terminals.find((terminal) => terminal.id === terminalId);
      if (!target) return;
      for (const [key, value] of Object.entries(labels)) {
        if (value === null) delete target.labels[key];
        else target.labels[key] = value;
      }
    },
    remove: async () => {
      if (failRemove) throw new Error('core remove failed');
    },
  };
  const deps = { getSessionId: () => session, getCwd: () => dir.path };
  const firstPi = fakePi();
  const first = await mountTerminal({ pi: firstPi, client, deps });
  try {
    await runTerminal(firstPi, { action: 'run', command: 'sleep 30', name: 'doomed', cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    const rejected = await runTerminalRejects(firstPi, { action: 'kill', terminal: 'doomed@t80' });
    assert.match(rejected, /remove failed/);
    assert.equal(terminals[0]!.labels[TERMINAL_LABEL_KEY], undefined, 'the marker is cleared even when remove fails');
    assert.equal(terminals[0]!.labels[TERMINAL_META_LABEL], undefined);
    assert.equal(noticeMessages(firstPi).length, 0);
  } finally {
    await first.root.fiber.dispose();
  }
  failRemove = false;
  const secondPi = fakePi();
  const second = await mountTerminal({ pi: secondPi, client, deps });
  try {
    await fire(secondPi, 'session_start', {}, { cwd: dir.path });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(noticeMessages(secondPi).length, 0, 'the killed pane with cleared labels is not adopted');
  } finally {
    await second.root.fiber.dispose();
  }
}));

test('rm clears labels before remove so a failed remove never re-notifies on reload', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('terminal-rm-labels');
  const session = 'sess-rm-labels';
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const client = {
    placementLabels: async () => ({}),
    run: async (opts: RunOptions) => {
      const info = terminalInfo({ id: 't81', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
      terminals.push(info);
      return info;
    },
    getTerminal: async (id: string) => terminals.find((terminal) => terminal.id === id) ?? null,
    listTerminals: async () => [...terminals],
    watchChildren: () => watchCtl.watch,
    kill: async (id: string) => {
      const target = terminals.find((terminal) => terminal.id === id);
      if (target) {
        target.state = 'finished';
        target.exitCode = 137;
      }
    },
    setLabels: async (labels: Record<string, string | null>, terminalId?: string) => {
      const target = terminals.find((terminal) => terminal.id === terminalId);
      if (!target) return;
      for (const [key, value] of Object.entries(labels)) {
        if (value === null) delete target.labels[key];
        else target.labels[key] = value;
      }
    },
    remove: async () => { throw new Error('core remove failed'); },
  };
  const deps = { getSessionId: () => session, getCwd: () => dir.path };
  const firstPi = fakePi();
  const first = await mountTerminal({ pi: firstPi, client, deps });
  try {
    await runTerminal(firstPi, { action: 'run', command: 'sleep 30', name: 'doomed-rm', cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    const rejected = await runTerminalRejects(firstPi, { action: 'rm', terminal: 'doomed-rm@t81' });
    assert.match(rejected, /rm failed/);
    assert.equal(terminals[0]!.labels[TERMINAL_LABEL_KEY], undefined, 'rm clears the marker before remove');
    assert.equal(noticeMessages(firstPi).length, 0);
  } finally {
    await first.root.fiber.dispose();
  }
  const secondPi = fakePi();
  const second = await mountTerminal({ pi: secondPi, client, deps });
  try {
    await fire(secondPi, 'session_start', {}, { cwd: dir.path });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(noticeMessages(secondPi).length, 0, 'the removed pane with cleared labels is not adopted');
  } finally {
    await second.root.fiber.dispose();
  }
}));

test('wait children never puts worker panes in the wait condition', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const childrenWaits: Array<'any' | 'all'> = [];
  const worker = terminalInfo({
    id: 'tW', parent: 't0', cwd: '/repo', state: 'live', status: 'working',
    labels: { 'piher.task': 'task-1' },
  });
  const owned = terminalInfo({ id: 'tC', parent: 't0', cwd: '/repo', state: 'live', status: 'idle', labels: {} });
  terminals.push(worker, owned);
  const workerOutcome: WaitOutcome = {
    terminal: 'tW', ended: true, reason: 'exit', status: null, exitCode: 1, turn: 1, from: null, children: [],
  };
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      listTerminals: async () => terminals.map((terminal) => ({ ...terminal, labels: { ...terminal.labels } })),
      watchChildren: () => watchCtl.watch,
      waitTerminal: async (req) => {
        if (req.children) {
          childrenWaits.push(req.children);
          return {
            terminal: 't0', ended: true, reason: 'children', status: null, exitCode: null, turn: 0, from: null,
            children: [workerOutcome],
          };
        }
        return {
          terminal: req.terminal ?? null, ended: false, reason: 'timeout', status: 'working',
          exitCode: null, turn: 0, from: null, children: [],
        };
      },
    },
  });
  try {
    const all = await runTerminal(pi, { action: 'wait', children: 'all', timeout_s: 5 });
    assert.deepEqual(childrenWaits, [], 'the core children wait is not used while a worker child exists');
    assert.equal(all.details?.ended, true, 'the owned idle child means all are stopped');
    const allText = all.content.map((block) => block.text).join('\n');
    assert.doesNotMatch(allText, /tW/);
    assert.match(allText, /- tC: status/);
    const allChildren = (all.details as { childResults?: Array<{ terminal: string | null }> }).childResults ?? [];
    assert.deepEqual(allChildren.map((child) => child.terminal), ['tC']);
  } finally {
    await root.fiber.dispose();
  }
}));

test('wait children any resolves on an owned child change, not a worker exit', withCleanup(async () => {
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  let childrenWaitCalls = 0;
  const worker = terminalInfo({
    id: 'tW', parent: 't0', cwd: '/repo', state: 'live', status: 'working',
    labels: { 'piher.task': 'task-1' },
  });
  const owned = terminalInfo({ id: 'tC', parent: 't0', cwd: '/repo', state: 'live', status: 'working', labels: {} });
  terminals.push(worker, owned);
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      listTerminals: async () => terminals.map((terminal) => ({ ...terminal, labels: { ...terminal.labels } })),
      watchChildren: () => watchCtl.watch,
      waitTerminal: async (req) => {
        if (req.children) {
          childrenWaitCalls += 1;
          return {
            terminal: 't0', ended: true, reason: 'children', status: null, exitCode: null, turn: 0, from: null,
            children: [{ terminal: 'tW', ended: true, reason: 'exit', status: null, exitCode: 1, turn: 1, from: null, children: [] }],
          };
        }
        return {
          terminal: req.terminal ?? null, ended: false, reason: 'timeout', status: 'working',
          exitCode: null, turn: 0, from: null, children: [],
        };
      },
    },
  });
  try {
    const pending = runTerminal(pi, { action: 'wait', children: 'any', timeout_s: 5 });
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[1] = { ...terminals[1]!, state: 'finished', status: 'idle', exitCode: 0 };
    watchCtl.bump();
    const result = await pending;
    assert.equal(childrenWaitCalls, 0, 'a worker exit never satisfies children any');
    assert.equal(result.details?.ended, true);
    const text = result.content.map((block) => block.text).join('\n');
    assert.match(text, /- tC: exit \(exit 0\)/);
    assert.doesNotMatch(text, /tW/);
    const childResults = (result.details as { childResults?: Array<{ terminal: string | null }> }).childResults ?? [];
    assert.deepEqual(childResults.map((child) => child.terminal), ['tC']);
  } finally {
    await root.fiber.dispose();
  }
}));

test('wait children refuses when child listing fails instead of returning unfiltered workers', withCleanup(async () => {
  const { pi, root } = await mountTerminal({
    client: {
      placementLabels: async () => ({}),
      listTerminals: async () => { throw new Error('list failed'); },
      watchChildren: () => controlledWatch(() => []).watch,
      waitTerminal: async () => ({
        terminal: 't0', ended: true, reason: 'children', status: null, exitCode: null, turn: 0, from: null,
        children: [{ terminal: 'tW', ended: true, reason: 'exit', status: null, exitCode: 1, turn: 1, from: null, children: [] }],
      }),
    },
  });
  try {
    const rejected = await runTerminalRejects(pi, { action: 'wait', children: 'any', timeout_s: 5 });
    assert.match(rejected, /could not list children/i);
    assert.doesNotMatch(rejected, /tW/);
  } finally {
    await root.fiber.dispose();
  }
}));

test('rm with a failed remove cancels an unread notice so replay does not deliver it', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('terminal-rm-cancel');
  const session = 'sess-rm-cancel';
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const client = {
    placementLabels: async () => ({}),
    run: async (opts: RunOptions) => {
      const info = terminalInfo({ id: 't82', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
      terminals.push(info);
      return info;
    },
    getTerminal: async (id: string) => terminals.find((terminal) => terminal.id === id) ?? null,
    listTerminals: async () => [...terminals],
    watchChildren: () => watchCtl.watch,
    setLabels: async (labels: Record<string, string | null>, terminalId?: string) => {
      const target = terminals.find((terminal) => terminal.id === terminalId);
      if (!target) return;
      for (const [key, value] of Object.entries(labels)) {
        if (value === null) delete target.labels[key];
        else target.labels[key] = value;
      }
    },
    remove: async () => { throw new Error('core remove failed'); },
  };
  const deps = { getSessionId: () => session, getCwd: () => dir.path };
  const firstPi = fakePi();
  const refuse = (): never => { throw new Error('host refused'); };
  firstPi.sendMessage = refuse;
  firstPi.sendUserMessage = refuse;
  const first = await mountTerminal({ pi: firstPi, client, deps });
  try {
    await runTerminal(firstPi, { action: 'run', command: 'exit 0', name: 'unread', cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[0] = { ...terminals[0]!, state: 'finished', exitCode: 0 };
    watchCtl.bump();
    await waitFor(() => terminals[0]!.labels[TERMINAL_LABEL_KEY] === undefined);
    const rejected = await runTerminalRejects(firstPi, { action: 'rm', terminal: 'unread@t82' });
    assert.match(rejected, /rm failed/);
  } finally {
    await first.root.fiber.dispose();
  }
  const secondPi = fakePi();
  const second = await mountTerminal({ pi: secondPi, client, deps });
  try {
    await fire(secondPi, 'session_start', {}, { cwd: dir.path });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(noticeMessages(secondPi).length, 0, 'the cancelled notice is not replayed after reload');
  } finally {
    await second.root.fiber.dispose();
  }
}));

test('a kill whose label clear fails reports it and is never adopted after reload', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('terminal-kill-clear-fail');
  const session = 'sess-kill-clear-fail';
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const client = {
    placementLabels: async () => ({}),
    run: async (opts: RunOptions) => {
      const info = terminalInfo({ id: 't83', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
      terminals.push(info);
      return info;
    },
    getTerminal: async (id: string) => terminals.find((terminal) => terminal.id === id) ?? null,
    listTerminals: async () => [...terminals],
    watchChildren: () => watchCtl.watch,
    kill: async (id: string) => {
      const target = terminals.find((terminal) => terminal.id === id);
      if (target) {
        target.state = 'finished';
        target.exitCode = 137;
      }
    },
    setLabels: async () => { throw new Error('label clear refused'); },
    remove: async () => {},
  };
  const deps = { getSessionId: () => session, getCwd: () => dir.path };
  const firstPi = fakePi();
  const first = await mountTerminal({ pi: firstPi, client, deps });
  try {
    await runTerminal(firstPi, { action: 'run', command: 'sleep 30', name: 'stuck', cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    const rejected = await runTerminalRejects(firstPi, { action: 'kill', terminal: 'stuck@t83' });
    assert.match(rejected, /kill failed/);
    assert.match(rejected, /label|ownership/i);
    assert.equal(terminals[0]!.labels[TERMINAL_LABEL_KEY], '1', 'the labels really stayed on the pane');
  } finally {
    await first.root.fiber.dispose();
  }
  const secondPi = fakePi();
  const second = await mountTerminal({ pi: secondPi, client, deps });
  try {
    await fire(secondPi, 'session_start', {}, { cwd: dir.path });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(noticeMessages(secondPi).length, 0, 'durable cancellation prevents an exit notice');
    const list = await runTerminal(secondPi, { action: 'list' });
    assert.doesNotMatch(list.content.map((block) => block.text).join('\n'), /stuck@t83/);
  } finally {
    await second.root.fiber.dispose();
  }
}));

test('an rm whose label clear fails reports it and is never adopted after reload', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('terminal-rm-clear-fail');
  const session = 'sess-rm-clear-fail';
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const client = {
    placementLabels: async () => ({}),
    run: async (opts: RunOptions) => {
      const info = terminalInfo({ id: 't84', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
      terminals.push(info);
      return info;
    },
    getTerminal: async (id: string) => terminals.find((terminal) => terminal.id === id) ?? null,
    listTerminals: async () => [...terminals],
    watchChildren: () => watchCtl.watch,
    kill: async (id: string) => {
      const target = terminals.find((terminal) => terminal.id === id);
      if (target) {
        target.state = 'finished';
        target.exitCode = 137;
      }
    },
    setLabels: async () => { throw new Error('label clear refused'); },
    remove: async () => {},
  };
  const deps = { getSessionId: () => session, getCwd: () => dir.path };
  const firstPi = fakePi();
  const first = await mountTerminal({ pi: firstPi, client, deps });
  try {
    await runTerminal(firstPi, { action: 'run', command: 'sleep 30', name: 'stuck-rm', cwd: '/repo' });
    await waitFor(() => watchCtl.waiting() >= 1);
    const rejected = await runTerminalRejects(firstPi, { action: 'rm', terminal: 'stuck-rm@t84' });
    assert.match(rejected, /rm failed/);
    assert.match(rejected, /label|ownership/i);
    assert.equal(terminals[0]!.labels[TERMINAL_LABEL_KEY], '1', 'the labels really stayed on the pane');
  } finally {
    await first.root.fiber.dispose();
  }
  const secondPi = fakePi();
  const second = await mountTerminal({ pi: secondPi, client, deps });
  try {
    await fire(secondPi, 'session_start', {}, { cwd: dir.path });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(noticeMessages(secondPi).length, 0, 'durable cancellation prevents an exit notice');
    const list = await runTerminal(secondPi, { action: 'list' });
    assert.doesNotMatch(list.content.map((block) => block.text).join('\n'), /stuck-rm@t84/);
  } finally {
    await second.root.fiber.dispose();
  }
}));

test('run keep forwards keep and a kept terminal with surviving labels is adopted after reload', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('terminal-keep-flag');
  const session = 'sess-keep-flag';
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const captured: RunOptions[] = [];
  const client = {
    placementLabels: async () => ({}),
    run: async (opts: RunOptions) => {
      captured.push(opts);
      const info = terminalInfo({ id: 't43', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
      terminals.push(info);
      return info;
    },
    getTerminal: async (id: string) => terminals.find((terminal) => terminal.id === id) ?? null,
    listTerminals: async () => [...terminals],
    watchChildren: () => watchCtl.watch,
    setLabels: async (labels: Record<string, string | null>, terminalId?: string) => {
      const target = terminals.find((terminal) => terminal.id === terminalId);
      if (!target) return;
      for (const [key, value] of Object.entries(labels)) {
        if (value === null) delete target.labels[key];
        else target.labels[key] = value;
      }
    },
  };
  const deps = { getSessionId: () => session, getCwd: () => dir.path };
  const first = await mountTerminal({ client, deps });
  let logPath = '';
  try {
    const started = await runTerminal(first.pi, {
      action: 'run', command: 'sleep 30', name: 'kept-flag', keep: true, cwd: '/repo',
    });
    logPath = String((started.details as { logPath?: string }).logPath ?? '');
    assert.equal(captured[0]!.keep, true, 'run forwards keep to core');
    assert.equal(captured[0]!.rm, undefined, 'keep does not turn on rm');
    assert.equal(terminals[0]!.labels[TERMINAL_LABEL_KEY], '1');
    assert.ok(terminals[0]!.labels[TERMINAL_META_LABEL], 'the labels survive for adoption');
    await waitFor(() => watchCtl.waiting() >= 1);
  } finally {
    await first.root.fiber.dispose();
  }

  const secondPi = fakePi();
  const second = await mountTerminal({ pi: secondPi, client, deps });
  try {
    await fire(secondPi, 'session_start', {}, { cwd: dir.path });
    const list = await runTerminal(secondPi, { action: 'list' });
    assert.match(list.content.map((block) => block.text).join('\n'), /kept-flag@t43 · running/);
    await waitFor(() => watchCtl.waiting() >= 2);
    await writeFile(logPath, 'kept work done\n');
    terminals[0] = { ...terminals[0]!, state: 'finished', exitCode: 0 };
    watchCtl.bump();
    await waitFor(() => noticeMessages(secondPi).length === 1);
    assert.match(noticeMessages(secondPi)[0]!.content, /exited with code 0/);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(noticeMessages(secondPi).length, 1, 'the kept terminal notifies once after reload');
  } finally {
    await second.root.fiber.dispose();
  }
}));

test('run rm forwards rm and leaves no live terminal while its log path still reads', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('terminal-rm-flag');
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  const captured: RunOptions[] = [];
  const client = {
    placementLabels: async () => ({}),
    run: async (opts: RunOptions) => {
      captured.push(opts);
      const info = terminalInfo({ id: 't44', cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0' });
      terminals.push(info);
      return info;
    },
    getTerminal: async (id: string) => terminals.find((terminal) => terminal.id === id) ?? null,
    listTerminals: async () => [...terminals],
    watchChildren: () => watchCtl.watch,
    setLabels: async (labels: Record<string, string | null>, terminalId?: string) => {
      const target = terminals.find((terminal) => terminal.id === terminalId);
      if (!target) return;
      for (const [key, value] of Object.entries(labels)) {
        if (value === null) delete target.labels[key];
        else target.labels[key] = value;
      }
    },
  };
  const pi = fakePi();
  const { root } = await mountTerminal({ pi, client, deps: { getCwd: () => dir.path } });
  try {
    const started = await runTerminal(pi, {
      action: 'run', command: 'echo rm', name: 'ephemeral', rm: true, cwd: '/repo',
    });
    const logPath = String((started.details as { logPath?: string }).logPath ?? '');
    assert.equal(captured[0]!.rm, true, 'run forwards rm to core');
    assert.equal(captured[0]!.keep, undefined, 'rm does not turn on keep');
    await writeFile(logPath, 'ephemeral output\n');
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[0] = { ...terminals[0]!, state: 'finished', exitCode: 0 };
    watchCtl.bump();
    await waitFor(() => noticeMessages(pi).length === 1);
    // Core removes the pane right after exit (its rm flag); the log path stays permanent.
    terminals.splice(0, 1);
    watchCtl.bump();
    assert.equal(terminals.filter((terminal) => terminal.state === 'live').length, 0, 'no live terminal remains');
    const read = await runTerminal(pi, { action: 'read', terminal: 'ephemeral@t44', mode: 'tail', lines: 10 });
    assert.match(read.content.map((block) => block.text).join('\n'), /ephemeral output/);
  } finally {
    await root.fiber.dispose();
  }
}));

test('notify false writes no ledger fact and sends no notice while blocking false records silently', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('terminal-notify');
  const session = 'sess-notify';
  const terminals: TerminalInfo[] = [];
  const watchCtl = controlledWatch(() => terminals);
  let nextId = 100;
  const client = {
    placementLabels: async () => ({}),
    run: async (opts: RunOptions) => {
      const info = terminalInfo({
        id: `t${nextId++}`, cwd: opts.cwd ?? '/repo', labels: { ...opts.labels }, parent: 't0',
      });
      terminals.push(info);
      return info;
    },
    getTerminal: async (id: string) => terminals.find((terminal) => terminal.id === id) ?? null,
    listTerminals: async () => [...terminals],
    watchChildren: () => watchCtl.watch,
    setLabels: async (labels: Record<string, string | null>, terminalId?: string) => {
      const target = terminals.find((terminal) => terminal.id === terminalId);
      if (!target) return;
      for (const [key, value] of Object.entries(labels)) {
        if (value === null) delete target.labels[key];
        else target.labels[key] = value;
      }
    },
  };
  const pi = fakePi();
  const notice = createNoticeService({
    pi,
    client: fakeCore(client),
    getSessionId: () => session,
    getCwd: () => dir.path,
    isBusy: () => false,
    cardsRendered: true,
  });
  const mounted = await mountTerminal({
    pi,
    client,
    deps: {
      notice,
      getSessionId: () => session,
      getCwd: () => dir.path,
      policy: { minTimeoutS: 0 },
    },
  });
  try {
    const started = await runTerminal(pi, {
      action: 'run', command: 'sleep 30', name: 'fire', notify: false, timeout_s: 0, cwd: '/repo',
    });
    const logPath = String((started.details as { logPath?: string }).logPath ?? '');
    await writeFile(logPath, 'fire output\n');
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[0] = { ...terminals[0]!, status: 'blocked', statusKind: 'question', statusMsg: 'Go?' };
    watchCtl.bump();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(notice.ledger.terminalEvents().length, 0, 'no ledger fact for check-in or blocked');
    assert.equal(noticeMessages(pi).length, 0, 'no notice or wake for check-in or blocked');
    assert.equal(pi.sent.length, 0, 'no wake at all');

    const list = await runTerminal(pi, { action: 'list' });
    assert.match(list.content.map((block) => block.text).join('\n'), /fire@t100 · running/);
    const status = await runTerminal(pi, { action: 'status', terminal: 'fire@t100' });
    assert.match(status.content.map((block) => block.text).join('\n'), /state: running/);
    const read = await runTerminal(pi, { action: 'read', terminal: 'fire@t100', mode: 'tail', lines: 10 });
    assert.match(read.content.map((block) => block.text).join('\n'), /fire output/);

    terminals[0] = { ...terminals[0]!, status: 'working', state: 'finished', exitCode: 0 };
    watchCtl.bump();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(notice.ledger.terminalEvents().length, 0, 'no ledger fact for exit');
    assert.equal(noticeMessages(pi).length, 0, 'no notice or wake for exit');
    assert.equal(pi.sent.length, 0, 'notify false never wakes');

    await runTerminal(pi, {
      action: 'run', command: 'echo ok', name: 'silent', blocking: false, cwd: '/repo',
    });
    await waitFor(() => watchCtl.waiting() >= 1);
    terminals[1] = { ...terminals[1]!, state: 'finished', exitCode: 0 };
    watchCtl.bump();
    await waitFor(() => notice.ledger.terminalEvents().length === 1);
    await waitFor(() => noticeMessages(pi).length === 1);
    assert.equal(notice.ledger.terminalEvents()[0]!.kind, 'exit');
    const sent = pi.sent.find((entry) => entry.msg.customType === TERMINAL_NOTICE_CUSTOM_TYPE);
    assert.equal(sent?.opts?.triggerTurn, false, 'blocking false stores silently');
  } finally {
    await mounted.root.fiber.dispose();
  }
}));

test('terminal help and the shipped skill list keep, rm and notify and never outlive', withCleanup(async () => {
  const { pi, root } = await mountTerminal();
  try {
    const help = await runTerminal(pi, { action: 'help' });
    const manual = help.content.map((block) => block.text).join('\n');
    for (const flag of ['keep', 'rm', 'notify']) {
      assert.match(manual, new RegExp(`\\b${flag}\\b`), `terminal help names ${flag}`);
    }
    assert.doesNotMatch(manual, /outlive/i, 'terminal help never exposes outlive');
    const skill = readFileSync(new URL('../skills/piher-tools/SKILL.md', import.meta.url), 'utf8');
    for (const flag of ['keep', 'rm', 'notify']) {
      assert.match(skill, new RegExp(`\\b${flag}\\b`), `the shipped skill names ${flag}`);
    }
    assert.doesNotMatch(skill, /outlive/i, 'the shipped skill never exposes outlive');
  } finally {
    await root.fiber.dispose();
  }
}));
