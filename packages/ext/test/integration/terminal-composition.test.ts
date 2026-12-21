/**
 * Composition root at the plugin seam: boots the real extension against a core socket that actually
 * spawns the planned argv, and proves run/notice/read/list/kill plus the registered two-tool set.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { rmSync } from 'node:fs';
import { dirname } from 'node:path';
import extension from '../../src/index.ts';
import { TERMINAL_NOTICE_CUSTOM_TYPE } from '../../src/terminal-core.ts';
import { fakePi, fire, testSocketPath, withCleanup, type FakePi } from '../test-utils.ts';

interface Rec {
  address: string;
  name: string | null;
  state: 'live' | 'finished';
  exit_code: number | null;
  labels: Record<string, string>;
  parent: string | null;
  cwd: string;
  argv: string[];
  reason: string | null;
  turn: number;
}

function wire(rec: Rec): Record<string, unknown> {
  return {
    address: rec.address,
    name: rec.name,
    state: rec.state,
    exit_code: rec.exit_code,
    labels: rec.labels,
    parent: rec.parent,
    cwd: rec.cwd,
    argv: rec.argv,
    reason: rec.reason,
    status: { state: 'unknown' },
    created_ms: Date.now(),
    foreground: null,
    turn: rec.turn,
    title: '',
  };
}

async function waitFor(cond: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface TerminalCore {
  socketPath: string;
  calls: Array<{ method: string; params: Record<string, unknown> }>;
}

async function withTerminalCore(body: (core: TerminalCore) => Promise<void>): Promise<void> {
  const socketPath = testSocketPath('piher-terminal-core');
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const records = new Map<string, Rec>();
  const children = new Map<string, ChildProcess>();
  const sockets = new Set<{ destroy(): void }>();
  const events = new Set<{ sock: { writable: boolean; write(chunk: string): void } }>();
  let nextId = 0;
  let eventSeq = 0;

  const broadcast = (terminal: string, type: string, data: Record<string, unknown>): void => {
    eventSeq += 1;
    for (const sub of events) {
      if (!sub.sock.writable) continue;
      sub.sock.write(`${JSON.stringify({
        jsonrpc: '2.0',
        method: 'event',
        params: { seq: eventSeq, terminal, type, data },
      })}\n`);
    }
  };

  const killTree = (child: ChildProcess): void => {
    if (child.pid === undefined) return;
    try {
      if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  };

  const server = createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => { sockets.delete(sock); });
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const req = JSON.parse(buf.slice(0, idx)) as { id: number; method: string; params: Record<string, unknown> };
        buf = buf.slice(idx + 1);
        calls.push({ method: req.method, params: req.params });
        const reply = (result: unknown): void => {
          sock.end(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result })}\n`);
        };
        const fail = (kind: string, message: string): void => {
          sock.end(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message, data: { kind } } })}\n`);
        };
        if (req.method === 'events.subscribe') {
          events.add({ sock });
          sock.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: req.id,
            result: { channel: null, seq: eventSeq, terminals: [...records.values()].map(wire) },
          })}\n`);
          continue;
        }
        if (req.method === 'terminal.run') {
          const id = `t${++nextId}`;
          const argv = Array.isArray(req.params.argv) ? req.params.argv.map(String) : [];
          const cwd = typeof req.params.cwd === 'string' ? req.params.cwd : process.cwd();
          const env = req.params.env && typeof req.params.env === 'object'
            ? req.params.env as Record<string, string>
            : { ...process.env } as Record<string, string>;
          const labels: Record<string, string> = {};
          if (req.params.labels && typeof req.params.labels === 'object') {
            for (const [k, v] of Object.entries(req.params.labels as Record<string, unknown>)) {
              if (typeof v === 'string') labels[k] = v;
            }
          }
          const rec: Rec = {
            address: id,
            name: typeof req.params.name === 'string' ? req.params.name : null,
            state: 'live',
            exit_code: null,
            labels,
            parent: typeof req.params.parent === 'string' ? req.params.parent : null,
            cwd,
            argv,
            reason: null,
            turn: 0,
          };
          records.set(id, rec);
          if (argv.length > 0) {
            const child = spawn(argv[0]!, argv.slice(1), {
              cwd,
              env,
              stdio: 'ignore',
              detached: process.platform !== 'win32',
            });
            children.set(id, child);
            const finish = (code: number | null, signal: string | null): void => {
              const cur = records.get(id);
              if (!cur || cur.state === 'finished') return;
              cur.state = 'finished';
              cur.exit_code = code ?? (signal ? 1 : 0);
              cur.reason = 'exited';
              children.delete(id);
              broadcast(id, 'finished', { exit_code: cur.exit_code, reason: 'exited' });
            };
            child.on('exit', finish);
            child.on('error', () => finish(127, null));
          }
          reply(wire(rec));
          continue;
        }
        if (req.method === 'terminal.get') {
          const id = String(req.params.terminal ?? '');
          const rec = records.get(id);
          if (!rec) fail('not_found', `no terminal ${id}`);
          else reply(wire(rec));
          continue;
        }
        if (req.method === 'terminal.list') {
          reply({ terminals: [...records.values()].map(wire), hidden_finished: 0, machines: [] });
          continue;
        }
        if (req.method === 'terminal.label') {
          const id = String(req.params.terminal ?? '');
          const rec = records.get(id);
          if (rec && req.params.labels && typeof req.params.labels === 'object') {
            for (const [key, value] of Object.entries(req.params.labels as Record<string, unknown>)) {
              if (typeof value !== 'string' || value === '') delete rec.labels[key];
              else rec.labels[key] = value;
            }
          }
          reply({});
          continue;
        }
        if (req.method === 'terminal.kill') {
          const id = String(req.params.terminal ?? '');
          const child = children.get(id);
          if (child) {
            killTree(child);
            children.delete(id);
          }
          reply({});
          continue;
        }
        if (req.method === 'terminal.rm') {
          const id = String(req.params.terminal ?? '');
          records.delete(id);
          reply({});
          continue;
        }
        if (req.method === 'terminal.read') {
          reply({ text: '', complete: true });
          continue;
        }
        reply({});
      }
    });
  });
  const { promise: listening, resolve } = Promise.withResolvers<void>();
  server.listen(socketPath, resolve);
  await listening;
  try {
    await body({ socketPath, calls });
  } finally {
    for (const child of children.values()) killTree(child);
    children.clear();
    for (const sock of sockets) sock.destroy();
    sockets.clear();
    events.clear();
    server.close();
    if (process.platform !== 'win32') rmSync(dirname(socketPath), { recursive: true, force: true });
  }
}

function terminalNotices(pi: FakePi): Array<{ content: string; details: Record<string, unknown> }> {
  return pi.sent
    .filter((entry) => entry.msg.customType === TERMINAL_NOTICE_CUSTOM_TYPE)
    .map((entry) => ({
      content: String(entry.msg.content ?? ''),
      details: (entry.msg.details ?? {}) as Record<string, unknown>,
    }));
}

test('composition root: registers subagent and terminal, runs exit 3 with one notice, reads, lists and kills silently', withCleanup(async (cleanup) => {
  await withTerminalCore(async (core) => {
    const env = cleanup.env();
    for (const key of [
      'PIHER_SUBAGENT', 'PIHER_DELEGATE', 'PIHER_AGENT_MANIFEST', 'PIHER_AGENT_BASE',
      'PIHER_DELEGATION', 'PI_SESSION_FILE', 'PI_SESSION_ID',
    ]) env.delete(key);
    env.set('HC_TERMINAL_SOCKET', core.socketPath);
    env.set('HC_TERMINAL_ID', 't0');
    env.set('PI_CODING_AGENT_DIR', cleanup.tempDir('terminal-agent').path);
    const cwd = cleanup.tempDir('terminal-cwd').path;
    const pi = fakePi();
    await extension(pi as never);
    try {
      assert.deepEqual([...pi.tools.keys()].sort(), ['subagent', 'terminal'], 'the whole surface is the two tools');
      assert.equal(pi.tools.has('bg_job'), false, 'no bg_job tool remains');
      const execute = pi.tools.get('terminal')!.execute!;
      const call = async (params: Record<string, unknown>) => {
        const result = await execute('tc', params, undefined, undefined, { cwd }) as {
          content: Array<{ text: string }>;
          details?: Record<string, unknown>;
        };
        return { text: result.content.map((block) => block.text).join('\n'), details: result.details ?? {} };
      };

      const started = await call({ action: 'run', command: 'echo alpha; echo beta; exit 3', name: 'fail', cwd });
      const handle = String(started.details.handle);
      assert.match(handle, /^fail@t\d+$/);
      assert.match(started.text, /fail@t\d+ started/);

      await waitFor(() => terminalNotices(pi).length > 0);
      const notices = terminalNotices(pi);
      assert.equal(notices.length, 1, 'one exit notice');
      assert.match(notices[0]!.content, /exited with code 3/);
      assert.match(notices[0]!.content, /Last output:\nalpha\nbeta/);
      assert.equal(notices[0]!.details.exitCode, 3);

      const read = await call({ action: 'read', terminal: handle, mode: 'tail', lines: 10 });
      assert.match(read.text, /alpha/);
      assert.match(read.text, /beta/);

      const list = await call({ action: 'list' });
      assert.match(list.text, new RegExp(handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

      const sleeping = await call({ action: 'run', command: 'sleep 30', name: 'sleeper', cwd });
      const sleeperHandle = String(sleeping.details.handle);
      assert.match(sleeperHandle, /^sleeper@t\d+$/);
      const killed = await call({ action: 'kill', terminal: sleeperHandle });
      assert.match(killed.text, new RegExp(`stopped ${sleeperHandle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      assert.equal(terminalNotices(pi).length, 1, 'kill notifies nothing');
      const listAfter = await call({ action: 'list' });
      assert.doesNotMatch(listAfter.text, /sleeper@/);
      assert.ok(core.calls.some((entry) => entry.method === 'terminal.kill'));
    } finally {
      await fire(pi, 'session_shutdown');
    }
  });
}));
