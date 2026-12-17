/**
 * index.ts composition root: process-mode mounting and the session lifecycle (notice buffering).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import extension from '../../src/index.ts';
import { sessionDirName, workspaceStateDir } from '../../src/storage-layout.ts';
import { repoTasksDir } from '../../src/task-store.ts';
import { WIDGET_MAX_LINES } from '../../src/tree-view.ts';
import { fakePi, fire, jsonl, runSubagent, seedTaskDocuments, transcriptMessage, withCleanup, type CleanupContext, type FakePi } from '../test-utils.ts';
import { readWorkerMarker, writeWorkerMarker } from '../../src/worker-marker.ts';

type IndexMode = 'worker' | 'core-worker' | 'delegating-worker' | 'bare' | 'master';

/**
 * Boots the real composition root on one process-mode branch. `extra` lands on top of the mode
 * baseline (`undefined` deletes), so a test names only the variables it cares about.
 */
async function mountIndex(
  cleanup: CleanupContext,
  mode: IndexMode,
  extra: Record<string, string | undefined> = {},
): Promise<FakePi> {
  const env = cleanup.env();
  // Every piher env a parent session may already carry: this suite runs inside delegated panes too,
  // where an ambient delegation/role/session would otherwise decide what the mount sees.
  for (const key of [
    'PIHER_SUBAGENT', 'PIHER_DELEGATE', 'HC_TERMINAL_SOCKET', 'HC_TERMINAL_ID',
    'PIHER_ROLE_MANIFEST', 'PIHER_ROLE_BASE', 'PIHER_DELEGATION',
    'PI_SESSION_FILE', 'PI_SESSION_ID',
  ]) {
    env.delete(key);
  }
  if (mode === 'worker' || mode === 'core-worker' || mode === 'delegating-worker') env.set('PIHER_SUBAGENT', '1');
  // S10: the second fact rides the spawn beside the first — a child whose role declares `delegate`.
  if (mode === 'delegating-worker') env.set('PIHER_DELEGATE', '1');
  if (mode === 'master' || mode === 'core-worker' || mode === 'delegating-worker') {
    env.set('HC_TERMINAL_SOCKET', '/tmp/piher-test-core.sock');
    env.set('HC_TERMINAL_ID', mode === 'master' ? 't1' : 't2');
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) env.delete(key);
    else env.set(key, value);
  }
  const pi = fakePi();
  await extension(pi as never);
  return pi;
}

/* ── mount surface per process mode ─────────────────────────────── */

test('index mount surface: worker and bare pi mount no core plugin', async (t) => {
  for (const mode of ['worker', 'bare'] as const) await t.test(mode, withCleanup(async (cleanup) => {
    const pi = await mountIndex(cleanup, mode);
    for (const tool of ['subagent', 'bg_job', 'list_agents', 'terminal_open']) assert.ok(!pi.tools.has(tool), `${mode} must not register ${tool}`);
    assert.ok(!pi.commands.has('piher-tree'), `${mode} has no delegation tree to show`);
    assert.ok(!pi.commands.has('locks'), 'write locks need a core terminal');
    assert.ok(!pi.commands.has('dashboard'), '/dashboard is gone');

    // A full session lifecycle must not throw outside a core terminal.
    const ctx = { sessionManager: { getBranch: () => [] } };
    await fire(pi, 'session_start', { reason: 'new' }, ctx);
    await fire(pi, 'turn_start');
    await fire(pi, 'tool_execution_start', { toolCallId: 'c1', toolName: 'read' });
    await fire(pi, 'tool_execution_end', { toolCallId: 'c1' });
    await fire(pi, 'agent_settled', {}, ctx);
    await fire(pi, 'session_shutdown');
  }));
});

test('index core master: mounts subagent, bg_job, three commands', withCleanup(async (cleanup) => {
  const pi = await mountIndex(cleanup, 'master');
  try {
    for (const tool of ['subagent', 'bg_job']) assert.ok(pi.tools.has(tool), `core master mounts ${tool}`);
    assert.deepEqual([...pi.commands.keys()].sort(),
      ['piher-config', 'piher-locks', 'piher-role'],
      'the master mounts exactly the three piher commands: no delegation tree');
  } finally {
    await fire(pi, 'session_shutdown');
  }
}));

/** The two facts, one process (S10/S11): a child whose role declares `delegate` mounts the master
 *  tree and keeps every worker surface it had. `core-worker` is the same env minus the second fact. */
test('index delegating child: the master tree and the worker surface at once, by declaration only', async (t) => {
  const delegation = {
    parentPaneId: 't1', parentSessionId: 'root-sess', rootSessionId: 'root-sess',
    chain: ['project-owner'], taskId: 'task-mid', description: 'own a project',
    role: 'project-owner', lifecycle: 'persistent',
  };
  for (const [mode, mayDelegate] of [['core-worker', false], ['delegating-worker', true]] as const) {
    await t.test(mode, withCleanup(async (cleanup) => {
      const agentDir = cleanup.tempDir(`piher-${mode}-agent`).path;
      const cwd = cleanup.tempDir(`piher-${mode}-cwd`).path;
      const sessionFile = join(agentDir, '2026-01-01T00-00-00-000Z_dddddddd-0000-4000-8000-000000000000.jsonl');
      await withDocCore(async (core) => {
        const pi = await mountIndex(cleanup, mode, {
          HC_TERMINAL_SOCKET: core.socketPath,
          HC_TERMINAL_ID: 't2',
          PI_CODING_AGENT_DIR: agentDir,
          PI_SESSION_FILE: sessionFile,
          PIHER_DELEGATION: JSON.stringify(delegation),
          // `project-owner` is the operator's own name for a delegating role: nothing called `lead`.
          PIHER_ROLE_MANIFEST: JSON.stringify({
            role: 'project-owner', version: '1.0.0', tools: ['bash', 'read', 'subagent'],
            permissions: { '*': 'allow' }, unknownTools: 'allow',
          }),
        });
        const ctx = { cwd, sessionManager: { getBranch: () => [], getSessionFile: () => sessionFile } };
        try {
          await fire(pi, 'session_start', { reason: 'new' }, ctx);
          // S13: a worker has the tool absent, not refused — and no master tree to refuse with.
          assert.equal(pi.tools.has('subagent'), mayDelegate, 'the mount follows the declaration');
          assert.equal(pi.tools.has('bg_job'), mayDelegate, 'and the rest of the master surface with it');

          // S11: everything a child is today survives the master mount.
          await waitFor(() => core.subscriptions.length === 1);
          assert.equal(core.subscriptions.length, 1, 'the child is steerable: its command watch is live');
          assert.equal(readWorkerMarker(sessionFile)?.delegation?.taskId, 'task-mid',
            'the child keeps its delegation identity next to its session');
          const sections: Record<string, string> = {};
          await fire(pi, 'before_agent_start', { systemPromptOptions: { sections } });
          assert.match(sections['piher-delegation'] ?? '', /master pane t1 \(session root-sess\)/,
            'the child still carries the piher-delegation section');
          assert.doesNotMatch(sections['piher-delegation'] ?? '', /You are level/,
            'one arrow is not a chain: a one-level child reads exactly as it did before depth');
        } finally {
          await fire(pi, 'session_shutdown');
        }
      });
    }));
  }
});

/* ── S13 holds at every level: the fact is the declaration, never the depth ── */

test('index mount surface: two roles deep, the second fact still decides the mount and not the depth (S13)', async (t) => {
  // This pane sits at level 3: `project-owner` spawned `tech-lead` spawned it.
  const delegation = JSON.stringify({
    parentPaneId: 't1', parentSessionId: 'root-sess', rootSessionId: 'root-sess',
    chain: ['project-owner', 'tech-lead'], taskId: 'task-deep', description: 'own a project',
    role: 'tech-lead', lifecycle: 'persistent',
  });
  const cases = [
    { what: 'a worker two levels down', delegate: false, mounts: false },
    { what: 'a delegating role two levels down', delegate: true, mounts: true },
  ];
  for (const c of cases) await t.test(c.what, withCleanup(async (cleanup) => {
    const pi = await mountIndex(cleanup, 'core-worker', {
      PIHER_DELEGATE: c.delegate ? '1' : undefined,
      PIHER_DELEGATION: delegation,
      HC_TERMINAL_ID: 't3',
      PIHER_ROLE_MANIFEST: JSON.stringify({
        role: 'tech-lead', version: '1.0.0', tools: ['read', 'subagent'],
        permissions: { '*': 'allow' }, unknownTools: 'allow',
        ...(c.delegate ? { delegate: {} } : {}),
      }),
    });
    try {
      // Absent, not refused: a worker's own process never registers the tool it may not use.
      assert.equal(pi.tools.has('subagent'), c.mounts, c.what);
      assert.equal(pi.tools.has('bg_job'), c.mounts, 'and the rest of the master surface follows it');
    } finally {
      await fire(pi, 'session_shutdown');
    }
  }));
});

/* ── the middle level's own settlement delivery (S10/S11) ──────── */

test('delegating child: its worker\'s settlement arrives in its own turn, not only in the root\'s (S10/S11)', withCleanup(async (cleanup) => {
  // The P1 seed's whole point: the middle level is a master, so the settlement its worker writes is
  // ITS delivery — buffered while it is mid-turn, handed to its own agent when that turn settles.
  const agentDir = cleanup.tempDir('piher-mid-settle-agent').path;
  const cwd = cleanup.tempDir('piher-mid-settle-cwd').path;
  mkdirSync(join(cwd, '.git'), { recursive: true });
  const sessionFile = join(agentDir, '2026-01-01T00-00-00-000Z_sess-mid.jsonl');
  // Records live under the agent dir now: seed through the same one the mount will read.
  cleanup.env().set('PI_CODING_AGENT_DIR', agentDir);
  // One worker this middle level spawned — its own row, in its own session view.
  seedTaskDocuments(sessionFile, [{ taskId: 'task-worker', paneId: 'p2', description: 'the worker it spawned', cwd }]);
  await withDocCore(async (core) => {
    core.terminals.set('p2', { state: 'live', status: 'idle', turn: 1 });
    const pi = await mountIndex(cleanup, 'delegating-worker', {
      HC_TERMINAL_SOCKET: core.socketPath,
      HC_TERMINAL_ID: 't2',
      PI_CODING_AGENT_DIR: agentDir,
      PI_SESSION_FILE: sessionFile,
      PIHER_DELEGATION: JSON.stringify({
        parentPaneId: 't1', parentSessionId: 'sess-root', rootSessionId: 'sess-root',
        chain: ['project-owner'], taskId: 'task-mid', description: 'own a project',
        role: 'project-owner', lifecycle: 'persistent',
      }),
      PIHER_ROLE_MANIFEST: JSON.stringify({
        role: 'project-owner', version: '1.0.0', tools: ['bash', 'read', 'subagent'],
        permissions: { '*': 'allow' }, unknownTools: 'allow',
      }),
    });
    const ctx = { cwd, sessionManager: { getBranch: () => [], getSessionFile: () => sessionFile } };
    const noticesOn = (): string[] => [
      ...pi.sent.map((m) => String(m.msg.content ?? '')),
      ...pi.userSent.map((m) => m.content),
    ];
    try {
      // The mount restores its own rows and arms their settlement watches: a master surface.
      await fire(pi, 'session_start', { reason: 'new' }, ctx);
      // ...and it is mid-turn: pi rejects a prompt sent now, so the settlement must wait for it.
      await fire(pi, 'turn_start');

      core.write('piher.rep.p2', {
        taskId: 'task-worker', turn: 1, stopReason: 'stop', session: null,
        text: 'REPORT: the work is done', at: Date.now(),
      });
      // The ledger line is the announcement's own proof: the poller read the document and announced it
      // into the buffer while the middle level was busy.
      const ledger = join(repoTasksDir(cwd), 'settlement-sess-mid.jsonl');
      await waitFor(() => existsSync(ledger));
      assert.match(readFileSync(ledger, 'utf8'), /task-worker/, 'the settlement was recorded, not lost');
      const carried = (): string[] => noticesOn().filter((t) => /REPORT: the work is done/.test(t));
      assert.deepEqual(carried(), [], 'nothing carries the settlement into the middle level mid-turn');

      // Its own turn closes: the settlement it holds reaches its own agent, with the report in it.
      // (A separate, pre-existing seam repeats the text in the batch — a queued notice's fact is also
      // read back through the body cursor, so the same report prints as the row and as an owed body.
      // That is not depth's: it needs only a repository ledger and a busy master. Asserted here as
      // delivery, and reported; pinning the duplication would bless it.)
      await fire(pi, 'agent_settled', {}, ctx);
      await waitFor(() => carried().length > 0);
      const notices = carried();
      assert.ok(notices.length >= 1, `the settlement reached its own turn: ${JSON.stringify(noticesOn())}`);
      assert.match(notices[0]!, /p2/, 'naming the worker it delegated to');
      assert.match(notices[0]!, /the worker it spawned/, 'and the description it spawned');
      assert.match(notices[0]!, /REPORT: the work is done/, 'carrying the report the worker wrote');
      // S15: the middle level's own settlement states the subtree it verified — the one worker it
      // spawned, and the fact that its settlement arrived. This is the whole upward channel: the
      // numbers ride the document the level writes, and its parent reads nothing below it (N2).
      await waitFor(() => core.read('piher.rep.t2') !== undefined);
      const own = core.read('piher.rep.t2')!.value as { taskId: string; subtree?: Record<string, number> };
      assert.equal(own.taskId, 'task-mid', 'the document is the middle level\'s own settlement');
      assert.deepEqual(own.subtree, { spawned: 1, settled: 1, failed: 0, unaccounted: 0 },
        'one child spawned, and its settlement verified');
      // Retire the settled worker: its watch is what keeps this process's loop alive, and a retired
      // row is the real end of the story (a settle does not reap a persistent worker).
      await runSubagent(pi, { action: 'retire', agentId: 'p2' }, cwd);
    } finally {
      await fire(pi, 'session_shutdown');
    }
  });
}));

/* ── role manifest ──────────────────────────────────────────────── */

test('delegating child: two children land as "2 spawned, 2 settled" in its own settlement (S15)',
  withCleanup(async (cleanup) => {
    // The acceptance in one test: the level counts its own children from the rows it holds — no read
    // below them — and those numbers ride the document its parent reads. The two rows are in the state
    // two delivered settlements leave behind.
    const agentDir = cleanup.tempDir('piher-accounting-agent').path;
    const cwd = cleanup.tempDir('piher-accounting-cwd').path;
    mkdirSync(join(cwd, '.git'), { recursive: true });
    const sessionFile = join(agentDir, '2026-01-01T00-00-00-000Z_sess-two.jsonl');
    // Records live under the agent dir now: seed through the same one the mount will read.
    cleanup.env().set('PI_CODING_AGENT_DIR', agentDir);
    const delivered = Date.now() - 1_000;
    seedTaskDocuments(sessionFile, [
      { taskId: 'task-a', paneId: 'p2', description: 'first worker', cwd, consumedAt: delivered, outcome: 'settled' },
      { taskId: 'task-b', paneId: 'p3', description: 'second worker', cwd, consumedAt: delivered, outcome: 'settled' },
    ]);
    await withDocCore(async (core) => {
      const pi = await mountIndex(cleanup, 'delegating-worker', {
        HC_TERMINAL_SOCKET: core.socketPath,
        HC_TERMINAL_ID: 't2',
        PI_CODING_AGENT_DIR: agentDir,
        PI_SESSION_FILE: sessionFile,
        PIHER_DELEGATION: JSON.stringify({
          parentPaneId: 't1', parentSessionId: 'sess-root', rootSessionId: 'sess-root',
          chain: ['project-owner'], taskId: 'task-mid', description: 'own a project',
          role: 'project-owner', lifecycle: 'persistent',
        }),
        PIHER_ROLE_MANIFEST: JSON.stringify({
          role: 'project-owner', version: '1.0.0', tools: ['bash', 'read', 'subagent'],
          permissions: { '*': 'allow' }, unknownTools: 'allow',
        }),
      });
      const ctx = { cwd, sessionManager: { getBranch: () => [], getSessionFile: () => sessionFile } };
      try {
        await fire(pi, 'session_start', { reason: 'new' }, ctx);
        await fire(pi, 'turn_start');
        await fire(pi, 'agent_settled', {}, ctx);
        await waitFor(() => core.read('piher.rep.t2') !== undefined);
        const own = core.read('piher.rep.t2')!.value as { taskId: string; subtree?: Record<string, number> };
        assert.equal(own.taskId, 'task-mid');
        assert.deepEqual(own.subtree, { spawned: 2, settled: 2, failed: 0, unaccounted: 0 },
          '2 spawned, 2 settled — counted from its own rows, verified one level down and no further');
      } finally {
        await fire(pi, 'session_shutdown');
      }
    });
  }));

test('role manifest deny returns terminate for the whole batch', withCleanup(async (cleanup) => {
  const pi = await mountIndex(cleanup, 'worker', {
    PIHER_ROLE_MANIFEST: JSON.stringify({ role: 'probe', version: 'v1', tools: ['read'], permissions: { bash: 'deny' }, unknownTools: 'deny' }),
  });
  const verdicts: unknown[] = [];
  for (const handler of pi.listeners.get('tool_call') ?? []) {
    verdicts.push(await handler({ toolName: 'bash' }));
  }
  const verdict = verdicts[0] as { block?: boolean; terminate?: boolean; reason?: string };
  assert.equal(verdict.block, true);
  assert.equal(verdict.terminate, true, 'denied batches must be able to stop without another model call');
  assert.match(verdict.reason ?? '', /bash/);
}));

test('role manifest ask: a role file writing `ask` never loads, so the gate is never armed with it', withCleanup(async (cleanup) => {
  const ws = cleanup.tempDir('ask-role-ws').path;
  const rolesDir = join(ws, '.piher', 'agents');
  await mkdir(rolesDir, { recursive: true });
  await writeFile(join(rolesDir, 'probe.json'), JSON.stringify({
    name: 'probe', version: '1.0.0', manifest: { tools: ['bash'], rules: { '*': 'ask' } },
  }));
  const pi = await mountIndex(cleanup, 'worker', {
    PIHER_ROLE_BASE: ws,
    PIHER_ROLE_MANIFEST: JSON.stringify({ role: 'worker', version: '1.0.0', tools: ['read'], permissions: { '*': 'allow' } }),
  });
  const notices: Array<{ text: string; level?: string }> = [];
  const ctx = { ui: { notify: (text: string, level?: string) => { notices.push({ text, level }); } } };
  const run = pi.commands.get('piher-role')!.handler as (...a: unknown[]) => Promise<void>;

  await run('probe', ctx);
  assert.equal(notices.length, 1, 'one message to the human who asked, and nothing armed');
  assert.equal(notices[0]?.level, 'error');
  const text = notices[0]?.text ?? '';
  assert.match(text, /failed validation/, 'the refusal is a validation failure, not a runtime block');
  assert.match(text, /rules\["\*"\]: "ask" is not a permission/, 'the issue names the rule and the value');
  assert.match(text, /piher ships no human-gate tool/, 'and says why nothing could ever grant it');

  await run('', ctx);
  assert.match(notices[1]?.text ?? '', /Current role: worker/, 'the failed switch left the role alone');
}));

/* ── session lifecycle ──────────────────────────────────────────── */

test('index session lifecycle: a session start leaves no state behind on shutdown', withCleanup(async (cleanup) => {
  const pi = await mountIndex(cleanup, 'worker', { PI_SESSION_FILE: undefined, PI_SESSION_ID: undefined });
  const sessionDir = cleanup.tempDir('index-prune').path;

  const sessionId = 'sess_idx_prune';
  const ctx = { sessionManager: { getSessionDir: () => sessionDir, getSessionId: () => sessionId, getBranch: () => [] } };
  await fire(pi, 'session_start', { reason: 'new' }, ctx);
  await fire(pi, 'session_shutdown');

  // S69: nothing under the per-session root is piher's to prune any more; the directory is untouched.
  assert.equal(existsSync(join(sessionDir, 'piher', sessionId)), false);
}));

test('index: /piher-config reports configuration and hands a guided change to the agent', withCleanup(async (cleanup) => {
  const pi = await mountIndex(cleanup, 'worker');

  assert.ok(pi.commands.has('piher-config'), 'D104 command is registered');

  const notes: Array<{ text: string; level?: string }> = [];
  const cwd = cleanup.tempDir('piher-config-ws').path;
  const ctx = { cwd, ui: { notify: (text: string, level?: string) => { notes.push({ text, level }); } }, isProjectTrusted: () => false };
  const run = pi.commands.get('piher-config')!.handler as (...a: unknown[]) => Promise<void>;
  /** Runs the command and returns the notify text it produced. */
  const runNotes = async (args: string) => { notes.length = 0; await run(args, ctx); return notes.map((n) => n.text).join('\n'); };

  const showOutput = await runNotes('show env');
  for (const re of [/env — Runtime policy env/, /PIHER_GIT_TIMEOUT_MS = /, /PIHER_SUBAGENT_TIMEOUT_MS = /]) {
    assert.match(showOutput, re);
  }

  assert.match(await runNotes('show bogus'), /unknown plane "bogus"/);
  assert.equal(notes[0]?.level, 'warning');

  assert.match(await runNotes('check'), /piher config check \(workspace trusted: false\)/);

  assert.match(await runNotes('doc'), /config report written:/);
  assert.equal(existsSync(join(workspaceStateDir(cwd), 'config-report.md')), true, 'report file is written into the workspace state dir under the agent dir, not the workspace');

  assert.match(await runNotes(''), /asking the agent to guide the change/);
  assert.equal(pi.sent.length, 1, 'bare invocation injects exactly one guidance message');
  const injected = pi.sent[0]!.msg;
  assert.equal(injected.customType, 'piher.config-guide');
  assert.equal(injected.display, false);
  assert.match(String(injected.content), /^\[PIHER-CONFIG\]/);
  assert.deepEqual(pi.sent[0]!.opts, { triggerTurn: true });
}));

test('index: turn_start resets lastStopReason (A11) so a stale abort cannot swallow the next settlement', withCleanup(async (cleanup) => {
  // A worker reports by writing its document, and `reportsSettlement` is what decides whether a
  // settle has anything to report at all: a stale `aborted` left in `lastStopReason` would silence
  // the next, genuine settle. That is the A11 regression, observed where it now shows.
  const pane = 'p_a11_test';
  const home = cleanup.tempDir('piher-a11-home').path;
  const cwd = cleanup.tempDir('piher-a11-ws').path;
  const sockDir = cleanup.tempDir('piher-a11-sock').path;
  const core = await mountSettleCore(join(sockDir, 'core.sock'), 1);
  const pi = await mountIndex(cleanup, 'worker', {
    HC_TERMINAL_SOCKET: join(sockDir, 'core.sock'),
    HC_TERMINAL_ID: pane,
    PI_CODING_AGENT_DIR: home,
    PIHER_DELEGATION: JSON.stringify({
      parentPaneId: 'p_parent', parentSessionId: 'aaaa1111', taskId: 't-a11',
      description: 'a11 probe', role: 'worker-default', lifecycle: 'persistent',
    }),
  });
  const ctx = { cwd, sessionManager: { getBranch: () => [] } };
  try {
    await fire(pi, 'session_start', { reason: 'new' }, ctx);
    // Turn 1 was aborted by the user (ESC): an aborted settle reports nothing, by design.
    await fire(pi, 'turn_start');
    await fire(pi, 'turn_end', { message: { role: 'assistant', stopReason: 'aborted' } }, ctx);
    await fire(pi, 'agent_settled', {}, ctx);

    // Turn 2 ends without a stopReason, the narrow window A11 is about: a stale `aborted` would
    // survive here and silence this settle as if it had been cancelled too.
    await fire(pi, 'turn_start');
    await fire(pi, 'turn_end', {}, ctx);
    await fire(pi, 'agent_settled', {}, ctx);
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && core.docs.length === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(core.docs.length, 1, `the genuine settle reported (core calls: ${core.calls.join(',')})`);
  } finally {
    await fire(pi, 'session_shutdown');
    await core.close();
  }
}));

/* ── P5: no listener, no watchdog (spec S19) ─────────────────────── */

test('P5: a worker session_start opens no listener and starts no interval', withCleanup(async (cleanup) => {
  const pane = 'p_nolisten';
  const cwd = cleanup.tempDir('piher-nolisten-ws').path;
  const pi = await mountIndex(cleanup, 'worker', {
    HC_TERMINAL_SOCKET: '/tmp/piher-test-sock-nolisten',
    HC_TERMINAL_ID: pane,
  });
  const ctx = { cwd, sessionManager: { getBranch: () => [] } };

  /** Socket files the core's socket namespace holds: a listener is the one thing that puts one there. */
  const socketsNow = (): string[] => readdirSync(tmpdir()).filter((name) => name.startsWith('piher-') && name.endsWith('.sock'));
  const socketsBefore = socketsNow();
  /** Every interval the mount starts, so a leftover watchdog cannot hide behind another name. */
  const intervals: number[] = [];
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    intervals.push(Number(ms ?? 0));
    return (realSetInterval as unknown as (...a: unknown[]) => unknown)(fn, ms, ...rest);
  }) as typeof setInterval;
  try {
    await fire(pi, 'session_start', { reason: 'new' }, ctx);
    await fire(pi, 'turn_start');
    await fire(pi, 'turn_end', { message: { role: 'assistant', stopReason: 'stop' } }, ctx);
    await fire(pi, 'agent_settled', {}, ctx);
  } finally {
    globalThis.setInterval = realSetInterval;
    await fire(pi, 'session_shutdown');
  }

  // The private socket is gone: this session put nothing in the socket namespace, and no file names
  // this worker's pane either.
  assert.deepEqual(socketsNow(), socketsBefore, 'session_start registered no listener (spec S19)');
  assert.equal(
    socketsNow().filter((name) => name.includes(`-${pane}.`)).length,
    0,
    'no /tmp/piher-* socket exists for this worker',
  );
  assert.deepEqual(intervals, [], 'session_start arms no interval (the 10 s pipe watchdog is gone)');
}));

/* ── settle without a pipe frame (P2: the first task rides the core, spec S14) ── */

/** A core that answers only what a settle needs: one terminal with a turn, and a document store
 *  that records every write so a test can read what the worker published (spec S6-S8). */
async function mountSettleCore(socketPath: string, turn: number): Promise<{
  docs: Array<{ name: string; value: unknown; version: number }>;
  calls: string[];
  close(): Promise<void>;
}> {
  const docs: Array<{ name: string; value: unknown; version: number }> = [];
  const calls: string[] = [];
  const server = createServer((sock) => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('error', () => {});
    sock.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      const req = JSON.parse(buf.slice(0, idx)) as { id: number; method: string; params: Record<string, unknown> };
      calls.push(req.method);
      let result: unknown = {};
      if (req.method === 'terminal.get') {
        result = { address: req.params.terminal, state: 'live', labels: {}, turn, status: { state: 'idle' } };
      } else if (req.method === 'doc.get') {
        result = { value: null, version: 0 };
      } else if (req.method === 'doc.set') {
        docs.push({ name: String(req.params.name), value: req.params.value, version: Number(req.params.version) });
        result = { version: 1 };
      }
      sock.end(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result })}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return { docs, calls, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** Boots a one-shot worker whose task arrived through the core (no pipe frame armed a request) and
 *  fires one full turn over a session file the test writes. */
async function firePtyTurn(cleanup: CleanupContext, opts: {
  pane: string;
  /** A closing message written BEFORE this turn, this many ms old: a stale report to be ignored. */
  stale?: { text: string; ageMs: number };
  /** The turn's own closing message, stamped when the turn wrote it; null for a turn without words. */
  closing?: string | null;
  /** Delete the transcript just before the settle: a worker with no readable transcript left. */
  forgetTranscript?: boolean;
  /** What this settle should end in: a document (waited for) or nothing at all (a short grace). */
  expect: 'write' | 'silent';
  /** Mount the extension with the turn already running: no `turn_start` ever reached this process. */
  midTurn?: boolean;
}): Promise<{ docs: Array<{ name: string; value: unknown; version: number }>; calls: string[]; shutdowns: number; pi: FakePi }> {
  const home = cleanup.tempDir(`piher-pty-home-${opts.pane}`).path;
  const cwd = cleanup.tempDir(`piher-pty-ws-${opts.pane}`).path;
  const sockDir = cleanup.tempDir(`piher-pty-sock-${opts.pane}`).path;
  const core = await mountSettleCore(join(sockDir, 'core.sock'), 1);
  const sessionId = `pty-sess-${opts.pane}`;
  const pi = await mountIndex(cleanup, 'worker', {
    HC_TERMINAL_SOCKET: join(sockDir, 'core.sock'),
    HC_TERMINAL_ID: opts.pane,
    PI_CODING_AGENT_DIR: home,
    PI_SESSION_FILE: sessionId,
    PIHER_DELEGATION: JSON.stringify({
      parentPaneId: 'p_parent', parentSessionId: 'aaaa1111', taskId: 't-pty',
      description: 'typed brief', role: 'reviewer', lifecycle: 'one-shot',
    }),
  });
  let shutdowns = 0;
  const ctx = {
    cwd,
    sessionManager: { getBranch: () => [] },
    isIdle: () => true,
    shutdown: () => { shutdowns += 1; },
  };
  try {
    await fire(pi, 'session_start', { reason: 'new' }, ctx);
    const sessDir = join(home, 'sessions', sessionDirName(process.cwd()));
    await mkdir(sessDir, { recursive: true });
    const file = join(sessDir, `2026-09-22T00-00-00-000Z_${sessionId}.jsonl`);
    const scrolled = [
      { type: 'session', id: sessionId },
      ...(opts.stale ? [transcriptMessage('assistant', opts.stale.text, Date.now() - opts.stale.ageMs)] : []),
    ];
    await writeFile(file, jsonl(...scrolled));
    // No pipe frame: the master's brief came through `terminal.send` and pi starts the turn itself.
    // A remount lands mid-turn instead: the turn began before this process existed.
    if (!opts.midTurn) await fire(pi, 'turn_start');
    await fire(pi, 'turn_end', { message: { role: 'assistant', stopReason: 'stop' } }, ctx);
    // The turn's own words are stamped now, after its start — what a real transcript looks like.
    if (opts.closing != null) {
      await writeFile(file, jsonl(...scrolled, transcriptMessage('assistant', opts.closing, Date.now())));
    }
    if (opts.forgetTranscript) rmSync(file, { force: true });
    await fire(pi, 'agent_settled', {}, ctx);
    const deadline = Date.now() + (opts.expect === 'write' ? 2_000 : 150);
    while (Date.now() < deadline && (shutdowns === 0 || core.docs.length === 0)) {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    return { docs: core.docs, calls: core.calls, shutdowns, pi };
  } finally {
    await fire(pi, 'session_shutdown');
    await core.close();
  }
}

test('S54/P2: a one-shot whose brief came through the core still writes its report and exits', withCleanup(async (cleanup) => {
  const pane = 'p_pty_one';
  const result = await firePtyTurn(cleanup, {
    pane,
    closing: 'REPORT: the typed brief was answered.',
    expect: 'write',
  });
  // The document is the delivery for a task with no requester pipe, and the exit waits for it.
  assert.equal(result.docs.length, 1, `one report document, written on the settle (core calls: ${result.calls.join(',')})`);
  const doc = result.docs[0]!;
  assert.equal(doc.name, `piher.rep.${pane}`);
  assert.equal((doc.value as { text?: string }).text, 'REPORT: the typed brief was answered.');
  assert.equal((doc.value as { turn?: number }).turn, 1);
  assert.equal(result.shutdowns, 1, 'the one-shot exited once its report was in the master\'s hands');
}));

test('S54/P2: a settle with no closing words of its own writes that, never an older turn\'s report', withCleanup(async (cleanup) => {
  const pane = 'p_pty_two';
  const result = await firePtyTurn(cleanup, {
    pane,
    stale: { text: 'STALE: a report from before this turn.', ageMs: 60_000 },
    closing: null,
    expect: 'write',
  });
  // The request boundary is this turn's start (no pipe frame armed one), not the beginning of the
  // session: with a zero boundary the stale closing message above would have settled this turn.
  assert.equal(result.docs.length, 1, 'a settle with nothing to say still writes its document (S6)');
  const value = result.docs[0]!.value as { text?: string | null; stopReason?: string | null };
  assert.equal(value.text, null, 'nothing is published as this turn\'s words');
  assert.equal(value.stopReason, null, 'and no reason is invented for it');
  assert.doesNotMatch(JSON.stringify(value), /STALE:/, 'no older text is passed off as this turn');
  assert.equal(result.shutdowns, 1, 'the one-shot exits once its report document is written');
}));

test('S5/P5: a session that mounted mid-turn publishes no older turn\'s words as this settle\'s answer', withCleanup(async (cleanup) => {
  const pane = 'p_pty_midturn';
  const result = await firePtyTurn(cleanup, {
    pane,
    midTurn: true, // a reload/HMR landed while the turn was already running
    stale: { text: 'STALE: an earlier turn\'s report.', ageMs: 60_000 },
    closing: null,
    expect: 'write',
  });
  // The settle boundary starts at the mount, the oldest fact this process can stand behind: 0 would
  // read as "any turn" and hand the master an earlier turn's closing message with a fresh `at`.
  assert.equal(result.docs.length, 1, 'a settle with nothing to say still writes its document (S6)');
  const value = result.docs[0]!.value as { text?: string | null; stopReason?: string | null };
  assert.equal(value.text, null, 'nothing is published as this turn\'s words');
  assert.equal(value.stopReason, null, 'and no reason is invented for it');
  assert.doesNotMatch(JSON.stringify(value), /STALE:/, 'a turn that began before the mount is not read back');
  assert.equal(result.shutdowns, 1, 'the one-shot exits once its report document is written');
}));

test('F1: a worker whose transcript became unreadable still writes its report document', withCleanup(async (cleanup) => {
  const pane = 'p_pty_gone';
  const result = await firePtyTurn(cleanup, {
    pane,
    closing: 'REPORT: this text is never read back.',
    forgetTranscript: true, // the worker's own transcript is gone before it settles
    expect: 'write',
  });
  // Writing the document does not depend on reading a transcript: with nothing readable the worker
  // still says it settled, with no words (S6/S8) — the master then tells "settled with nothing to say"
  // apart from "never settled".
  assert.equal(result.docs.length, 1, `one document, written on the settle (core calls: ${result.calls.join(',')})`);
  const value = result.docs[0]!.value as { text?: string | null; stopReason?: string | null; turn?: number };
  assert.equal(value.text, null);
  assert.equal(value.stopReason, null);
  assert.equal(value.turn, 1);
  assert.doesNotMatch(JSON.stringify(value), /never read back/, 'the unreadable transcript is not invented back');
  assert.equal(result.shutdowns, 1, 'and the one-shot exits once its document is in the master\'s hands');
}));

test('a persistent worker settles without exiting', withCleanup(async (cleanup) => {
  const childPane = 'p_persistent_child';
  let shutdowns = 0;
  const pi = await mountIndex(cleanup, 'worker', {
    HC_TERMINAL_SOCKET: '/tmp/piher-test-sock-persistent',
    HC_TERMINAL_ID: childPane,
    PIHER_DELEGATION: JSON.stringify({
      parentPaneId: 'p_parent', parentSessionId: 'aaaa1111', taskId: 't-keep',
      description: 'long task', role: 'worker-default', lifecycle: 'persistent',
    }),
  });
  const ctx = { sessionManager: { getBranch: () => [] }, isIdle: () => true, shutdown: () => { shutdowns += 1; } };
  try {
    await fire(pi, 'session_start', { reason: 'new' }, ctx);
    await fire(pi, 'turn_start');
    await fire(pi, 'turn_end', { message: { role: 'assistant', stopReason: 'stop' } }, ctx);
    await fire(pi, 'agent_settled', {}, ctx);
    for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(shutdowns, 0, 'a persistent worker stays available for the next send');
  } finally {
    await fire(pi, 'session_shutdown');
  }
}));

/* ── worker marker: delegation identity next to the session file ── */

test('worker session_start writes the restore marker next to its session file', withCleanup(async (cleanup) => {
  const pi = await mountIndex(cleanup, 'worker', { PI_SESSION_FILE: undefined, PI_SESSION_ID: undefined });
  const dir = cleanup.tempDir('wmark');
  const sessionFile = join(dir.path, '2026-10-08T01-00-00Z_a1b2c3d4.jsonl');
  await fire(pi, 'session_start', { reason: 'new' }, {
    sessionManager: { getBranch: () => [], getSessionFile: () => sessionFile, getSessionDir: () => dir.path },
    cwd: dir.path,
  });
  assert.equal(existsSync(join(dir.path, 'piher', 'a1b2c3d4', 'worker.json')), true, 'marker keyed by bare session id');
  await fire(pi, 'session_shutdown');
}));

/* ── delegation identity chain (RFC rfc-delegation-identity §2): env > marker > branch fold ── */

const DELEGATION_ENV_JSON = JSON.stringify({
  parentPaneId: 'wD:p1',
  parentSessionId: 'e5f6a7b8',
  taskId: 't-42',
  description: 'harden pipe channel',
  role: 'worker-default',
  lifecycle: 'persistent',
});

/** Fires one before_agent_start and returns the sections map the handler mutated. */
async function delegationSections(pi: FakePi): Promise<Record<string, string>> {
  const sections: Record<string, string> = {};
  await fire(pi, 'before_agent_start', { systemPromptOptions: { sections } });
  return sections;
}

test('worker session_start: delegation env writes the first-frame entry, the prompt section, and the marker', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('delegation-env');
  const sessionFile = join(dir.path, '2026-10-08T01-00-00Z_a1b2c3d4.jsonl');
  const pi = await mountIndex(cleanup, 'worker', {
    PI_SESSION_FILE: sessionFile,
    PIHER_DELEGATION: DELEGATION_ENV_JSON,
  });
  const ctx = { sessionManager: { getBranch: () => [], getSessionFile: () => sessionFile, getSessionDir: () => dir.path } };
  await fire(pi, 'session_start', { reason: 'new' }, ctx);
  const entry = pi.entries.find(([type]) => type === 'piher.delegation');
  assert.ok(entry, 'first-frame delegation entry written');
  assert.deepEqual(entry![1], { version: 1, parentPaneId: 'wD:p1', parentSessionId: 'e5f6a7b8', taskId: 't-42', description: 'harden pipe channel', role: 'worker-default', lifecycle: 'persistent', ts: (entry![1] as { ts: number }).ts });
  const sections = await delegationSections(pi);
  assert.match(sections['piher-delegation'] ?? '', /delegated subagent of the master pane wD:p1/);
  assert.match(sections['piher-delegation'] ?? '', /Task: harden pipe channel/);
  assert.deepEqual(readWorkerMarker(sessionFile)!.delegation, JSON.parse(DELEGATION_ENV_JSON));
  await fire(pi, 'session_shutdown');
}));

test('restored worker: no env — the marker and the branch entry each re-arm the delegation identity', withCleanup(async (cleanup) => {
  const dir = cleanup.tempDir('delegation-restore');
  const sessionFile = join(dir.path, '2026-10-08T01-00-00Z_a1b2c3d4.jsonl');
  writeWorkerMarker(sessionFile, 'worker-default', JSON.parse(DELEGATION_ENV_JSON));
  const pi = await mountIndex(cleanup, 'worker', { PI_SESSION_FILE: sessionFile });
  await fire(pi, 'session_start', { reason: 'resume' }, {
    sessionManager: { getBranch: () => [], getSessionFile: () => sessionFile, getSessionDir: () => dir.path },
  });
  assert.match((await delegationSections(pi))['piher-delegation'] ?? '', /master pane wD:p1/, 'marker alone re-arms the section');

  const pi2 = await mountIndex(cleanup, 'worker', { PI_SESSION_FILE: sessionFile });
  await mkdir(join(dir.path, 'piher'), { recursive: true });
  await fire(pi2, 'session_start', { reason: 'resume' }, {
    sessionManager: {
      getBranch: () => [{ type: 'custom', customType: 'piher.delegation', data: JSON.parse(DELEGATION_ENV_JSON) }],
      getSessionFile: () => sessionFile,
      getSessionDir: () => dir.path,
    },
  });
  assert.match((await delegationSections(pi2))['piher-delegation'] ?? '', /master pane wD:p1/, 'branch entry alone re-arms the section');
  assert.equal(pi2.entries.filter(([type]) => type === 'piher.delegation').length, 0, 'an existing branch entry is not duplicated');
  await fire(pi, 'session_shutdown');
  await fire(pi2, 'session_shutdown');
}));

test('master and delegation-less workers never grow a piher-delegation section', withCleanup(async (cleanup) => {
  const master = await mountIndex(cleanup, 'master', { PIHER_DELEGATION: DELEGATION_ENV_JSON });
  // mountIndex only clears its baseline keys: unset the delegation env explicitly for the worker mount.
  const worker = await mountIndex(cleanup, 'worker', { PIHER_DELEGATION: undefined });
  try {
    assert.equal('piher-delegation' in (await delegationSections(master)), false, 'master ignores the delegation env');
    await fire(worker, 'session_start', { reason: 'new' }, { sessionManager: { getBranch: () => [] } });
    assert.equal('piher-delegation' in (await delegationSections(worker)), false, 'no delegation → no section');
    assert.equal(worker.entries.filter(([type]) => type === 'piher.delegation').length, 0);
  } finally {
    // Shutdown must run even on assertion failure, or the mounted cordis handles hang the runner.
    await fire(master, 'session_shutdown');
    await fire(worker, 'session_shutdown');
  }
}));

/* ── resident widget: the delegation surface the master alone owns ── */

test('widget: follows restored tasks, master renders it alone', withCleanup(async (cleanup) => {
  const cwd = cleanup.tempDir('piher-tree-ws').path;
  mkdirSync(join(cwd, '.git'), { recursive: true });
  const sessionFile = join(cleanup.tempDir('piher-tree-sess').path, '2026-01-01T00-00-00-000Z_dddddddd-0000-4000-8000-000000000000.jsonl');
  seedTaskDocuments(sessionFile, [
    { taskId: 'task-1', paneId: 'w2', slug: 'harden-pipe', description: 'harden pipe channel', kind: 'worker', cwd, createdAt: Date.now() - 120_000 },
    {
      taskId: 'task-2', paneId: 'w3', slug: 'run-e2e', description: 'e2e',
      consumedAt: Date.now() - 60_000, cwd,
    },
  ]);
  const widgets: Array<{ id: string; lines: string[] | undefined }> = [];
  const master = await mountIndex(cleanup, 'master', { HC_TERMINAL_SOCKET: '/tmp/piher-test-sock-tree', HC_TERMINAL_ID: 't1' });
  try {
    const ctx = {
      cwd,
      ui: { setWidget: (id: string, lines: string[] | undefined) => { widgets.push({ id, lines }); } },
      sessionManager: { getBranch: () => [], getSessionFile: () => sessionFile },
    };
    await fire(master, 'session_start', { reason: 'new' }, ctx);
    // A fresh session starts with an empty registry and pi restores widget state on resume (calling
    // setWidget there breaks pi's '/' command panel), so startup paints nothing and says so by
    // removing the widget rather than by leaving an empty one behind.
    assert.equal(widgets.at(-1)?.id, 'piher-agents', 'the widget keeps its pi key (a rename would orphan the old one)');
    assert.equal(widgets.at(-1)?.lines, undefined, 'a fresh session carries no agent widget');

    // The tasks are restored at session_start; the widget is a view of them, so the first turn
    // boundary is where the running children appear. One line per RUNNING worker: a settled row is
    // history, and history belongs to the tree.
    await fire(master, 'turn_end', { message: { role: 'assistant', stopReason: 'stop' } }, ctx);
    assert.equal(widgets.at(-1)?.id, 'piher-agents');
    assert.deepEqual(
      widgets.at(-1)?.lines,
      ['↳ harden-pipe (w2) · worker · running · 2m'],
      'the widget carries the running worker only, with its role, state and elapsed time',
    );

    // No delegation tree command: the widget is the only delegation surface now.
    assert.ok(!master.commands.has('piher-tree'), 'no piher-tree command is registered');
  } finally {
    await fire(master, 'session_shutdown');
  }
}));

test('widget: a settled row is history, so the master paints no widget for it', withCleanup(async (cleanup) => {
  const cwd = cleanup.tempDir('piher-tree-settled').path;
  mkdirSync(join(cwd, '.git'), { recursive: true });
  const sessionFile = join(cleanup.tempDir('piher-tree-settled-sess').path, '2026-01-01T00-00-00-000Z_ffffffff-0000-4000-8000-000000000000.jsonl');
  seedTaskDocuments(sessionFile, [{
    taskId: 'task-1', paneId: 'w2', slug: 'harden-pipe', description: 'harden pipe channel', kind: 'worker',
    cwd, createdAt: Date.now() - 120_000, consumedAt: Date.now() - 60_000,
  }]);
  const widgets: Array<{ id: string; lines: string[] | undefined }> = [];
  const master = await mountIndex(cleanup, 'master', { HC_TERMINAL_SOCKET: '/tmp/piher-test-sock-settled', HC_TERMINAL_ID: 't1' });
  try {
    const ctx = {
      cwd,
      ui: { setWidget: (id: string, lines: string[] | undefined) => { widgets.push({ id, lines }); } },
      sessionManager: { getBranch: () => [], getSessionFile: () => sessionFile },
    };
    await fire(master, 'session_start', { reason: 'new' }, ctx);
    await fire(master, 'turn_end', { message: { role: 'assistant', stopReason: 'stop' } }, ctx);
    // A consumed row has reported: nothing is running, so the strip is removed rather than left as an
    // empty widget (pi keeps an empty array on screen as a stray blank line; undefined takes it down).
    assert.equal(widgets.at(-1)?.lines, undefined, 'an idle master carries no agent widget');
  } finally {
    await fire(master, 'session_shutdown');
  }
}));

test('widget: a bare or worker pane never sets one (no delegation surface to show)', async (t) => {
  for (const mode of ['bare', 'worker'] as const) {
    await t.test(mode, withCleanup(async (cleanup) => {
      const widgets: string[] = [];
      const pi = await mountIndex(cleanup, mode);
      const ctx = { sessionManager: { getBranch: () => [] }, ui: { setWidget: (id: string) => { widgets.push(id); } } };
      await fire(pi, 'session_start', { reason: 'new' }, ctx);
      await fire(pi, 'turn_end', { message: { role: 'assistant', stopReason: 'stop' } }, ctx);
      await fire(pi, 'agent_settled', {}, ctx);
      await fire(pi, 'session_shutdown');
      assert.deepEqual(widgets, [], `${mode} never sets the agent widget`);
    }));
  }
});

test('widget cap: overflow still renders one honest widget', withCleanup(async (cleanup) => {
  const cwd = cleanup.tempDir('piher-cap-ws').path;
  mkdirSync(join(cwd, '.git'), { recursive: true });
  const sessionFile = join(cleanup.tempDir('piher-cap-sess').path, '2026-01-01T00-00-00-000Z_eeeeeeee-0000-4000-8000-000000000000.jsonl');
  seedTaskDocuments(sessionFile, Array.from({ length: WIDGET_MAX_LINES + 2 }, (_, i) => ({
    taskId: `cap-task-${i}`, paneId: `w${i}`, slug: `task-${i}`, description: `task ${i}`, cwd,
  })));
  const widgets: Array<{ id: string; lines: string[] | undefined }> = [];
  const master = await mountIndex(cleanup, 'master', { HC_TERMINAL_SOCKET: '/tmp/piher-test-sock-cap', HC_TERMINAL_ID: 't1' });
  try {
    const ctx = {
      cwd,
      ui: { setWidget: (id: string, lines: string[] | undefined) => { widgets.push({ id, lines }); } },
      sessionManager: { getBranch: () => [], getSessionFile: () => sessionFile },
    };
    await fire(master, 'session_start', { reason: 'new' }, ctx);
    // The tasks are restored at session_start; the widget paints at the first turn boundary.
    await fire(master, 'turn_end', { message: { role: 'assistant', stopReason: 'stop' } }, ctx);
    const lines = widgets.at(-1)?.lines ?? [];
    // pi slices a string-array widget to ten lines and appends its own `... (widget truncated)`,
    // so piher must hand over at most ten — tail included — or the fold hint is what gets cut.
    assert.equal(lines.length, WIDGET_MAX_LINES, 'the widget never exceeds pi’s line budget');
    assert.equal(lines.at(-1), '…+3 more subagents · subagent list', 'the tail names it');

    // The folded rows stay reachable through the action the tail names.
    assert.ok(!master.commands.has('piher-tree'), 'no tree command takes over the overflow');
  } finally {
    await fire(master, 'session_shutdown');
  }
}));

/* ── P1: the worker writes its report document on every settle (spec S6, S8) ── */

interface DocCall { method: string; params: Record<string, unknown> }

/** A core socket that answers the calls a worker's settle makes, recording them in order. */
async function withWorkerCore(
  /** A timeline shared with the caller's own channel, so a test can assert which request landed
   *  first across the core socket and the pipe — exactly what findings 1 and 4 are about. */
  order: string[],
  body: (socketPath: string, calls: DocCall[]) => Promise<void>,
): Promise<void> {
  const socketPath = join(mkdtempSync(join(tmpdir(), 'piher-worker-core-')), 's.sock');
  const calls: DocCall[] = [];
  const server = createServer((sock) => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      const req = JSON.parse(buf.slice(0, idx)) as { id: number; method: string; params: Record<string, unknown> };
      calls.push({ method: req.method, params: req.params });
      order.push(req.method);
      const result = req.method === 'terminal.get'
        ? { address: 't2', turn: 2, state: 'live', cwd: '/w', labels: {} }
        : req.method === 'doc.get' ? { value: null, version: 0 }
          : req.method === 'doc.set' ? { version: 1 }
            : {};
      sock.end(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result })}\n`);
    });
  });
  const { promise: listening, resolve } = Promise.withResolvers<void>();
  server.listen(socketPath, resolve);
  await listening;
  try {
    await body(socketPath, calls);
  } finally {
    server.close();
    if (process.platform !== 'win32') rmSync(dirname(socketPath), { recursive: true, force: true });
  }
}

async function waitFor(cond: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
}

test('worker settle: the report document is written with no request pending, stating the reason when there are no words', withCleanup(async (cleanup) => {
  const agentDir = cleanup.tempDir('piher-worker-agent').path;
  const cwd = cleanup.tempDir('piher-worker-cwd').path;
  const sessionFile = join(agentDir, '2026-01-01T00-00-00-000Z_ffffffff-0000-4000-8000-000000000000.jsonl');
  await withWorkerCore([], async (socketPath, calls) => {
    const pi = await mountIndex(cleanup, 'core-worker', {
      HC_TERMINAL_SOCKET: socketPath,
      HC_TERMINAL_ID: 't2',
      PI_CODING_AGENT_DIR: agentDir,
      PI_SESSION_FILE: sessionFile,
      PIHER_DELEGATION: JSON.stringify({ taskId: 'task-doc-worker', description: 'doc worker', role: 'worker' }),
    });
    const ctx = { cwd, sessionManager: { getBranch: () => [], getSessionFile: () => sessionFile } };
    try {
      await fire(pi, 'session_start', { reason: 'new' }, ctx);
      await fire(pi, 'turn_start');
      // A refused tool and an ended turn with no words, written by the turn itself (after its start):
      // the diagnosis, not the stop word, is the report.
      writeFileSync(sessionFile, jsonl(
        transcriptMessage('toolResult', 'Error: role "worker" does not permit tool "bash"', Date.now(), 'stop'),
        { type: 'message', message: { role: 'assistant', content: [], timestamp: Date.now(), stopReason: 'stop' } },
      ));
      await fire(pi, 'agent_settled', {}, ctx);
      // No request is pending here (S6): the write is off the settle's critical path, so the test
      // waits for it instead of assuming it already landed.
      await waitFor(() => calls.some((c) => c.method === 'doc.set'));

      const writes = calls.filter((c) => c.method === 'doc.set');
      assert.equal(writes.length, 1, `the settle writes one report document: ${JSON.stringify(calls.map((c) => c.method))}`);
      assert.equal(writes[0]!.params.name, 'piher.rep.t2', 'the document is named after the worker address (S9)');
      const value = writes[0]!.params.value as { taskId: string; turn: number; stopReason: string; text: string | null };
      assert.equal(value.taskId, 'task-doc-worker', 'the task id travels inside the value (S3)');
      assert.equal(value.turn, 2, 'the turn comes from the core record');
      assert.equal(value.text, null);
      assert.match(value.stopReason, /does not permit `bash`/,
        'a turn with no words states the reason, not the stop word (S8)');
      assert.equal(writes[0]!.params.version, 0, 'the write is compare-and-swap against the read version (S11)');
    } finally {
      await fire(pi, 'session_shutdown');
    }
  });
}));

/* ── P3: a send reaches the worker as a command document (spec S15, S23, S24) ── */

interface DocCall { method: string; params: Record<string, unknown> }

/** A core socket that answers a worker's calls and can notify it: documents live here, and a
 *  successful write is announced to every `events.subscribe` connection, the way the core does. */
async function withDocCore(
  body: (core: {
    socketPath: string;
    calls: DocCall[];
    /** Connections that subscribed, with their params and a way to notify them. */
    subscriptions: Array<{ params: Record<string, unknown>; notify: (name: string, version: number) => void }>;
    /** The master's side of a write: store the value and emit the `doc` event it causes (S23). */
    write: (name: string, value: unknown) => number;
    /** Read a document as the test sees it, version included. */
    read: (name: string) => { value: unknown; version: number } | undefined;
    /** Fault injection for the clear the worker sends after it applies a command. */
    faults: { clears: number };
    /** Terminals the core reports: `terminal.list`/`terminal.get` answer from here, so a mounting
     *  master can arm a settlement watch for a pane it holds a row for. */
    terminals: Map<string, { state?: string; status?: string; turn?: number }>;
  }) => Promise<void>,
): Promise<void> {
  const socketPath = join(mkdtempSync(join(tmpdir(), 'piher-doc-core-')), 's.sock');
  const calls: DocCall[] = [];
  /** Clears the store must refuse with a transport-shaped failure, so a test can watch a retry. */
  const faults = { clears: 0 };
  const terminals = new Map<string, { state?: string; status?: string; turn?: number }>();
  const docs = new Map<string, { value: unknown; version: number }>();
  const subscriptions: Array<{ params: Record<string, unknown>; notify: (name: string, version: number) => void }> = [];
  /** The core's own rule (hc 0.1.22): a subscriber that named documents hears those, exactly or
   *  through a trailing `*`; one that named none hears every one (herdr-core#273). */
  const wantsDoc = (params: Record<string, unknown>, name: string): boolean => {
    const named = Array.isArray(params.docs) ? params.docs.map(String) : [];
    if (named.length === 0) return true;
    return named.some((pattern) => pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern);
  };
  const notifyAll = (name: string, version: number): void => {
    for (const sub of subscriptions) if (wantsDoc(sub.params, name)) sub.notify(name, version);
  };
  /** Every connection this server accepted, so the end of a test can close them: a mounted master
   *  keeps its settlement watch open, and an open socket is a handle nobody in the test owns. */
  const sockets = new Set<{ destroy(): void }>();
  const server = createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    let buf = '';
    sock.setEncoding('utf8');
    // A worker that goes away mid-write leaves an ECONNRESET on this socket. Without a listener it
    // becomes an uncaught exception, which node:test reports as async activity after the test ended.
    sock.on('error', () => { /* the subscriber is gone: its entry is dropped on 'close' */ });
    let seq = 0;
    const subscription = (params: Record<string, unknown>): { params: Record<string, unknown>; notify: (name: string, version: number) => void } => {
      const entry = {
        params,
        notify: (name: string, version: number): void => {
          seq += 1;
          // Nothing is notified on a socket nobody is reading any more.
          if (!sock.writable) return;
          // The measured notification payload (hc 0.1.20): the name and the version, never the value.
          sock.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { seq, type: 'doc', data: { name, version } } })}\n`);
        },
      };
      subscriptions.push(entry);
      // A subscriber that closed its connection (the worker's session_shutdown does) is gone: nothing
      // is notified on a dead socket.
      sock.on('close', () => {
        const at = subscriptions.indexOf(entry);
        if (at >= 0) subscriptions.splice(at, 1);
      });
      return entry;
    };
    sock.on('data', (chunk) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const req = JSON.parse(buf.slice(0, idx)) as { id: number; method: string; params: Record<string, unknown> };
        buf = buf.slice(idx + 1);
        calls.push({ method: req.method, params: req.params });
        if (req.method === 'events.subscribe') {
          // A document concerns no terminal, so nothing here is scoped by one: the filter this test
          // can assert is the documents the subscriber named (see `wantsDoc`).
          subscription(req.params);
          // `channel: null` is plain mode: this connection now carries only notifications (S24).
          sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { channel: null, seq: 0, terminals: [] } })}\n`);
          continue;
        }
        let result: Record<string, unknown> = {};
        if (req.method === 'terminal.get') {
          const id = String((req.params as { terminal?: unknown }).terminal ?? 't2');
          const held = terminals.get(id);
          result = {
            address: id,
            turn: held?.turn ?? 1,
            state: held?.state ?? 'live',
            ...(held?.status ? { status: { state: held.status } } : {}),
            cwd: '/w',
            labels: {},
          };
        } else if (req.method === 'terminal.list') {
          result = {
            terminals: [...terminals].map(([address, held]) => ({
              address,
              state: held.state ?? 'live',
              ...(held.status ? { status: { state: held.status } } : {}),
              turn: held.turn ?? 1,
              cwd: '/w',
              labels: {},
            })),
          };
        } else if (req.method === 'doc.get') {
          const held = docs.get(String(req.params.name));
          result = { value: held?.value ?? null, version: held?.version ?? 0 };
        } else if (req.method === 'doc.set') {
          const name = String(req.params.name);
          const current = docs.get(name)?.version ?? 0;
          if (req.params.value === null && faults.clears > 0) {
            faults.clears -= 1;
            sock.end(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'internal', data: { kind: 'internal' } } })}\n`);
            continue;
          }
          if (current !== Number(req.params.version)) {
            sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'conflict', data: { kind: 'conflict' } } })}\n`);
            continue;
          }
          const version = current + 1;
          docs.set(name, { value: req.params.value, version });
          result = { version };
          sock.end(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result })}\n`);
          notifyAll(name, version);
          continue;
        }
        sock.end(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result })}\n`);
      }
    });
  });
  const { promise: listening, resolve } = Promise.withResolvers<void>();
  server.listen(socketPath, resolve);
  await listening;
  try {
    await body({
      socketPath,
      calls,
      subscriptions,
      write: (name, value) => {
        const version = (docs.get(name)?.version ?? 0) + 1;
        docs.set(name, { value, version });
        notifyAll(name, version);
        return version;
      },
      read: (name) => docs.get(name),
      faults,
      terminals,
    });
  } finally {
    // A connection a mounted master opened (its settlement watch) outlives the server: destroy it, or
    // the test process waits on a handle the test never owned.
    for (const sock of sockets) sock.destroy();
    sockets.clear();
    server.close();
    if (process.platform !== 'win32') rmSync(dirname(socketPath), { recursive: true, force: true });
  }
}

test('P3: a send steers the worker while its tool call is in flight, through its own document watch', withCleanup(async (cleanup) => {
  const agentDir = cleanup.tempDir('piher-steer-agent').path;
  const cwd = cleanup.tempDir('piher-steer-cwd').path;
  const sessionFile = join(agentDir, '2026-01-01T00-00-00-000Z_cccccccc-0000-4000-8000-000000000000.jsonl');
  await withDocCore(async (core) => {
    const pi = await mountIndex(cleanup, 'core-worker', {
      HC_TERMINAL_SOCKET: core.socketPath,
      HC_TERMINAL_ID: 't2',
      PI_CODING_AGENT_DIR: agentDir,
      PI_SESSION_FILE: sessionFile,
      PIHER_DELEGATION: JSON.stringify({ taskId: 'task-steer', description: 'steer worker', role: 'worker' }),
    });
    const ctx = { cwd, sessionManager: { getBranch: () => [], getSessionFile: () => sessionFile } };
    try {
      await fire(pi, 'session_start', { reason: 'new' }, ctx);
      await waitFor(() => core.subscriptions.length === 1);
      assert.equal(core.subscriptions.length, 1, 'the worker holds one document subscription');
      // S24/S23: the subscription is a connection of its own — a `terminal`-scoped one never sees a
      // `doc` event, and the subscription carries only notifications. E10: it also names the one
      // document this worker is steered at, instead of taking the whole core's documents.
      assert.deepEqual(core.subscriptions[0]!.params, { docs: ['piher.cmd.t2'] }, 'the subscription names its command document');
      assert.ok(core.calls.some((c) => c.method === 'events.subscribe'), 'subscribed over the core socket');

      // The master sends while the worker is mid-tool-call.
      await fire(pi, 'turn_start');
      await fire(pi, 'tool_execution_start', { toolCallId: 'c1', toolName: 'bash' });
      const version = core.write('piher.cmd.t2', {
        id: 'cmd-1', taskId: 'task-steer', type: 'follow_up',
        text: 'stop and report what you have', deliverAs: 'steer',
      });
      assert.equal(version, 1);

      await waitFor(() => pi.userSent.length === 1);
      assert.equal(pi.userSent.length, 1, 'the command reached pi while the tool call was in flight');
      // S15: pi's own steering mode is what puts it at the next tool gap; the turn had not ended here
      // (no tool_execution_end, no agent_settled), so nothing waited for the turn to finish.
      assert.deepEqual(pi.userSent[0], {
        content: 'stop and report what you have',
        opts: { deliverAs: 'steer', triggerTurn: true },
      });
      // S11: the worker clears what it applied, guarded by the version it read — a command left
      // behind would be applied again by a restarted worker, which has no memory of ids.
      await waitFor(() => core.read('piher.cmd.t2')?.value === null);
      assert.equal(core.read('piher.cmd.t2')?.value, null, 'the applied command is cleared');
      assert.equal(core.read('piher.cmd.t2')?.version, 2, 'the clear is compare-and-swap, not an overwrite');
      const clears = core.calls.filter((c) => c.method === 'doc.set' && c.params.value === null);
      assert.equal(clears.length, 1, 'one CAS clear');
      assert.equal(clears[0]!.params.version, 1, 'cleared against the version it read');

      // A repeat notification for the same (now cleared) document applies nothing twice.
      core.subscriptions[0]!.notify('piher.cmd.t2', 2);
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(pi.userSent.length, 1, 'a re-read never applies the same command twice');

      // Another document's event is not ours. A core that reads `docs` never sends it here; an older
      // core ignores the filter and delivers every document, so hand this one in directly — the name
      // check is what keeps it out.
      core.subscriptions[0]!.notify('piher.cmd.t9', 1);
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(pi.userSent.length, 1, 'another worker’s command is ignored');

      // S3: an address outlives the worker that had it. A command written for another task — a
      // leftover steer for a previous generation at this address — is not applied here.
      core.write('piher.cmd.t2', {
        id: 'cmd-stale', taskId: 'task-from-another-life', type: 'follow_up',
        text: 'steer an unrelated worker', deliverAs: 'steer',
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(pi.userSent.length, 1, 'a command for another task is refused');

      // A value that is not a command is never handed to pi (a foreign or half-written document).
      core.write('piher.cmd.t2', { text: 'no id, no deliverAs' });
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(pi.userSent.length, 1, 'a value that is not a command is not applied');

      // A second command after the first is applied again — the id, not the position, is the identity.
      core.write('piher.cmd.t2', {
        id: 'cmd-2', taskId: 'task-steer', type: 'follow_up', text: 'now summarize', deliverAs: 'followUp',
      });
      await waitFor(() => pi.userSent.length === 2);
      assert.deepEqual(pi.userSent[1], { content: 'now summarize', opts: { deliverAs: 'followUp', triggerTurn: true } });

      // The subscription dies with the session: nothing is left watching the core.
      await fire(pi, 'session_shutdown');
      await waitFor(() => core.subscriptions.length === 0);
      assert.equal(core.subscriptions.length, 0, 'the session closed its subscription');
      const before = core.calls.length;
      core.write('piher.cmd.t2', {
        id: 'cmd-3', taskId: 'task-steer', type: 'follow_up', text: 'after shutdown', deliverAs: 'steer',
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(pi.userSent.length, 2, 'no command is applied after the session ends');
      assert.equal(core.calls.length, before, 'the closed watch stops reading the core');
    } finally {
      await fire(pi, 'session_shutdown');
    }
  });
}));

test('P3: a steer pi never took is not latched, and a clear that fails is neither silent nor repeated', withCleanup(async (cleanup) => {
  const agentDir = cleanup.tempDir('piher-steer-host-agent').path;
  const cwd = cleanup.tempDir('piher-steer-host-cwd').path;
  const sessionFile = join(agentDir, '2026-01-01T00-00-00-000Z_dddddddd-0000-4000-8000-000000000000.jsonl');
  const command = (id: string, text: string) => ({
    id, taskId: 'task-host', type: 'follow_up', text, deliverAs: 'steer',
  });
  await withDocCore(async (core) => {
    const pi = await mountIndex(cleanup, 'core-worker', {
      HC_TERMINAL_SOCKET: core.socketPath,
      HC_TERMINAL_ID: 't2',
      PI_CODING_AGENT_DIR: agentDir,
      PI_SESSION_FILE: sessionFile,
      PIHER_DELEGATION: JSON.stringify({ taskId: 'task-host', description: 'host probe', role: 'worker' }),
    });
    const ctx = { cwd, sessionManager: { getBranch: () => [], getSessionFile: () => sessionFile } };
    const errors: string[] = [];
    const realError = console.error;
    console.error = (message?: unknown) => { errors.push(String(message)); };
    try {
      await fire(pi, 'session_start', { reason: 'new' }, ctx);
      await waitFor(() => core.subscriptions.length === 1);

      // A host that cannot take a message: the id must NOT latch, or the next read would classify the
      // command as already applied and clear it without ever delivering it.
      const realSend = pi.sendUserMessage;
      (pi as unknown as { sendUserMessage?: unknown }).sendUserMessage = undefined;
      core.write('piher.cmd.t2', command('cmd-host-1', 'never delivered'));
      await waitFor(() => errors.some((line) => /was not handed to pi/.test(line)));
      assert.ok(errors.some((line) => /was not handed to pi/.test(line)), 'the failure is logged, not swallowed');
      assert.equal(pi.userSent.length, 0, 'nothing reached pi');
      assert.deepEqual((core.read('piher.cmd.t2')?.value as { id?: string } | null)?.id, 'cmd-host-1',
        'the command stays in the core, unlatched');

      // The host comes back: the same command is applied on the next notification, and only then is
      // it cleared.
      (pi as unknown as { sendUserMessage?: unknown }).sendUserMessage = realSend;
      core.subscriptions[0]!.notify('piher.cmd.t2', core.read('piher.cmd.t2')!.version);
      await waitFor(() => pi.userSent.length === 1);
      assert.equal(pi.userSent[0]!.content, 'never delivered');
      await waitFor(() => core.read('piher.cmd.t2')?.value === null);

      // A clear the core refuses is retried, so an applied steer does not stay behind for a restarted
      // worker (which has no memory of ids) to apply a second time.
      const clearsBefore = core.calls.filter((c) => c.method === 'doc.set' && c.params.value === null).length;
      core.faults.clears = 1;
      core.write('piher.cmd.t2', command('cmd-host-2', 'applied once'));
      await waitFor(() => pi.userSent.length === 2);
      await waitFor(() => core.read('piher.cmd.t2')?.value === null);
      assert.equal(core.read('piher.cmd.t2')?.value, null, 'the retried clear lands');
      const clears = core.calls.filter((c) => c.method === 'doc.set' && c.params.value === null).length;
      assert.equal(clears - clearsBefore, 2,
        'the refused clear was retried exactly once more, not given up on');

      // A clear that cannot land at all is reported, and the latched id keeps the worker from applying
      // the same steer twice while the document still holds it.
      core.faults.clears = 99;
      core.write('piher.cmd.t2', command('cmd-host-3', 'applied but stuck'));
      await waitFor(() => pi.userSent.length === 3);
      await waitFor(() => errors.some((line) => /could not be cleared/.test(line)));
      assert.ok(errors.some((line) => /would apply it again/.test(line)),
        'a clear that fails says what it costs');
      assert.equal((core.read('piher.cmd.t2')?.value as { id?: string } | null)?.id, 'cmd-host-3',
        'the document still holds the command');
      core.faults.clears = 0;
      core.subscriptions[0]!.notify('piher.cmd.t2', core.read('piher.cmd.t2')!.version);
      await waitFor(() => core.read('piher.cmd.t2')?.value === null);
      assert.equal(pi.userSent.length, 3, 'the same command is never applied twice in this process');
      assert.equal(core.read('piher.cmd.t2')?.value, null,
        'and once it can be cleared, the duplicate path clears it without applying it again');
    } finally {
      console.error = realError;
      await fire(pi, 'session_shutdown');
    }
  });
}));

test('P3/S26: a worker with no delegation identity refuses every command', withCleanup(async (cleanup) => {
  // A pane a person started by hand can sit at an address that once held another task, with that
  // task's steer still in the core. The task id in the value is what tells it apart — and a worker
  // that has no identity of its own cannot be the one any command was written for.
  const agentDir = cleanup.tempDir('piher-no-identity-agent').path;
  const cwd = cleanup.tempDir('piher-no-identity-cwd').path;
  const sessionFile = join(agentDir, '2026-01-01T00-00-00-000Z_eeeeeeee-0000-4000-8000-000000000000.jsonl');
  await withDocCore(async (core) => {
    // No PIHER_DELEGATION and no worker marker: `isSubagent` is true, the identity is null.
    const pi = await mountIndex(cleanup, 'core-worker', {
      HC_TERMINAL_SOCKET: core.socketPath,
      HC_TERMINAL_ID: 't2',
      PI_CODING_AGENT_DIR: agentDir,
      PI_SESSION_FILE: sessionFile,
    });
    const ctx = { cwd, sessionManager: { getBranch: () => [], getSessionFile: () => sessionFile } };
    try {
      await fire(pi, 'session_start', { reason: 'new' }, ctx);
      await waitFor(() => core.subscriptions.length === 1);
      core.write('piher.cmd.t2', {
        id: 'cmd-leftover', taskId: 'task-from-before', type: 'follow_up',
        text: 'steer the worker that used to be here', deliverAs: 'steer',
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(pi.userSent.length, 0, 'a command for a task this worker is not is never applied');
      assert.equal((core.read('piher.cmd.t2')?.value as { id?: string } | null)?.id, 'cmd-leftover',
        'and it is left alone rather than cleared by a stranger');
    } finally {
      await fire(pi, 'session_shutdown');
    }
  });
}));
