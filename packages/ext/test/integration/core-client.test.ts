/** herdr-core client: wire behavior against a fake socket, error kinds, wait semantics, and the
 *  contract — every method/param piher sends must exist in the `hc schema` snapshot. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server, type Socket } from 'node:net';
import { readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { CoreClient, CoreDocWatch, CoreError, CoreWatch, childEnvironment, coreUnavailableHint, detectCoreEnv, subtreeOf } from '../../src/core-client.ts';
import { terminalInfo, testSocketPath } from '../test-utils.ts';

interface Call { method: string; params: Record<string, unknown> }
type Answer = { result: unknown } | { error: { kind: string; message: string } };

async function withCore(
  answer: (call: Call) => Answer,
  body: (client: CoreClient, calls: Call[]) => Promise<void>,
): Promise<void> {
  const socketPath = testSocketPath('piher-core');
  const calls: Call[] = [];
  const server: Server = createServer((sock) => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      const req = JSON.parse(buf.slice(0, idx)) as { id: number; method: string; params: Record<string, unknown> };
      calls.push({ method: req.method, params: req.params });
      const a = answer({ method: req.method, params: req.params });
      // A notification before the reply must be skipped by id.
      sock.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'heartbeat', params: { seq: 1 } })}\n`);
      const reply = 'result' in a
        ? { jsonrpc: '2.0', id: req.id, result: a.result }
        : { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: a.error.message, data: { kind: a.error.kind, hint: 'h' } } };
      sock.end(`${JSON.stringify(reply)}\n`);
    });
  });
  const { promise: listening, resolve } = Promise.withResolvers<void>();
  server.listen(socketPath, resolve);
  await listening;
  try {
    await body(new CoreClient({ socketPath, terminalId: 't1' }), calls);
  } finally {
    server.close();
    if (process.platform !== 'win32') rmSync(dirname(socketPath), { recursive: true, force: true });
  }
}

const terminal = (over: Record<string, unknown> = {}) => ({
  address: 't2', labels: {}, argv: [], cwd: '/w', state: 'live', created_ms: 1, screen: 'exact', cols: 80, rows: 24, ...over,
});

test('detectCoreEnv needs both the socket and the terminal id', () => {
  assert.deepEqual(detectCoreEnv({ HC_TERMINAL_SOCKET: '/s', HC_TERMINAL_ID: 't3' }), { socketPath: '/s', terminalId: 't3' });
  assert.equal(detectCoreEnv({ HC_TERMINAL_ID: 't3' }), null);
  assert.equal(detectCoreEnv({ HERDR_ENV: '1', HERDR_SOCKET_PATH: '/s', HERDR_PANE_ID: 'p1' }), null);
});

test('childEnvironment forwards the caller env, drops core identity, applies overrides last', () => {
  const env = childEnvironment({ PATH: '/bin', HC_TERMINAL_ID: 't1', HC_SCOPE: 'x', KEY: 'a', GONE: undefined }, { KEY: 'b' });
  assert.deepEqual(env, { PATH: '/bin', KEY: 'b' });
});

test('getTerminal decodes status/labels; not_found → null; other kinds throw CoreError', async () => {
  await withCore((c) => {
    if (c.params.terminal === 't9') return { error: { kind: 'not_found', message: 'no terminal t9' } };
    if (c.params.terminal === 't8') return { error: { kind: 'unavailable', message: 'lost' } };
    return { result: terminal({ status: { state: 'blocked', kind: 'question', msg: 'Pick one?' }, labels: { 'piher.demo': '/s.jsonl' }, parent: 't1' }) };
  }, async (client) => {
    const t = await client.getTerminal('t2');
    assert.equal(t?.status, 'blocked'); assert.equal(t?.statusKind, 'question'); assert.equal(t?.statusMsg, 'Pick one?');
    assert.equal(t?.labels['piher.demo'], '/s.jsonl'); assert.equal(t?.parent, 't1');
    assert.equal(await client.getTerminal('t9'), null);
    await assert.rejects(client.getTerminal('t8'), (err: unknown) => err instanceof CoreError && err.kind === 'unavailable');
  });
});

test('an unreported or unknown status word decodes as unknown', async () => {
  await withCore(() => ({ result: { terminals: [terminal(), terminal({ address: 't3', status: { state: 'thinking' } })], hidden_finished: 0, machines: [] } }),
    async (client) => {
      assert.deepEqual((await client.listTerminals()).map((t) => t.status), ['unknown', 'unknown']);
    });
});

test('descendants: the whole subtree from one listing of parent edges, deepest first (S17)', async () => {
  // The core has no subtree query and `hc ls --json` drops `parent`, but `terminal.list` carries it, so
  // the tree is one read and a walk — not one request per level.
  const tree = [
    terminal({ address: 't0' }),
    terminal({ address: 't1', parent: 't0' }),
    terminal({ address: 't2', parent: 't0' }),
    terminal({ address: 't4', parent: 't1' }),
    terminal({ address: 't5', parent: 't4' }),
    terminal({ address: 't6', parent: 't1', state: 'finished' }),
    terminal({ address: 't9', parent: 'someone-else' }),
  ];
  await withCore(() => ({ result: { terminals: tree, hidden_finished: 0, machines: [] } }), async (client) => {
    // Deepest first, so a caller killing in order never orphans a child under a dead parent. The
    // finished terminal needs no reaping, and another tree's work is not this one's.
    assert.deepEqual((await client.descendants('t0')).map((t) => t.id), ['t5', 't4', 't1', 't2']);
    assert.deepEqual((await client.descendants('t2')).map((t) => t.id), [], 'a leaf has nothing below it');
  });
});

test('subtreeOf: sibling trees stay apart, a cycle cannot hang the walk, depth is unbounded', () => {
  const t = (id: string, parent: string | null, state: 'live' | 'finished' = 'live') => terminalInfo({ id, parent, state });
  assert.deepEqual(subtreeOf([t('a', null), t('b', 'a'), t('c', 'b'), t('d', 'c')], 'a').map((x) => x.id),
    ['d', 'c', 'b'], 'three levels down is still one walk');
  assert.deepEqual(subtreeOf([t('a', null), t('b', 'a'), t('c', 'other')], 'a').map((x) => x.id), ['b'],
    'another tree\'s child is not mine');
  assert.deepEqual(subtreeOf([t('a', 'b'), t('b', 'a')], 'a').map((x) => x.id), ['b'],
    'a parent cycle the core should never report still terminates');
  assert.deepEqual(subtreeOf([t('a', null), t('b', 'a', 'finished')], 'a').map((x) => x.id), [],
    'a finished terminal is not running, so there is nothing to reap');
  assert.deepEqual(subtreeOf([t('a', null), t('b', 'a')], 'nobody').map((x) => x.id), [],
    'an unknown id has no subtree');
});

test('send: the core\'s own started/status/turn come back, and a missing word is null', async () => {
  const answers: Answer[] = [
    { result: { started: true, status: 'working', turn: 1 } },
    // The measured lost send (spec S22): null started, idle status, turn unchanged.
    { result: { started: null, status: 'idle', turn: 0 } },
    // A frame that says nothing usable is not a delivery either.
    { result: {} },
  ];
  await withCore(() => answers.shift()!, async (client) => {
    assert.deepEqual(await client.send('t2', 'go'), { started: true, status: 'working', turn: 1 });
    assert.deepEqual(await client.send('t2', 'go'), { started: null, status: 'idle', turn: 0 });
    assert.deepEqual(await client.send('t2', 'go'), { started: null, status: null, turn: 0 });
  });
});

test('waitTerminal: idle/status, output, children and refusals decode to one shape', async () => {
  const answers: Answer[] = [
    { result: { terminal: 't2', ended: true, reason: 'status', status: 'idle', turn: 2, children: [] } },
    { result: { terminal: 't2', ended: true, reason: 'output', status: 'working', turn: 2, children: [] } },
    {
      result: {
        terminal: 't0', ended: false, reason: 'timeout', status: 'working', turn: 1,
        children: [{ terminal: 't2', ended: true, reason: 'exit', exit_code: 3, status: null, turn: 1, children: [] }],
      },
    },
    { result: { terminal: 't2', ended: false, reason: 'message', status: 'working', turn: 2, from: 't0', children: [] } },
    { error: { kind: 'finished', message: 'over' } },
  ];
  await withCore(() => answers.shift()!, async (client, calls) => {
    assert.deepEqual(await client.waitTerminal({ terminal: 't2', timeoutMs: 1000 }), {
      terminal: 't2', ended: true, reason: 'status', status: 'idle', exitCode: null, turn: 2, from: null, children: [],
    });
    assert.deepEqual(await client.waitTerminal({ terminal: 't2', output: 'READY', timeoutMs: 1000 }), {
      terminal: 't2', ended: true, reason: 'output', status: 'working', exitCode: null, turn: 2, from: null, children: [],
    });
    assert.equal(calls[1]!.params.output, 'READY');
    assert.deepEqual(await client.waitTerminal({ children: 'any', timeoutMs: 1000 }), {
      terminal: 't0', ended: false, reason: 'timeout', status: 'working', exitCode: null, turn: 1, from: null,
      children: [{ terminal: 't2', ended: true, reason: 'exit', status: null, exitCode: 3, turn: 1, from: null, children: [] }],
    });
    assert.equal(calls[2]!.params.children, 'any');
    assert.equal('terminal' in calls[2]!.params, false);
    assert.deepEqual(await client.waitTerminal({ terminal: 't2', timeoutMs: 1000 }), {
      terminal: 't2', ended: false, reason: 'message', status: 'working', exitCode: null, turn: 2, from: 't0', children: [],
    });
    const unavailable = await client.waitTerminal({ terminal: 't2', timeoutMs: 1000 });
    assert.equal(unavailable.reason, 'unavailable');
    assert.equal(unavailable.unavailable, true);
    assert.equal(unavailable.ended, false);
    assert.match((unavailable as { error?: string }).error ?? '', /finished: over/);
  });
});

test('setLabels removes with an empty value and never throws; run defaults the parent to this terminal', async () => {
  await withCore((c) => (c.method === 'terminal.label' ? { error: { kind: 'not_found', message: 'gone' } } : { result: terminal() }),
    async (client, calls) => {
      await client.setLabels({ 'piher.demo': '▶1', 'piher.lock.x': null });
      assert.deepEqual(calls[0]!.params.labels, { 'piher.demo': '▶1', 'piher.lock.x': '' });
      await client.setLabels({});
      assert.equal(calls.length, 1, 'an empty patch sends nothing');

      await client.run({ argv: ['pi'], noNotify: true });
      assert.equal(calls[1]!.params.parent, 't1'); assert.equal(calls[1]!.params.no_notify, true);
      await client.run({ parent: null });
      assert.equal(calls[2]!.params.no_parent, true); assert.equal('parent' in calls[2]!.params, false);
      await client.run({ argv: ['pi'], keep: true, rm: true });
      assert.equal(calls[3]!.params.keep, true);
      assert.equal(calls[3]!.params.rm, true);
      assert.equal('outlive_parent' in calls[3]!.params, false);
    });
});

test('kill/remove tolerate a terminal that is already gone', async () => {
  await withCore((c) => ({ error: { kind: c.method === 'terminal.kill' ? 'finished' : 'not_found', message: 'gone' } }), async (client) => {
    await client.kill('t2');
    await client.remove('t2');
  });
});

test('machines: run on, machine.exec, file.* and terminal.put wire shapes and decoding', async () => {
  await withCore((c) => {
    if (c.method === 'terminal.run') return { result: terminal({ address: 'rohan/t7' }) };
    if (c.method === 'machine.exec') {
      return {
        result: {
          stdout: Buffer.from('out\n').toString('base64'),
          stderr: Buffer.from('err\n').toString('base64'),
          code: 3, signal: null, ms: 12, truncated: false, timed_out: false,
        },
      };
    }
    if (c.method === 'file.read') return { result: { text: 'alpha\n', first: 1, last: 1, lines: 1 } };
    if (c.method === 'file.write') return { result: { path: '/w/a.txt', bytes: 6 } };
    if (c.method === 'file.edit') return { result: { path: '/w/a.txt', bytes: 7 } };
    if (c.method === 'terminal.put') return { result: { path: '/remote/drop/a.txt', bytes: 6 } };
    return { result: {} };
  }, async (client, calls) => {
    const remote = await client.run({ argv: ['pi'], on: 'rohan' });
    assert.equal(remote.id, 'rohan/t7');
    assert.equal(calls[0]!.params.on, 'rohan');
    assert.equal('parent' in calls[0]!.params, false, 'the core defaults a remote terminal parent to the caller');

    const exec = await client.machineExec({
      on: 'rohan', argv: ['sh', '-c', 'printf out'], cwd: '/w', env: { A: '1' }, timeout: 12,
    });
    assert.deepEqual(exec, {
      stdout: 'out\n', stderr: 'err\n', code: 3, signal: null, truncated: false, timedOut: false, ms: 12,
    });
    assert.deepEqual(calls[1]!.params, {
      on: 'rohan', argv: ['sh', '-c', 'printf out'], cwd: '/w', env: { A: '1' }, timeout: 12,
    });

    const read = await client.fileRead({ on: 'rohan', path: 'a.txt', cwd: '/w', offset: 1, limit: 5 });
    assert.deepEqual(read, { text: 'alpha\n', first: 1, last: 1, lines: 1 });
    assert.deepEqual(calls[2]!.params, { on: 'rohan', path: 'a.txt', cwd: '/w', offset: 1, limit: 5 });

    const written = await client.fileWrite({ on: 'rohan', path: 'a.txt', cwd: '/w', data: 'alpha\n' });
    assert.deepEqual(written, { path: '/w/a.txt', bytes: 6 });
    assert.deepEqual(calls[3]!.params, {
      on: 'rohan', path: 'a.txt', cwd: '/w', data: Buffer.from('alpha\n').toString('base64'),
    });

    const edited = await client.fileEdit({
      on: 'rohan', path: 'a.txt', cwd: '/w', edits: [{ old: 'alpha', new: 'beta' }],
    });
    assert.deepEqual(edited, { path: '/w/a.txt', bytes: 7 });
    assert.deepEqual(calls[4]!.params, {
      on: 'rohan', path: 'a.txt', cwd: '/w', edits: [{ old: 'alpha', new: 'beta' }],
    });

    const put = await client.putFile('rohan/t7', 'a.txt', Buffer.from('payload'));
    assert.deepEqual(put, { path: '/remote/drop/a.txt', bytes: 6 });
    assert.deepEqual(calls[5]!.params, {
      terminal: 'rohan/t7', name: 'a.txt', data: Buffer.from('payload').toString('base64'),
    });
  });
});

test('machine_unknown reaches the caller as a CoreError kind', async () => {
  await withCore(() => ({ error: { kind: 'machine_unknown', message: 'unknown machine "ghost"' } }), async (client) => {
    await assert.rejects(
      client.machineExec({ on: 'ghost', argv: ['true'] }),
      (err: unknown) => err instanceof CoreError && err.kind === 'machine_unknown',
    );
  });
});

test('coreUnavailableHint: transport failures get a hint, domain errors do not', () => {
  assert.match(coreUnavailableHint(new Error('connect ENOENT /s.sock')) ?? '', /herdr-core unreachable/);
  assert.equal(coreUnavailableHint(new CoreError('terminal.get', 'not_found', 'x', null)), null);
  assert.equal(coreUnavailableHint(new Error('invalid regex')), null);
});

test('docGet/docSet: values round-trip, a stale version fails as conflict', async () => {
  let version = 0;
  await withCore((c) => {
    if (c.method === 'doc.get') return { result: { value: { taskId: 't' }, version } };
    if (version !== (c.params.version as number)) return { error: { kind: 'conflict', message: 'stale' } };
    version += 1;
    return { result: { version } };
  }, async (client) => {
    assert.deepEqual(await client.docGet('piher.rep.t2'), { value: { taskId: 't' }, version: 0 });
    assert.equal(await client.docSet('piher.rep.t2', { taskId: 't' }, 0), 1);
    await assert.rejects(
      client.docSet('piher.rep.t2', { taskId: 't' }, 0),
      (err: unknown) => err instanceof CoreError && err.kind === 'conflict',
    );
  });
});

test('docGet: a frame without a version is refused, not read as version 0', async () => {
  // Coercing a missing version to 0 would make every later compare-and-swap conflict forever.
  await withCore(() => ({ result: { value: { taskId: 't' } } }), async (client) => {
    await assert.rejects(
      client.docGet('piher.rep.t2'),
      (err: unknown) => err instanceof CoreError && err.kind === 'internal',
    );
  });
});

/* ── contract: requests stay inside the hc 0.1.16 OpenRPC snapshot ── */

interface OpenRpc { methods: Array<{ name: string; params: Array<{ name: string; required?: boolean }> }> }
const schema = JSON.parse(readFileSync(new URL('../fixtures/hc-contract.json', import.meta.url), 'utf8')) as OpenRpc;

test('contract: every request piher sends names a real method, known params, and all required ones', async () => {
  await withCore((c) => {
    if (c.method === 'terminal.list') return { result: { terminals: [], hidden_finished: 0, machines: [] } };
    if (c.method === 'terminal.read') return { result: { text: '', complete: true, how: 'screen' } };
    if (c.method === 'terminal.wait') return { result: { terminal: 't2', ended: true, reason: 'status', turn: 0, children: [], status: 'idle' } };
    if (c.method === 'terminal.interrupt') return { result: { outcome: 'stopped', key: 'esc' } };
    if (c.method === 'server.status') return { result: { version: '0.1.16' } };
    if (c.method === 'doc.get') return { result: { value: null, version: 0 } };
    if (c.method === 'doc.set') return { result: { version: 1 } };
    return { result: terminal() };
  }, async (client, calls) => {
    await client.setLabels({ a: 'b' });
    await client.placementLabels();
    await client.getTerminal('t2');
    await client.listTerminals({ labels: { a: 'b' }, all: true });
    await client.run({
      argv: ['pi'], cwd: '/w', env: { A: '1' }, labels: { a: 'b' }, name: 'w', noNotify: true, keep: true, rm: true,
    });
    await client.run({ line: 'echo hi', parent: null });
    await client.run({ argv: ['pi'], on: 'rohan' });
    await client.send('t2', 'hi', { force: true });
    // The `if` gate: readiness and the paste in one request (spec S14). Its param name is the core's.
    await client.send('t2', 'hi', { if: 'idle' });
    await client.keys('t2', ['enter']);
    await client.interrupt('t2');
    await client.read('t2', { lines: 40 });
    await client.waitTerminal({ terminal: 't2', output: 'x', timeoutMs: 1000 });
    await client.kill('t2');
    await client.remove('t2');
    await client.machineExec({ on: 'rohan', argv: ['true'], cwd: '/w', env: { A: '1' }, timeout: 5 });
    await client.fileRead({ on: 'rohan', path: 'a', cwd: '/w', offset: 1, limit: 2 });
    await client.fileWrite({ on: 'rohan', path: 'a', cwd: '/w', data: 'x' });
    await client.fileEdit({ on: 'rohan', path: 'a', cwd: '/w', edits: [{ old: 'x', new: 'y' }] });
    await client.putFile('rohan/t7', 'a', Buffer.from('x'));
    assert.deepEqual(await client.docGet('piher.rep.t2'), { value: null, version: 0 });
    assert.equal(await client.docSet('piher.rep.t2', { taskId: 'task-1', turn: 1 }, 0), 1);
    await client.serverVersion();
    for (const call of calls) {
      const method = schema.methods.find((m) => m.name === call.method);
      assert.ok(method, `${call.method} is not in hc schema`);
      const known = new Set(method.params.map((p) => p.name));
      for (const key of Object.keys(call.params)) assert.ok(known.has(key), `${call.method}: unknown param ${key}`);
      for (const p of method.params.filter((p) => p.required)) assert.ok(p.name in call.params, `${call.method}: missing ${p.name}`);
    }
  });
});

/* ── CoreWatch: one events.subscribe line kept in sync with the core ── */

interface EventServer {
  /** Subscribe requests in arrival order (one per (re)connection). */
  subscriptions: Array<Record<string, unknown>>;
  /** The next connection that has sent its subscribe request. */
  nextConnection(): Promise<Socket>;
}

async function withEventServer(body: (watch: CoreWatch, server: EventServer) => Promise<void>): Promise<void> {
  const socketPath = testSocketPath('piher-watch');
  const subscriptions: Array<Record<string, unknown>> = [];
  const pending: Socket[] = [];
  const takers: Array<(s: Socket) => void> = [];
  const server: Server = createServer((sock) => {
    let buf = '';
    let subscribed = false;
    sock.setEncoding('utf8');
    sock.on('error', () => {});
    sock.on('data', (chunk) => {
      if (subscribed) return;
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      subscribed = true;
      const req = JSON.parse(buf.slice(0, idx)) as { method: string; params: Record<string, unknown> };
      assert.equal(req.method, 'events.subscribe');
      subscriptions.push(req.params);
      const take = takers.shift();
      if (take) take(sock);
      else pending.push(sock);
    });
  });
  const { promise: listening, resolve } = Promise.withResolvers<void>();
  server.listen(socketPath, resolve);
  await listening;
  const watch = new CoreWatch({ socketPath, terminalId: 't1' });
  try {
    await body(watch, {
      subscriptions,
      nextConnection: () => {
        const ready = pending.shift();
        if (ready) return Promise.resolve(ready);
        const { promise, resolve: take } = Promise.withResolvers<Socket>();
        takers.push(take);
        return promise;
      },
    });
  } finally {
    watch.close();
    server.close();
    if (process.platform !== 'win32') rmSync(dirname(socketPath), { recursive: true, force: true });
  }
}

const send = (sock: Socket, msg: unknown): void => { sock.write(`${JSON.stringify(msg)}\n`); };
const event = (seq: number, terminal: string, type: string, data: unknown) =>
  ({ jsonrpc: '2.0', method: 'event', params: { seq, terminal, type, data } });
const reply = (seq: number, terminals: unknown[]) => ({ jsonrpc: '2.0', id: 1, result: { seq, terminals } });

test('watch: subscribes to its own children with a schema-valid request', async () => {
  await withEventServer(async (watch, server) => {
    const ready = watch.ready();
    send(await server.nextConnection(), reply(1, []));
    assert.equal(await ready, true);
    assert.deepEqual(server.subscriptions, [{ children_of: 't1' }]);
    const method = schema.methods.find((m) => m.name === 'events.subscribe')!;
    const known = new Set(method.params.map((p) => p.name));
    for (const key of Object.keys(server.subscriptions[0]!)) assert.ok(known.has(key), `unknown param ${key}`);
  });
});

test('watch: events patch the snapshot, wake waiters, and stale seqs are ignored', async () => {
  await withEventServer(async (watch, server) => {
    const ready = watch.ready();
    const sock = await server.nextConnection();
    send(sock, reply(5, [terminal({ status: { state: 'working' }, parent: 't1' })]));
    await ready;
    assert.equal(watch.get('t2')?.status, 'working');

    let seen = watch.version('t2');
    const woke = watch.changed('t2', seen, 2000);
    send(sock, event(6, 't2', 'status', { status: { state: 'blocked', kind: 'question', msg: 'Ship?' }, records: {}, reported: true }));
    assert.equal(await woke, true);
    assert.equal(watch.get('t2')?.status, 'blocked');
    assert.equal(watch.get('t2')?.statusMsg, 'Ship?');

    // seq 6 again and an older seq are already reflected; only seq 7 applies.
    seen = watch.version('t2');
    send(sock, event(6, 't2', 'turn', { turn: 9, state: 'done' }));
    send(sock, event(4, 't2', 'turn', { turn: 9, state: 'done' }));
    send(sock, event(7, 't2', 'labels', { labels: { 'piher.demo': '▶1' } }));
    assert.equal(await watch.changed('t2', seen, 2000), true);
    assert.equal(watch.get('t2')?.turn, 0, 'stale turn events were dropped');
    assert.deepEqual(watch.get('t2')?.labels, { 'piher.demo': '▶1' });

    seen = watch.version('t2');
    send(sock, event(8, 't2', 'finished', { reason: 'exited', exit_code: 0, signal: null, finished_ms: 1 }));
    await watch.changed('t2', seen, 2000);
    assert.equal(watch.get('t2')?.state, 'finished');
    seen = watch.version('t2');
    send(sock, event(9, 't2', 'removed', {}));
    await watch.changed('t2', seen, 2000);
    assert.equal(watch.get('t2'), undefined);

    // A change to another terminal does not wake this one.
    seen = watch.version('t2');
    const other = watch.changed('t2', seen, 150);
    send(sock, event(10, 't3', 'created', terminal({ address: 't3', parent: 't1' })));
    assert.equal(await other, false);
    assert.equal(watch.get('t3')?.parent, 't1');
  });
});

test('watch: `missed` replaces the snapshot and wakes every waiter', async () => {
  await withEventServer(async (watch, server) => {
    const ready = watch.ready();
    const sock = await server.nextConnection();
    send(sock, reply(1, [terminal()]));
    await ready;
    const woke = watch.changed('t2', watch.version('t2'), 2000);
    send(sock, { jsonrpc: '2.0', method: 'missed', params: { seq: 30, terminals: [terminal({ address: 't4' })] } });
    assert.equal(await woke, true);
    assert.equal(watch.get('t2'), undefined);
    assert.equal(watch.get('t4')?.id, 't4');
  });
});

test('watch: a dropped line goes blind, wakes waiters, then reconnects with a fresh snapshot', async () => {
  await withEventServer(async (watch, server) => {
    const ready = watch.ready();
    const first = await server.nextConnection();
    send(first, reply(3, [terminal({ status: { state: 'working' } })]));
    await ready;

    const blind = watch.changed('t2', watch.version('t2'), 2000);
    first.destroy();
    assert.equal(await blind, true, 'losing the line is a change for every terminal');
    assert.equal(watch.connected, false);

    // core restarts its seq at 1: the new snapshot must not be filtered as stale.
    const second = await server.nextConnection();
    const back = watch.changed('t2', watch.version('t2'), 3000);
    send(second, reply(1, [terminal({ status: { state: 'done' } })]));
    assert.equal(await back, true);
    assert.equal(watch.connected, true);
    assert.equal(watch.get('t2')?.status, 'done');
    send(second, event(2, 't2', 'turn', { turn: 1, state: 'done' }));
    await watch.changed('t2', watch.version('t2'), 2000);
    assert.equal(watch.get('t2')?.turn, 1);
    assert.equal(server.subscriptions.length, 2);
  });
});

test('watch: close resolves pending waiters with false', async () => {
  await withEventServer(async (watch, server) => {
    const ready = watch.ready();
    send(await server.nextConnection(), reply(1, []));
    await ready;
    const pending = watch.changed('t2', watch.version('t2'), 60_000);
    watch.close();
    assert.equal(await pending, false);
  });
});

/* ── CoreDocWatch: the documents it named, and the older cores that cannot filter ── */

/** A core socket that acknowledges a subscription and then sends one document, then `missed`. */
async function withDocServer(
  body: (server: { socketPath: string; subscriptions: Array<Record<string, unknown>> }) => Promise<void>,
): Promise<void> {
  const socketPath = testSocketPath('piher-docwatch');
  const subscriptions: Array<Record<string, unknown>> = [];
  const server: Server = createServer((sock) => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('error', () => {});
    sock.on('data', (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      const req = JSON.parse(buf.slice(0, idx)) as { id: number; method: string; params: Record<string, unknown> };
      buf = buf.slice(idx + 1);
      assert.equal(req.method, 'events.subscribe');
      subscriptions.push(req.params);
      // `channel: null` is plain mode: this connection now carries only notifications (S24).
      send(sock, { jsonrpc: '2.0', id: req.id, result: { channel: null, seq: 0, terminals: [] } });
      // The measured payload (hc 0.1.20): the name and the version, never the value.
      send(sock, { jsonrpc: '2.0', method: 'event', params: { seq: 1, type: 'doc', data: { name: 'piher.cmd.t1', version: 2 } } });
      // A subscriber that fell behind: its snapshot is about terminals, so the honest answer is a re-read.
      send(sock, { jsonrpc: '2.0', method: 'missed', params: { seq: 2, terminals: [] } });
    });
  });
  const { promise: listening, resolve } = Promise.withResolvers<void>();
  server.listen(socketPath, resolve);
  await listening;
  try {
    await body({ socketPath, subscriptions });
  } finally {
    server.close();
    if (process.platform !== 'win32') rmSync(dirname(socketPath), { recursive: true, force: true });
  }
}

/** One doc watch over the fake core, and the names it reported. */
async function watchDocs(
  server: { socketPath: string; subscriptions: Array<Record<string, unknown>> },
  docs: readonly string[],
): Promise<Array<string | null>> {
  const seen: Array<string | null> = [];
  const three = Promise.withResolvers<void>();
  const watch = new CoreDocWatch({ socketPath: server.socketPath, terminalId: 't1' }, docs, (name) => {
    seen.push(name);
    if (seen.length === 3) three.resolve();
  });
  try {
    await three.promise;
  } finally {
    watch.close();
  }
  return seen;
}

test('doc watch: names the documents it wants, and a reply or `missed` still asks for a re-read', async () => {
  await withDocServer(async (server) => {
    const seen = await watchDocs(server, ['piher.cmd.t1']);
    // E10's property, pinned here: the subscription carries what this worker is steered at, not the
    // whole core's documents. hc 0.1.22 reads `docs` (herdr-core#273); an older core ignores it.
    assert.deepEqual(server.subscriptions, [{ docs: ['piher.cmd.t1'] }], 'the subscription names its document');
    // `null` is a (re)subscription and a lost stream: a command written meanwhile is still in the core.
    assert.deepEqual(seen, [null, 'piher.cmd.t1', null]);
    // The name is a real input of the core this client is written against, not an invention.
    const method = schema.methods.find((m) => m.name === 'events.subscribe')!;
    const known = new Set(method.params.map((p) => p.name));
    for (const key of Object.keys(server.subscriptions[0]!)) assert.ok(known.has(key), `unknown param ${key}`);
  });
});

test('doc watch: naming nothing asks for every document, as the unfiltered watch always did', async () => {
  await withDocServer(async (server) => {
    await watchDocs(server, []);
    assert.deepEqual(server.subscriptions, [{}], 'no names, no filter: every document reaches it');
  });
});
