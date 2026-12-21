/**
 * Integration at the composition root against a configured machine: `run` on the machine addresses
 * its terminal `machine/t7`, `exec`/`file`/`put` cross the core wire and work on that machine's
 * filesystem, and local exec/file/put are refused before any core call.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import extension from '../../src/index.ts';
import { TERMINAL_NOTICE_CUSTOM_TYPE } from '../../src/terminal-core.ts';
import { fakePi, fire, testSocketPath, withCleanup, type FakePi } from '../test-utils.ts';

const MACHINE = 'rohan';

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
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
}

interface MachineCore {
  socketPath: string;
  calls: Array<{ method: string; params: Record<string, unknown> }>;
}

async function withMachineCore(
  remoteRoot: string,
  uploadDir: string,
  body: (core: MachineCore) => Promise<void>,
): Promise<void> {
  const socketPath = testSocketPath('piher-machine-core');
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
        const fail = (kind: string, message: string, hint = ''): void => {
          sock.end(`${JSON.stringify({
            jsonrpc: '2.0', id: req.id, error: { code: -32000, message, data: { kind, ...(hint ? { hint } : {}) } },
          })}\n`);
        };
        const checkMachine = (): string | null => {
          const on = typeof req.params.on === 'string' ? req.params.on : null;
          if (on !== MACHINE) {
            fail('machine_unknown', `unknown machine "${on ?? ''}"`, `machines: ${MACHINE}`);
            return null;
          }
          return on;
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
        if (req.method === 'machine.list') {
          reply({
            machines: [{
              name: MACHINE, target: 'local', id: 'machine-id', host: 'localhost', version: '0.1.22', state: 'connected',
            }],
          });
          continue;
        }
        if (req.method === 'terminal.run') {
          const on = typeof req.params.on === 'string' ? req.params.on : null;
          if (on !== null && on !== MACHINE) {
            fail('machine_unknown', `unknown machine "${on}"`, `machines: ${MACHINE}`);
            continue;
          }
          const id = on === MACHINE ? `${MACHINE}/t${++nextId}` : `t${++nextId}`;
          const argv = Array.isArray(req.params.argv) ? req.params.argv.map(String) : [];
          const cwd = typeof req.params.cwd === 'string' ? req.params.cwd : remoteRoot;
          const env = on === MACHINE
            ? { ...process.env, ...((req.params.env ?? {}) as Record<string, string>), HOME: remoteRoot }
            : req.params.env && typeof req.params.env === 'object'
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
          broadcast(id, 'created', wire(rec));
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
          records.delete(String(req.params.terminal ?? ''));
          reply({});
          continue;
        }
        if (req.method === 'terminal.read') {
          reply({ text: '', complete: true });
          continue;
        }
        if (req.method === 'terminal.put') {
          const terminal = String(req.params.terminal ?? '');
          if (!records.has(terminal)) {
            fail('not_found', `no terminal ${terminal}`);
            continue;
          }
          const name = String(req.params.name ?? 'file');
          const data = Buffer.from(String(req.params.data ?? ''), 'base64');
          const landed = resolve(uploadDir, name);
          mkdirSync(dirname(landed), { recursive: true });
          writeFileSync(landed, data);
          reply({ path: landed, bytes: data.length });
          continue;
        }
        if (req.method === 'machine.exec') {
          if (checkMachine() === null) continue;
          const argv = Array.isArray(req.params.argv) ? req.params.argv.map(String) : [];
          const cwd = typeof req.params.cwd === 'string' ? req.params.cwd : remoteRoot;
          const env = { ...process.env, ...((req.params.env ?? {}) as Record<string, string>) };
          const timeout = typeof req.params.timeout === 'number' ? req.params.timeout * 1000 : undefined;
          const result = spawnSync(argv[0]!, argv.slice(1), {
            cwd,
            env,
            encoding: 'utf8',
            ...(timeout !== undefined ? { timeout } : {}),
          });
          reply({
            stdout: Buffer.from(result.stdout ?? '', 'utf8').toString('base64'),
            stderr: Buffer.from(result.stderr ?? '', 'utf8').toString('base64'),
            code: result.status,
            signal: result.signal === null ? null : 1,
            ms: 5,
            truncated: false,
            timed_out: false,
          });
          continue;
        }
        if (req.method === 'file.read') {
          if (checkMachine() === null) continue;
          const path = resolve(typeof req.params.cwd === 'string' ? req.params.cwd : remoteRoot, String(req.params.path ?? ''));
          const text = readFileSync(path, 'utf8');
          const lines = text === '' ? [] : text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
          const first = typeof req.params.offset === 'number' ? Math.max(1, Math.floor(req.params.offset)) : 1;
          const limit = typeof req.params.limit === 'number' ? Math.floor(req.params.limit) : lines.length;
          const slice = lines.slice(first - 1, first - 1 + limit);
          reply({
            text: slice.join(''),
            first: slice.length === 0 ? 0 : first,
            last: slice.length === 0 ? 0 : first + slice.length - 1,
            lines: lines.length,
          });
          continue;
        }
        if (req.method === 'file.write') {
          if (checkMachine() === null) continue;
          const path = resolve(typeof req.params.cwd === 'string' ? req.params.cwd : remoteRoot, String(req.params.path ?? ''));
          const data = Buffer.from(String(req.params.data ?? ''), 'base64');
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, data);
          reply({ path, bytes: data.length });
          continue;
        }
        if (req.method === 'file.edit') {
          if (checkMachine() === null) continue;
          const path = resolve(typeof req.params.cwd === 'string' ? req.params.cwd : remoteRoot, String(req.params.path ?? ''));
          const original = readFileSync(path, 'utf8');
          const edits = Array.isArray(req.params.edits)
            ? (req.params.edits as Array<{ old: string; new: string }>)
            : [];
          let valid = true;
          for (const edit of edits) {
            const occurrences = edit.old === '' ? 0 : original.split(edit.old).length - 1;
            if (occurrences !== 1) {
              fail('conflict', `old text must be found exactly once: ${JSON.stringify(edit.old)}`);
              valid = false;
              break;
            }
          }
          if (!valid) continue;
          let next = original;
          for (const edit of edits) next = next.replace(edit.old, edit.new);
          writeFileSync(path, next);
          reply({ path, bytes: Buffer.byteLength(next) });
          continue;
        }
        reply({});
      }
    });
  });
  const { promise: listening, resolve: listen } = Promise.withResolvers<void>();
  server.listen(socketPath, listen);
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

test('configured machine: remote run, exec, file and put cross the core wire and local targets are refused', withCleanup(async (cleanup) => {
  const workspace = cleanup.tempDir('machine-ws');
  const remoteRoot = cleanup.tempDir('machine-remote').path;
  const uploadDir = cleanup.tempDir('machine-upload').path;
  await withMachineCore(remoteRoot, uploadDir, async (core) => {
    const env = cleanup.env();
    for (const key of [
      'PIHER_SUBAGENT', 'PIHER_DELEGATE', 'PIHER_AGENT_MANIFEST', 'PIHER_AGENT_BASE',
      'PIHER_DELEGATION', 'PI_SESSION_FILE', 'PI_SESSION_ID',
    ]) env.delete(key);
    env.set('HC_TERMINAL_SOCKET', core.socketPath);
    env.set('HC_TERMINAL_ID', 't0');
    env.set('PI_CODING_AGENT_DIR', cleanup.tempDir('machine-agent').path);
    const localLogs = cleanup.tempDir('machine-logs').path;
    env.set('PIHER_TERMINALS_DIR', localLogs);
    const pi = fakePi();
    await extension(pi as never);
    try {
      const execute = pi.tools.get('terminal')!.execute!;
      const call = async (params: Record<string, unknown>) => {
        const result = await execute('tc', params, undefined, undefined, { cwd: workspace.path }) as {
          content: Array<{ text: string }>;
          details?: Record<string, unknown>;
        };
        return { text: result.content.map((block) => block.text).join('\n'), details: result.details ?? {} };
      };
      const callRejects = async (params: Record<string, unknown>): Promise<string> => {
        try {
          await call(params);
        } catch (err) {
          return (err as Error).message;
        }
        throw new Error('expected the terminal tool to fail');
      };

      // Remote run: the terminal address is machine/t7, its exit notice carries code and output.
      const started = await call({
        action: 'run', command: 'echo remote-alpha; exit 5', name: 'remotejob', machine: MACHINE, cwd: remoteRoot,
      });
      const handle = String(started.details.handle);
      assert.match(handle, /^remotejob@rohan\/t\d+$/);
      assert.match(started.text, /remotejob@rohan\/t\d+ started/);
      assert.ok(core.calls.some((entry) => entry.method === 'terminal.run' && entry.params.on === MACHINE));
      await waitFor(() => terminalNotices(pi).length > 0);
      const notice = terminalNotices(pi)[0]!;
      assert.match(notice.content, /exited with code 5/);
      assert.match(notice.content, /remote-alpha/);
      assert.equal(notice.details.exitCode, 5);
      const remoteLog = String(started.details.logPath);
      assert.match(remoteLog, /^\.piher-terminals\//);
      assert.equal(remoteLog.includes(localLogs), false, 'the remote log path is not the local log directory');
      assert.ok(existsSync(resolve(remoteRoot, remoteLog)), 'the log lives on the machine');
      assert.deepEqual(readdirSync(localLogs), [], 'a remote run creates no local log');
      const read = await call({ action: 'read', terminal: handle, mode: 'tail', lines: 5 });
      assert.match(read.text, /remote-alpha/);

      // A remote run without cwd lets core use the machine home; no local env travels.
      const noCwd = await call({ action: 'run', command: 'echo no-cwd-ok; exit 2', name: 'nocwd', machine: MACHINE });
      const noCwdCall = [...core.calls].reverse().find((entry) => entry.method === 'terminal.run')!;
      assert.equal('cwd' in noCwdCall.params, false, 'remote run without cwd omits cwd');
      assert.equal('env' in noCwdCall.params, false, 'remote run sends no local environment');
      assert.match(String(noCwd.details.handle), /^nocwd@rohan\/t\d+$/);
      await waitFor(() => terminalNotices(pi).length >= 2);
      const noCwdNotice = terminalNotices(pi).find((entry) => String(entry.details.handle).startsWith('nocwd@'))!;
      assert.match(noCwdNotice.content, /no-cwd-ok/);
      assert.equal(noCwdNotice.details.exitCode, 2);

      // exec: exact stdout/exit code and no terminal created.
      const runsBefore = core.calls.filter((entry) => entry.method === 'terminal.run').length;
      const exec = await call({
        action: 'exec', machine: MACHINE, argv: ['sh', '-c', 'printf exact-out; exit 3'], cwd: remoteRoot,
      });
      const runsAfter = core.calls.filter((entry) => entry.method === 'terminal.run').length;
      assert.match(exec.text, /exact-out/);
      assert.match(exec.text, /exit code 3/);
      assert.equal(exec.details.stdout, 'exact-out');
      assert.equal(exec.details.exitCode, 3);
      assert.equal(runsAfter, runsBefore, 'exec creates no terminal');

      // file: write, read and edit round-trip; an absent old text refuses and writes nothing.
      const filePath = resolve(remoteRoot, 'notes.txt');
      const written = await call({
        action: 'file', op: 'write', machine: MACHINE, cwd: remoteRoot, path: 'notes.txt', data: 'alpha\nbeta\n',
      });
      assert.equal(written.details.path, filePath);
      assert.equal(readFileSync(filePath, 'utf8'), 'alpha\nbeta\n');
      const fileRead = await call({
        action: 'file', op: 'read', machine: MACHINE, cwd: remoteRoot, path: 'notes.txt',
      });
      assert.equal(fileRead.text, 'alpha\nbeta\n');
      assert.equal(fileRead.details.lines, 2);
      await call({
        action: 'file', op: 'edit', machine: MACHINE, cwd: remoteRoot, path: 'notes.txt',
        edits: [{ old: 'beta', new: 'gamma' }],
      });
      assert.equal(readFileSync(filePath, 'utf8'), 'alpha\ngamma\n');
      const before = readFileSync(filePath, 'utf8');
      const editErr = await callRejects({
        action: 'file', op: 'edit', machine: MACHINE, cwd: remoteRoot, path: 'notes.txt',
        edits: [{ old: 'alpha', new: 'A' }, { old: 'absent', new: 'x' }],
      });
      assert.match(editErr, /exactly once/);
      assert.equal(readFileSync(filePath, 'utf8'), before, 'a failed edit leaves the file untouched');

      // put: the local file lands on the terminal's machine and the path is reported.
      const localFile = resolve(workspace.path, 'payload.txt');
      writeFileSync(localFile, 'payload\n');
      const holder = await call({
        action: 'run', command: 'sleep 30', name: 'holder', machine: MACHINE, cwd: remoteRoot,
      });
      const put = await call({ action: 'put', terminal: String(holder.details.handle), path: localFile });
      const landed = String(put.details.path);
      assert.match(put.text, new RegExp(landed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.equal(landed, resolve(uploadDir, 'payload.txt'));
      assert.equal(readFileSync(landed, 'utf8'), 'payload\n');
      await call({ action: 'kill', terminal: String(holder.details.handle) });

      // Local targets are refused naming the built-in tools, before the core.
      const callsBeforeLocal = core.calls.length;
      const execLocal = await callRejects({ action: 'exec', argv: ['echo', 'hi'] });
      assert.match(execLocal, /bash/);
      for (const op of ['read', 'write', 'edit'] as const) {
        const params = op === 'read'
          ? { action: 'file', op, path: 'x' }
          : op === 'write'
            ? { action: 'file', op, path: 'x', data: 'd' }
            : { action: 'file', op, path: 'x', edits: [{ old: 'a', new: 'b' }] };
        const refused = await callRejects(params);
        assert.match(refused, /read/);
        assert.match(refused, /write/);
        assert.match(refused, /edit/);
      }
      const localRun = await call({ action: 'run', command: 'sleep 30', name: 'localholder', cwd: workspace.path });
      const localCalls = core.calls.length;
      const putLocal = await callRejects({ action: 'put', terminal: String(localRun.details.handle), path: localFile });
      assert.match(putLocal, /local terminal/i);
      assert.equal(core.calls.length, localCalls, 'a local put never reaches the core');
      await call({ action: 'kill', terminal: String(localRun.details.handle) });
      assert.equal(core.calls.slice(callsBeforeLocal).filter((entry) => entry.method === 'machine.exec' || entry.method.startsWith('file.')).length, 0);

      const unknown = await callRejects({ action: 'exec', argv: ['echo', 'hi'], machine: 'ghost' });
      assert.match(unknown, /unknown machine "ghost"/);
      assert.match(unknown, /hc machine ls/);
    } finally {
      await fire(pi, 'session_shutdown');
    }
  });
}));
