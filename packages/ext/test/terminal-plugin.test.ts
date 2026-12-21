/** terminal plugin at the plugin seam: run/read/status/list/kill/help, placement, adoption and check-in. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import {
  TERMINAL_LABEL_KEY,
  TERMINAL_META_LABEL,
  TERMINAL_NOTICE_CUSTOM_TYPE,
  encodeTerminalMeta,
} from '../src/terminal-core.ts';
import type { RunOptions, TerminalInfo, WorkerWatch } from '../src/core-client.ts';
import { fire, mountTerminal, runTerminal, runTerminalRejects, terminalInfo, withCleanup, type FakePi } from './test-utils.ts';

async function waitFor(cond: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A watch whose change is triggered by the test, like an event arriving from core. */
function controlledWatch(current: () => readonly TerminalInfo[]): { watch: WorkerWatch; bump(): void } {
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

test('refusals: bad handles, ambiguous run input, unknown actions, and help carries the manual', withCleanup(async () => {
  const { pi, root } = await mountTerminal({
    client: { placementLabels: async () => ({}), watchChildren: () => controlledWatch(() => []).watch },
  });
  try {
    assert.match(await runTerminalRejects(pi, { action: 'read', terminal: 'ghost' }), /^unknown terminal "ghost" \(see action list\)$/);
    assert.match(await runTerminalRejects(pi, { action: 'run', command: 'echo hi', argv: ['echo', 'hi'] }), /exactly one of command .* or argv/);
    assert.match(await runTerminalRejects(pi, { action: 'run' }), /exactly one of command .* or argv/);
    assert.match(await runTerminalRejects(pi, { action: 'zap' }), /unknown action "zap" \(valid: run, read, status, list, kill, help\)/);
    const help = await runTerminal(pi, { action: 'help' });
    const manual = help.content.map((block) => block.text).join('\n');
    for (const word of ['run', 'read', 'status', 'list', 'kill', 'help', 'command', 'argv', 'name', 'cwd', 'env', 'labels', 'timeout_s', 'blocking', 'terminal', 'mode', 'lines', 'grep']) {
      assert.match(manual, new RegExp(`\\b${word}\\b`), `manual names ${word}`);
    }
  } finally {
    await root.fiber.dispose();
  }
}));
