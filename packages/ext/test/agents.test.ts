/** Agent domain: manifest validation, layered loading, composition, runtime gate and prompt catalog.
 * Every matrix below names its input, so a regression still points at the exact case that broke. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fakePi, fire, withCleanup } from './test-utils.ts';
import { validateAgentManifest } from '../src/agent-manifest.ts';
import { RESERVED_AGENT_NAMES, AGENTS_DIR, listAgentNames, loadAgentConfig, agentLayers, userAgentsDir, workspaceAgentsDir, type LayerReader, type AgentLoaderError, type AgentReader } from '../src/agent-loader.ts';
import { ManifestError, composeForAgent, composeManifest, toRuntimeManifest } from '../src/manifest-compose.ts';
import { parseRuntimeManifest, planActiveTools, planToolGate, type RuntimeAgentManifest } from '../src/tool-gate.ts';
import { CATALOG_MAX_AGENTS, catalogEntries, renderAgentCatalog, type CatalogEntry } from '../src/agent-catalog.ts';
import { createAgentRuntime } from '../src/index-agents.ts';
import { REPORT_ECONOMY_SECTION, REPORT_ECONOMY_TEXT } from '../src/report-economy.ts';
import { deriveLevelCeiling } from '../src/manifest-compose.ts';

/** Known-good manifest literal (independent truth: the finalized probe-agent manifest). */
const READONLY = {
  name: 'probe-agent', version: '1.1.0', description: 'read-only worker agent: research and search, no code changes',
  manifest: { tools: ['bash', 'read', 'grep', 'glob', 'web_search', 'sample_tool', 'ask_user_question'], rules: { write: 'deny', edit: 'deny', subagent: 'deny', bash: 'allow', '*': 'allow' } },
} as const;

/* ── agent-manifest: file format ────────────────────────────────────── */
test('validateAgentManifest: a good profile passes and keeps every field; omitted or stale fields are tolerated', () => {
  const r = validateAgentManifest(READONLY);
  assert.equal(r.ok, true, JSON.stringify((r as { issues?: string[] }).issues));
  if (!r.ok) return;
  assert.equal(r.value.name, 'probe-agent'); assert.equal(r.value.version, '1.1.0');
  assert.equal(r.value.manifest.rules?.bash, 'allow'); assert.equal(r.value.manifest.rules?.write, 'deny');

  const minimal = validateAgentManifest({ name: 'worker-default', version: '1.0.0', manifest: { tools: ['bash', 'read', 'sample_tool', 'ask_user_question'] } });
  assert.equal(minimal.ok, true, JSON.stringify((minimal as { issues?: string[] }).issues));
  for (const stance of ['allow', 'deny'] as const) {
    const s = validateAgentManifest({ ...READONLY, manifest: { ...READONLY.manifest, unknownTools: stance } });
    assert.equal(s.ok, true);
    if (s.ok) assert.equal(s.value.manifest.unknownTools, stance);
  }
  // A retired top-level block is an unknown key, not a silently tolerated one.
  assert.equal(validateAgentManifest({ ...READONLY, services: {} }).ok, false);
});

test('validateAgentManifest: `delegate` is the one key that makes an agent delegating (S1, S3)', () => {
  // A delegating agent mounts the master tree, so S7 requires it to be able to use it: the target
  // manifest below carries `subagent` in `tools` and allows the rule.
  const OWNER = { ...READONLY, manifest: { ...READONLY.manifest, tools: [...READONLY.manifest.tools, 'subagent'], rules: { ...READONLY.manifest.rules, subagent: 'allow' } } };
  // `"delegate": {}` — every agent the catalog resolves is a legal target (S3).
  const flat = validateAgentManifest({ ...OWNER, manifest: { ...OWNER.manifest, delegate: {} } });
  assert.equal(flat.ok, true, JSON.stringify(flat.ok ? [] : flat.issues));
  if (flat.ok) assert.deepEqual(flat.value.manifest.delegate, {}, 'an empty declaration is a declaration');

  const named = validateAgentManifest({
    ...OWNER,
    manifest: { ...OWNER.manifest, delegate: { spawn: ['tech-lead', 'reviewer'] } },
  });
  assert.equal(named.ok, true, JSON.stringify(named.ok ? [] : named.issues));
  if (named.ok) assert.deepEqual(named.value.manifest.delegate, { spawn: ['tech-lead', 'reviewer'] });

  // Absent means worker: nothing else in the manifest can grant the right to spawn.
  const absent = validateAgentManifest({ ...OWNER, manifest: { ...OWNER.manifest, rules: { '*': 'allow' } } });
  assert.equal(absent.ok, true);
  if (absent.ok) assert.equal(absent.value.manifest.delegate, undefined, 'rules never delegate');
});

test('the graph is refused when an agent loads: an unresolved edge names its file and entry, and a cycle names its path (S5)', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HOME', cleanup.tempDir('graph-home').path);
  const ws = cleanup.tempDir('graph-ws').path;
  const agentsDir = join(ws, '.piher', 'agents');
  await mkdir(agentsDir, { recursive: true });
  await writeFile(join(agentsDir, 'project-owner.json'), JSON.stringify({
    name: 'project-owner', version: '1.0.0',
    manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['tech-lead', 'ghost'] } },
  }));
  await writeFile(join(agentsDir, 'tech-lead.json'), JSON.stringify({
    name: 'tech-lead', version: '1.0.0',
    manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['reviewer'] } },
  }));
  await writeFile(join(agentsDir, 'reviewer.json'), JSON.stringify({ name: 'reviewer', version: '1.0.0', manifest: { tools: ['read'] } }));
  await writeFile(join(agentsDir, 'a.json'), JSON.stringify({
    name: 'a', version: '1.0.0', manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['b'] } },
  }));
  await writeFile(join(agentsDir, 'b.json'), JSON.stringify({
    name: 'b', version: '1.0.0', manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['a'] } },
  }));
  await writeFile(join(agentsDir, 'half-broken.json'), '{not json');
  // The same fault one file deep: this agent is fine, the agent IT names is the one naming nobody. A
  // agent name resolves in three layers, so the refusal must name the file that wrote the entry.
  await writeFile(join(agentsDir, 'coordinator.json'), JSON.stringify({
    name: 'coordinator', version: '1.0.0',
    manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['nested-bad'] } },
  }));
  await writeFile(join(agentsDir, 'nested-bad.json'), JSON.stringify({
    name: 'nested-bad', version: '1.0.0',
    manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['nowhere'] } },
  }));

  assert.throws(() => composeForAgent('project-owner', [], { loadAgentOpts: { baseDir: ws } }), (e: unknown) => {
    const message = (e as Error).message;
    return e instanceof ManifestError && e.code === 'INVALID_AGENT_CONFIG'
      && message.includes(join(agentsDir, 'project-owner.json')) && message.includes('"ghost"');
  }, 'the edge names the file and the entry, before a pane could be made');

  assert.throws(() => composeForAgent('coordinator', [], { loadAgentOpts: { baseDir: ws } }), (e: unknown) => {
    const message = (e as Error).message;
    return e instanceof ManifestError
      && message.includes(join(agentsDir, 'nested-bad.json'))
      && message.includes('"nowhere"')
      && !message.includes(join(agentsDir, 'coordinator.json'));
  }, 'a fault a NESTED agent declares names that agent\u2019s file, not the one the walk started from');

  assert.throws(() => composeForAgent('a', [], { loadAgentOpts: { baseDir: ws } }), (e: unknown) => {
    const message = (e as Error).message;
    return e instanceof ManifestError && /a → b → a/.test(message) && /cycle/.test(message);
  }, 'a cycle across files is a load fault, with its path');

  // Only the branch that names the fault stops: tech-lead's own closure is clean, and the shipped
  // root's open declaration names nothing at all — so no user file, broken or not, can stop a boot.
  const lead = composeForAgent('tech-lead', [], { loadAgentOpts: { baseDir: ws } });
  assert.deepEqual(lead.agent.manifest.delegate, { spawn: ['reviewer'] });
  const root = composeForAgent('master', [], { loadAgentOpts: { baseDir: ws, builtinDirect: true } });
  assert.equal(root.agent.name, 'master', 'the root loads beside a broken catalog');
}));

test('validateAgentManifest: the three contradictions of S7 are refused, each naming both keys', () => {
  const base = { name: 'project-owner', version: '1.0.0' };
  const cases: Array<{ what: string; manifest: Record<string, unknown>; other: Record<string, unknown>; otherKey: RegExp }> = [
    {
      what: 'a rule denies subagent',
      manifest: { tools: ['read', 'subagent'], rules: { subagent: 'deny' }, delegate: {} },
      other: {},
      otherKey: /manifest\.rules\.subagent/,
    },
    {
      what: 'the `*` rule denies subagent',
      manifest: { tools: ['read', 'subagent'], rules: { '*': 'deny' }, delegate: {} },
      other: {},
      otherKey: /manifest\.rules\["\*"\]/,
    },
    {
      what: 'subagent is absent from tools',
      manifest: { tools: ['read'], delegate: {} },
      other: {},
      otherKey: /manifest\.tools/,
    },
    {
      what: 'the lifetime is one-shot',
      manifest: { tools: ['read', 'subagent'], delegate: {} },
      other: { lifecycle: 'one-shot' },
      otherKey: /lifecycle/,
    },
  ];
  for (const c of cases) {
    const result = validateAgentManifest({ ...base, ...c.other, manifest: c.manifest });
    assert.equal(result.ok, false, `${c.what}: the contradiction must be refused at load`);
    if (result.ok) continue;
    const issues = result.issues.join(' | ');
    assert.match(issues, /manifest\.delegate/, `${c.what}: the declaration is named`);
    assert.match(issues, c.otherKey, `${c.what}: and so is the key it contradicts (${issues})`);
  }
  // The declaration is only contradictory WITH those keys: without it the same file is a fine worker.
  assert.equal(validateAgentManifest({ ...base, lifecycle: 'one-shot', manifest: { tools: ['read'], rules: { subagent: 'deny' } } }).ok,
    true, 'a worker may be one-shot and may deny subagent');
});

test('the shipped root agent declares `delegate`, and an untouched catalog still spawns workers', () => {
  const { agent, manifest } = composeForAgent('master', [], { loadAgentOpts: { builtinDirect: true } });
  assert.deepEqual(agent.manifest.delegate, {}, 'the root is a delegating agent like any other — any target it can resolve');
  // A3 held with the spec's first reading (workers only) and still holds with this one: the root's
  // own behaviour is unchanged, because nothing else in the catalog declares `delegate`.
  // The declaration changes nothing about what the root can do today: same tools, same stance.
  assert.deepEqual(manifest.tools, ['bash', 'edit', 'glob', 'grep', 'pwsh', 'read', 'subagent', 'terminal', 'web_search', 'write']);
  assert.equal(manifest.unknownTools, 'allow');
  assert.equal(agent.lifecycle, undefined, 'a persistent root: the depth work never gives an agent a lifetime');
  // Every other shipped agent stays a worker, so upgrading grants nobody a new capability (A3).
  const worker = loadAgentConfig('worker-default', { builtinDirect: true });
  assert.equal(worker.manifest.delegate, undefined, 'worker-default declares nothing: a worker by absence');
});

test('validateAgentManifest: rejects every contract violation with a locatable issue', () => {
  const cases: Array<{ what: string; input: unknown; expect: string }> = [
    { what: 'version not x.y.z', input: { ...READONLY, version: '1.0' }, expect: 'version' },
    { what: 'version is a number', input: { ...READONLY, version: 1 }, expect: 'version' },
    { what: 'removed agentType key', input: { ...READONLY, agentType: 'executor' }, expect: 'agentType' },
    { what: 'removed constraints key', input: { ...READONLY, manifest: { ...READONLY.manifest, constraints: {} } }, expect: 'constraints' },
    { what: 'typo in a top-level key', input: { ...READONLY, rulez: {} }, expect: 'rulez' },
    { what: 'bare model name', input: { ...READONLY, model: 'muse-spark' }, expect: 'model' },
    { what: 'multi-slash model', input: { ...READONLY, model: 'a/b/c' }, expect: 'model' },
    { what: 'non-string model', input: { ...READONLY, model: 42 }, expect: 'model' },
    { what: 'unknownTools outside allow/deny', input: { ...READONLY, manifest: { ...READONLY.manifest, unknownTools: 'maybe' } }, expect: 'unknownTools' },
    { what: 'rules value outside allow/deny', input: { ...READONLY, manifest: { ...READONLY.manifest, rules: { bash: 'maybe' } } }, expect: 'bash' },
    { what: 'rules key that is not a tool name', input: { ...READONLY, manifest: { ...READONLY.manifest, rules: { 'a b': 'allow' } } }, expect: 'a b' },
    { what: 'empty tools array', input: { ...READONLY, manifest: { ...READONLY.manifest, tools: [] } }, expect: 'tools' },
    { what: 'thinking outside the enum', input: { ...READONLY, thinking: 'ultra' }, expect: 'thinking' },
    { what: 'lifecycle outside the enum', input: { ...READONLY, lifecycle: 'forever' }, expect: 'lifecycle' },
    { what: 'non-boolean modelInvocable', input: { ...READONLY, modelInvocable: 'yes' }, expect: 'modelInvocable' },
    { what: 'empty instructions', input: { ...READONLY, instructions: '   ' }, expect: 'instructions' },
    { what: 'duplicate tool', input: { ...READONLY, manifest: { ...READONLY.manifest, tools: [...READONLY.manifest.tools, 'bash'] } }, expect: 'bash' },
    { what: 'non-string tool', input: { ...READONLY, manifest: { ...READONLY.manifest, tools: ['bash', 42, 'sample_tool', 'ask_user_question'] } }, expect: 'tools' },
    { what: 'retired services block', input: { ...READONLY, services: { anything: 1 } }, expect: 'services' },
    { what: 'name outside [a-z0-9-]+', input: { ...READONLY, name: 'Web Search' }, expect: 'name' },
    { what: 'delegate that is not an object', input: { ...READONLY, manifest: { ...READONLY.manifest, delegate: true } }, expect: 'delegate' },
    { what: 'typo inside delegate', input: { ...READONLY, manifest: { ...READONLY.manifest, delegate: { spwan: ['a'] } } }, expect: 'spwan' },
    { what: 'delegate.spawn not an array', input: { ...READONLY, manifest: { ...READONLY.manifest, delegate: { spawn: 'reviewer' } } }, expect: 'delegate.spawn' },
    { what: 'empty delegate.spawn', input: { ...READONLY, manifest: { ...READONLY.manifest, delegate: { spawn: [] } } }, expect: 'delegate.spawn' },
    { what: 'delegate.spawn entry that is not an agent name', input: { ...READONLY, manifest: { ...READONLY.manifest, delegate: { spawn: ['Tech Lead'] } } }, expect: 'Tech Lead' },
    { what: 'duplicate delegate.spawn entry', input: { ...READONLY, manifest: { ...READONLY.manifest, delegate: { spawn: ['reviewer', 'reviewer'] } } }, expect: 'duplicate' },
  ];
  for (const { what, input, expect } of cases) {
    const result = validateAgentManifest(input);
    assert.equal(result.ok, false, `${what}: expected a rejection`);
    const issues = result.ok ? [] : result.issues;
    assert.ok(issues.some((issue) => issue.includes(expect)), `${what}: expected an issue mentioning "${expect}" (got ${issues.join(' | ')})`);
  }
});

test('validateAgentManifest: an ask rule is rejected, naming the value and the missing gate', () => {
  const result = validateAgentManifest({ ...READONLY, manifest: { ...READONLY.manifest, rules: { '*': 'ask' } } });
  assert.equal(result.ok, false, 'ask must never survive validation: nothing could ever grant it');
  if (result.ok) return;
  assert.deepEqual(result.issues, [
    'rules["*"]: "ask" is not a permission — piher ships no human-gate tool, so use "allow" or "deny"',
  ], 'one issue, on the rule that carried it, and it says why');
});

/* ── agent-loader: layered lookup ───────────────────────────────────── */
const CUSTOM = {
  name: 'reviewer', version: '2.5.0', description: 'read-only review',
  manifest: { tools: ['read', 'grep', 'web_search', 'sample_tool', 'ask_user_question'], rules: { write: 'deny', edit: 'deny' } },
};

/** Windows-shaped base: layer dirs must be derived through agentLayers, never pasted in by hand. */
const WIN = 'F:\\ws';
const [wsDir, userLayerDir, builtinLayerDir] = agentLayers({ baseDir: WIN }).map((layer) => layer.dir);

/** Legacy single-reader injection (bundled-layer semantics); a string value is raw file text. */
const flatRead = (files: Record<string, unknown>): AgentReader => (name) => {
  if (!(name in files)) throw Object.assign(new Error(`ENOENT: ${name}`), { code: 'ENOENT' });
  return typeof files[name] === 'string' ? (files[name] as string) : JSON.stringify(files[name]);
};

/** Three-layer in-memory reader, pasted onto workspace → user → bundled. */
const layerRead = (w: Record<string, unknown>, u: Record<string, unknown> = {}, b: Record<string, unknown> = {}): LayerReader => {
  const byDir: Record<string, Record<string, unknown>> = { [wsDir]: w, [userLayerDir]: u, [builtinLayerDir]: b };
  return (dir, name) => {
    const value = byDir[dir]?.[name];
    return value === undefined ? null : typeof value === 'string' ? value : JSON.stringify(value);
  };
};

test('loadAgentConfig: missing file, illegal names and malformed manifests are classified', () => {
  const cases: Array<{ what: string; name: string; code: string; files?: Record<string, unknown>; layers?: [Record<string, unknown>, Record<string, unknown>?, Record<string, unknown>?]; msg?: RegExp[]; issues?: RegExp[] }> = [
    { what: 'missing file', name: 'nope', files: {}, code: 'AGENT_NOT_FOUND' },
    { what: 'malformed JSON', name: 'broken', files: { 'broken.json': '{not json' }, code: 'INVALID_AGENT_CONFIG', msg: [/JSON/] },
    { what: 'contract violations', name: 'bad', files: { 'bad.json': { name: 'bad', version: '1.0', agentType: 'nope', manifest: { tools: [] } } }, code: 'INVALID_AGENT_CONFIG', issues: [/version/, /agentType/, /tools/] },
    { what: 'manifest under a different name', name: 'alpha', files: { 'alpha.json': { ...CUSTOM, name: 'beta' } }, code: 'INVALID_AGENT_CONFIG', msg: [/beta/] },
    // A hit that fails validation must fail loudly instead of falling through to a lower layer's copy.
    { what: 'invalid manifest at the hit layer', name: 'reviewer', layers: [{ 'reviewer.json': { ...CUSTOM, manifest: { tools: [] } } }, {}, { 'reviewer.json': CUSTOM }], code: 'INVALID_AGENT_CONFIG', msg: [/workspace/] },
  ];
  for (const c of cases) {
    const opts = c.layers ? { layerRead: layerRead(...c.layers), baseDir: WIN } : { read: flatRead(c.files ?? {}) };
    assert.throws(() => loadAgentConfig(c.name, opts), (e: unknown) => {
      const err = e as AgentLoaderError;
      return err.code === c.code && (c.msg ?? []).every((n) => n.test(err.message)) && (c.issues ?? []).every((n) => n.test(err.issues.join('\n')));
    }, c.what);
  }

  // An illegal name must be rejected before any disk access.
  let touched = false;
  const spy = (): string => { touched = true; throw new Error('should not read'); };
  for (const bad of ['../secret', 'a/b', 'A_B', '.hidden', '', 'café']) {
    assert.throws(() => loadAgentConfig(bad, { read: spy }), (e: unknown) => (e as AgentLoaderError).code === 'AGENT_NOT_FOUND', bad);
  }
  assert.equal(touched, false, 'an illegal name must never touch disk');
});

test('bundled manifests: loadable for both built-ins, and worker mirrors master minus the excluded families', () => {
  for (const name of ['worker-default', 'master']) {
    const agent = loadAgentConfig(name);
    assert.equal(agent.name, name); assert.match(agent.version, /^\d+\.\d+\.\d+$/, name);
    assert.equal(agent.model, undefined, `${name} leaves model routing to the process default`);
  }
  // D83 inheritance: worker-default.tools ≡ master.tools − subagent, pinned against drift; terminal stays a worker tool.
  const EXCLUDED = ['subagent'];
  const master = loadAgentConfig('master');
  const worker = loadAgentConfig('worker-default');
  assert.deepEqual(
    [...new Set(worker.manifest.tools)].sort(),
    [...new Set(master.manifest.tools.filter((t) => !EXCLUDED.includes(t)))].sort(),
  );
  for (const family of EXCLUDED) assert.equal(worker.manifest.rules?.[family], 'deny', `${family} stays denied under unknownTools=allow`);
  // Placement of the tool families the bundled master really carries (never a fixture-only name):
  // the two herdr tools, pwsh and web search must not drift out of the bundled file.
  for (const need of ['subagent', 'terminal', 'pwsh', 'web_search']) {
    assert.ok(master.manifest.tools.includes(need), `tool placement: ${need}`);
  }
  assert.ok(worker.manifest.tools.includes('terminal'), 'worker-default allows terminal');
  assert.notEqual(worker.manifest.rules?.terminal, 'deny', 'and does not deny it');
  assert.equal(master.manifest.unknownTools, 'allow'); assert.equal(worker.manifest.unknownTools, 'allow');
});

test('layers: workspace wins over user, user over absent, and a miss lists every layer tried', () => {
  const read = layerRead({ 'reviewer.json': { ...CUSTOM, description: 'from ws' } }, { 'reviewer.json': { ...CUSTOM, description: 'from user' }, 'auditor.json': { ...CUSTOM, name: 'auditor' } });
  const hit = loadAgentConfig('reviewer', { layerRead: read, baseDir: WIN });
  assert.equal(hit.description, 'from ws');
  // A hit is returned validated and verbatim: the `*`-allow default is added by composeForAgent, not here.
  assert.deepEqual(hit.manifest.tools, CUSTOM.manifest.tools); assert.deepEqual(hit.manifest.rules, CUSTOM.manifest.rules);
  assert.equal(loadAgentConfig('auditor', { layerRead: read, baseDir: WIN }).description, 'read-only review');

  assert.throws(() => loadAgentConfig('ghost', { layerRead: layerRead({}), baseDir: WIN }), (e: unknown) => {
    const message = (e as Error).message;
    return (e as AgentLoaderError).code === 'AGENT_NOT_FOUND' && /workspace/.test(message) && /user/.test(message) && /builtin/.test(message);
  });

  // Layer layout: workspace → user → bundled, with the workspace one derived from the base dir.
  const WS = process.platform === 'win32' ? 'F:\\ws' : '/ws';
  assert.equal(workspaceAgentsDir(WS), join(WS, '.piher', 'agents')); assert.equal(workspaceAgentsDir(), join(process.cwd(), '.piher', 'agents'));
  assert.match(userAgentsDir().replace(/\\/g, '/'), /\/piher\/agents$/);
  const layers = agentLayers({ baseDir: WS });
  assert.equal(layers.length, 3); assert.match(layers[0]!.dir.replace(/\\/g, '/'), /\.piher\/agents$/);
  assert.match(layers[2]!.dir.replace(/\\/g, '/'), /src\/agents$/);
});

test('layers: a reserved built-in name may not be overridden, and builtinDirect ignores the bait', () => {
  const read = layerRead({ 'master.json': { ...CUSTOM, name: 'master' } }, { 'worker-default.json': { ...CUSTOM, name: 'worker-default' } });
  for (const name of RESERVED_AGENT_NAMES) {
    assert.throws(() => loadAgentConfig(name, { layerRead: read, baseDir: WIN }),
      (e: unknown) => (e as AgentLoaderError).code === 'AGENT_RESERVED' && (e as Error).message.includes(name), name);
  }

  // builtinDirect is the master's self-application path: skipping the user layers keeps a workspace
  // master.json from making self-application fail open.
  const bundled: LayerReader = (dir, fileName) =>
    dir === AGENTS_DIR ? (existsSync(join(dir, fileName)) ? readFileSync(join(dir, fileName), 'utf8') : null) : read(dir, fileName);
  const agent = loadAgentConfig('master', { layerRead: bundled, baseDir: WIN, builtinDirect: true });
  assert.notEqual(agent.version, CUSTOM.version); assert.ok(agent.manifest.tools.includes('subagent'));
});

test('listAgentNames: the workspace and user layers, deduped and sorted, built-ins excluded', withCleanup(async (cleanup) => {
  const ws = cleanup.tempDir('agents-ws').path;
  const user = cleanup.tempDir('agents-user').path;
  await mkdir(join(ws, '.piher', 'agents'), { recursive: true });
  for (const name of ['reviewer', 'auditor']) await writeFile(join(ws, '.piher', 'agents', `${name}.json`), '{}');
  await writeFile(join(ws, '.piher', 'agents', 'notes.txt'), 'ignored');
  for (const name of ['auditor', 'builder']) await writeFile(join(user, `${name}.json`), '{}');
  // `auditor` appears in both layers, so it is listed once.
  assert.deepEqual(listAgentNames(ws, user), ['auditor', 'builder', 'reviewer']);
  // Missing directories contribute nothing instead of throwing.
  assert.deepEqual(listAgentNames(join(ws, 'absent'), join(user, 'absent')), []);
}));

/* ── manifest-compose ──────────────────────────────────────────────── */
test('composeManifest: union of baseline and suggestion, deterministic order, deny wins', () => {
  const union = composeManifest({ agentBaseline: ['bash', 'edit', 'write', 'sample_tool'], modelSuggested: ['read', 'grep', 'bash'], rulePermissions: { '*': 'allow' } });
  assert.deepEqual(union.tools, ['bash', 'edit', 'grep', 'read', 'sample_tool', 'write']);

  const denied = composeManifest({ agentBaseline: ['bash', 'edit', 'read', 'sample_tool'], modelSuggested: ['write', 'bash'], rulePermissions: { write: 'deny', edit: 'deny', '*': 'allow' } });
  assert.deepEqual(denied.tools, ['bash', 'read', 'sample_tool']);
  assert.deepEqual(denied.permissions, { write: 'deny', edit: 'deny', bash: 'allow', read: 'allow', sample_tool: 'allow' });

  // Rule mix (websearch shape): deny excludes, allow keeps, both stay visible in permissions.
  const mixed = composeManifest({ agentBaseline: ['bash', 'read', 'grep', 'web_search', 'sample_tool'], modelSuggested: ['bash', 'write'], rulePermissions: { bash: 'allow', write: 'deny', edit: 'deny', '*': 'allow' } });
  assert.deepEqual(mixed.tools, ['bash', 'grep', 'read', 'sample_tool', 'web_search']); assert.equal(mixed.permissions.bash, 'allow');
  assert.equal(mixed.permissions.write, 'deny');
});

test('composeManifest: `*` supplies the default, explicit rules win, deny rules survive outside the tool set', () => {
  const explicit = composeManifest({ agentBaseline: ['read', 'sample_tool'], modelSuggested: [], rulePermissions: { '*': 'allow', read: 'deny' } });
  assert.deepEqual(explicit.permissions, { read: 'deny', sample_tool: 'allow' });
  assert.deepEqual(explicit.tools, ['sample_tool']);

  const noStar = composeManifest({ agentBaseline: ['read', 'sample_tool'], modelSuggested: [], rulePermissions: { write: 'deny' } });
  assert.deepEqual(noStar.permissions, { write: 'deny', read: 'allow', sample_tool: 'allow' });

  const stance = composeManifest({ agentBaseline: ['bash', 'read', 'sample_tool'], modelSuggested: [], rulePermissions: { subagent: 'deny', terminal: 'deny', '*': 'allow' }, unknownTools: 'allow' });
  assert.equal(stance.unknownTools, 'allow'); assert.equal(stance.permissions.subagent, 'deny');
  assert.ok(!stance.tools.includes('subagent'));
});

test('composeManifest: empty result and empty baseline are loud, non-string tools are dropped', () => {
  assert.throws(() => composeManifest({ agentBaseline: ['bash'], modelSuggested: ['read'], rulePermissions: { bash: 'deny', read: 'deny', '*': 'deny' } }),
    (e: unknown) => e instanceof ManifestError && e.code === 'EMPTY_MANIFEST' && /bash/.test(e.message) && /read/.test(e.message));
  assert.throws(() => composeManifest({ agentBaseline: [], modelSuggested: ['bash'], rulePermissions: { '*': 'allow' } }),
    (e: unknown) => e instanceof ManifestError && e.code === 'INVALID_AGENT_CONFIG' && /baseline tools/.test(e.message));

  const dirty = { agentBaseline: ['read', 'sample_tool', 42 as never], modelSuggested: [], rulePermissions: {} };
  assert.deepEqual(composeManifest(dirty).tools, ['read', 'sample_tool']);
  assert.deepEqual(composeManifest(dirty), composeManifest(dirty), 'composition is deterministic');
});

test('toRuntimeManifest: one projection from a composed profile to the runtime shape', () => {
  const composed = composeForAgent('master', [], { loadAgentOpts: { builtinDirect: true } });
  const runtime = toRuntimeManifest(composed);
  assert.equal(runtime.agent, 'master'); assert.equal(runtime.version, composed.agent.version);
  assert.deepEqual(runtime.tools, composed.manifest.tools); assert.deepEqual(runtime.permissions, composed.manifest.permissions);
  assert.equal(runtime.unknownTools, composed.manifest.unknownTools);
  assert.equal(runtime.guidelines, undefined, 'master ships no guidelines');
  assert.equal(runtime.instructions, undefined, 'master ships no instructions');
  // S1/S4: the declaration travels with the agent the process holds, so a child carries its own edge.
  assert.deepEqual(runtime.delegate, {}, 'the root carries the declaration it was composed from');
  const worker = toRuntimeManifest(composeForAgent('worker-default', [], { loadAgentOpts: { builtinDirect: true } }));
  assert.equal(worker.delegate, undefined, 'and a worker carries none: absence is the fact');
});

test('agent text: guidelines and instructions both reach the runtime shape, and instructions never leaves it', () => {
  const agent = {
    name: 'reviewer', version: '1.0.0', model: 'opencode-go/deepseek-v4.1-flash', thinking: 'high',
    guidelines: ['judge the change, do not edit it'],
    instructions: 'You are one-shot: your final message is the verdict.',
    manifest: { tools: ['read', 'bash'], rules: { subagent: 'deny', terminal: 'deny' }, unknownTools: 'deny' },
  };
  const ok = validateAgentManifest(agent);
  assert.equal(ok.ok, true, JSON.stringify(ok.ok ? [] : ok.issues));
  const composed = composeForAgent('reviewer', [], { loadAgent: () => agent as never });
  const runtime = toRuntimeManifest(composed);
  assert.deepEqual(runtime.guidelines, agent.guidelines);
  assert.equal(runtime.instructions, agent.instructions);
  // A narrow baseline with no coordination floor is now legal (P1 relaxes the old constraint).
  assert.deepEqual(runtime.tools, ['bash', 'read']);
  assert.deepEqual(parseRuntimeManifest(JSON.stringify({ ...runtime, instructions: '   ' }))?.instructions, undefined);
});

/* ── tool-gate: runtime gate and visibility ────────────────────────── */
const WORKER: RuntimeAgentManifest = { agent: 'worker-readonly', version: '1.1.0', tools: ['bash', 'read', 'grep', 'web_search', 'sample_tool', 'ask_user_question'], permissions: { bash: 'deny', write: 'deny', '*': 'allow' } };
const STANCE: RuntimeAgentManifest = { agent: 'worker-default', version: '1.3.0', tools: ['bash', 'read', 'sample_tool'], permissions: { subagent: 'deny', terminal: 'deny', '*': 'allow' }, unknownTools: 'allow' };

test('planToolGate: no manifest stays open; allow/deny follow the manifest and the stance', () => {
  const cases: Array<{ what: string; tool: string; manifest: RuntimeAgentManifest | null; kind: string; reason?: RegExp[] }> = [
    { what: 'no manifest stays open', tool: 'bash', manifest: null, kind: 'open' },
    { what: 'listed tool', tool: 'read', manifest: WORKER, kind: 'allow' },
    { what: 'permission deny on a listed tool', tool: 'bash', manifest: WORKER, kind: 'deny', reason: [/worker-readonly/, /bash/] },
    { what: 'permission deny on a tool pruned out of tools', tool: 'write', manifest: WORKER, kind: 'deny', reason: [/worker-readonly/, /write/] },
    { what: 'explicit deny outside the tool set', tool: 'subagent', manifest: WORKER, kind: 'deny' },
    { what: 'unknown tool under allow stance (D82)', tool: 'muse_deep_think', manifest: STANCE, kind: 'allow' },
    { what: 'listed tool under allow stance', tool: 'bash', manifest: STANCE, kind: 'allow' },
    { what: 'unknown tool under deny stance', tool: 'muse_deep_think', manifest: { ...WORKER, unknownTools: 'deny' }, kind: 'deny' },
  ];
  for (const c of cases) {
    const plan = planToolGate(c.tool, c.manifest);
    assert.equal(plan.kind, c.kind, `${c.what}: ${JSON.stringify(plan)}`);
    for (const needle of c.reason ?? []) assert.match((plan as { reason: string }).reason, needle, c.what);
  }
});

test('planActiveTools: intersects with the manifest, never clears the set, reports no-op as unchanged', () => {
  const cases: Array<{ what: string; tools: string[]; active: string[]; opts?: Parameters<typeof planActiveTools>[2]; expect: { next: string[]; changed: boolean } | null }> = [
    // A plugin that registers four web tools but is granted only web_search loses the other three.
    { what: 'prunes to the manifest', tools: ['bash', 'read', 'grep', 'web_search', 'sample_tool'], active: ['read', 'bash', 'web_search', 'source_check', 'fetch_content', 'get_search_content', 'sample_tool'], expect: { next: ['read', 'bash', 'web_search', 'sample_tool'], changed: true } },
    { what: 'no-op reports unchanged', tools: ['read', 'bash', 'sample_tool', 'grep'], active: ['read', 'bash', 'sample_tool'], expect: { next: ['read', 'bash', 'sample_tool'], changed: false } },
    { what: 'nothing would remain', tools: ['web_search'], active: ['read', 'bash', 'edit'], expect: null },
    { what: 'empty manifest tools', tools: [], active: ['read', 'bash'], expect: null },
    { what: 'empty active set', tools: ['read'], active: [], expect: null },
    // Allow stance hides only the explicit denies.
    { what: 'allow stance keeps unknown tools', tools: STANCE.tools, active: ['read', 'bash', 'subagent', 'terminal', 'muse_deep_think', 'sample_tool'], opts: { unknownTools: STANCE.unknownTools, permissions: STANCE.permissions }, expect: { next: ['read', 'bash', 'muse_deep_think', 'sample_tool'], changed: true } },
    { what: 'allow stance already satisfied', tools: ['read', 'bash'], active: ['read', 'bash', 'muse_deep_think'], opts: { unknownTools: 'allow', permissions: { '*': 'allow' } }, expect: { next: ['read', 'bash', 'muse_deep_think'], changed: false } },
    { what: 'all denied fails open', tools: ['bash'], active: ['subagent', 'terminal'], opts: { unknownTools: 'allow', permissions: { subagent: 'deny', terminal: 'deny' } }, expect: null },
  ];
  for (const c of cases) assert.deepEqual(planActiveTools(c.tools, c.active, c.opts), c.expect, c.what);
});

test('parseRuntimeManifest: malformed env is null (fail-open), garbage stance degrades to deny', () => {
  for (const raw of [undefined, '', 'not-json', 'null', '[]', '{"tools":["bash"]}', '{"agent":"w"}', '{"agent":1,"tools":["bash"]}', '{"agent":"w","tools":"bash"}']) {
    assert.equal(parseRuntimeManifest(raw), null, JSON.stringify(raw));
  }
  const ok = parseRuntimeManifest(JSON.stringify({ agent: 'worker-readonly', tools: ['bash', 'read'], permissions: { '*': 'allow' }, unknownTools: 'allow' }));
  assert.equal(ok?.agent, 'worker-readonly'); assert.deepEqual(ok?.tools, ['bash', 'read']);
  assert.equal(ok?.unknownTools, 'allow');

  const garbage = parseRuntimeManifest(JSON.stringify({ agent: 'w', tools: ['bash'], permissions: {}, unknownTools: 'maybe' }));
  assert.equal(garbage?.unknownTools, 'deny'); assert.equal(planToolGate('muse_deep_think', garbage).kind, 'deny');
  assert.deepEqual(parseRuntimeManifest(JSON.stringify({ agent: 'w', tools: [], guidelines: [' ok ', 7, ''] }))?.guidelines, [' ok ']);

  // S4: the declaration is sanitized on the way in, so an env value can never authorize an edge with
  // a shape no agent file could have written — and a list nothing valid survives widens nothing.
  const declared = parseRuntimeManifest(JSON.stringify({
    agent: 'w', tools: ['read'], permissions: {}, delegate: { spawn: ['tech-lead', 'Tech Lead', 'tech-lead'] },
  }));
  assert.deepEqual(declared?.delegate, { spawn: ['tech-lead'] }, 'agent names only, deduped');
  assert.deepEqual(parseRuntimeManifest(JSON.stringify({ agent: 'w', tools: ['read'], delegate: {} }))?.delegate, {},
    'an open declaration is a shape of its own');
  for (const raw of [true, 'yes', { spawn: 'tech-lead' }, { spawn: ['Tech Lead'] }, { spwan: ['a'] }, null]) {
    assert.equal(parseRuntimeManifest(JSON.stringify({ agent: 'w', tools: ['read'], delegate: raw }))?.delegate, undefined,
      `delegate ${JSON.stringify(raw)} grants nothing`);
  }
});

/* ── agent catalog (S20): the spawn menu is derived from the manifests ── */
test('renderAgentCatalog: layer then name, deduped by layer, reserved and non-invocable agents absent', () => {
  const entries: CatalogEntry[] = [
    { name: 'worker', description: 'general worker', layer: 1 },
    { name: 'reviewer', description: 'user reviewer', layer: 1 },
    { name: 'reviewer', description: 'ws reviewer', layer: 0 },
    { name: 'recon', description: 'read-only scout', layer: 1 },
    { name: 'secret', description: 'internal probe', modelInvocable: false, layer: 1 },
    // Reserved names can never be spawn targets the catalog advertises (master is the caller).
    { name: 'master', description: 'the caller', layer: 0 },
    { name: 'worker-default', description: 'the default', layer: 1 },
  ];
  const lines = renderAgentCatalog(entries).split('\n');
  assert.equal(lines[0], 'Agents a `subagent` spawn can name (`agent` parameter):');
  assert.deepEqual(lines.slice(1, 4), [
    '- reviewer — ws reviewer',
    '- recon — read-only scout',
    '- worker — general worker',
  ]);
  assert.equal(lines[4], '- (default) — `worker-default`, used when `agent` is omitted');
  assert.equal(lines.length, 5, 'no hidden line while the catalog fits');
  const text = lines.join('\n');
  assert.doesNotMatch(text, /master/, 'reserved names never reach the menu');
  assert.doesNotMatch(text, /secret/, 'modelInvocable: false stays out of the menu');
  assert.doesNotMatch(text, /worker-default —/, 'the default appears only as the closing line');
  // A multi-line description is collapsed: the cap speaks in lines, so each agent is one.
  assert.match(renderAgentCatalog([{ name: 'x', description: 'one\n  two', layer: 0 }]), /^- x — one two$/m);
  // No entries at all still teaches the default.
  assert.equal(renderAgentCatalog([]), `${lines[0]}\n${lines[4]}`);
});

test('renderAgentCatalog: past the cap it says how many agents are hidden and where to look', () => {
  const entries: CatalogEntry[] = Array.from({ length: CATALOG_MAX_AGENTS + 3 }, (_, i) => ({
    name: `agent-${String(i).padStart(2, '0')}`, description: `r${i}`, layer: 0,
  }));
  const lines = renderAgentCatalog(entries, { searchDirs: ['/ws/.piher/agents'] }).split('\n');
  const bullets = lines.filter((l) => l.startsWith('- ') && !l.startsWith('- (default)'));
  assert.equal(bullets.length, CATALOG_MAX_AGENTS + 1, `${CATALOG_MAX_AGENTS} agents plus the one truncation line`);
  assert.match(lines.at(-2)!, /… 3 more not listed here (\(\/ws\/\.piher\/agents\))/);
  assert.match(lines.at(-1)!, /^- \(default\)/);
});

test('catalogEntries: reads both spawn layers from disk, skips junk, keeps the layer index', withCleanup(async (cleanup) => {
  const ws = cleanup.tempDir('catalog-ws').path;
  const user = cleanup.tempDir('catalog-user').path;
  const wsDir = join(ws, '.piher', 'agents');
  await mkdir(wsDir, { recursive: true });
  await writeFile(join(wsDir, 'reviewer.json'), JSON.stringify({ name: 'reviewer', version: '1.0.0', description: 'ws reviewer', manifest: { tools: ['read'] } }));
  await writeFile(join(wsDir, 'notes.txt'), 'ignored');
  await writeFile(join(wsDir, 'broken.json'), '{not json');
  for (const [name, body] of [['worker', { description: 'general worker' }], ['secret', { description: 'probe', modelInvocable: false }]] as const) {
    await writeFile(join(user, `${name}.json`), JSON.stringify(body));
  }
  const entries = catalogEntries({ baseDir: ws, userDir: user });
  assert.deepEqual(entries, [
    { name: 'reviewer', description: 'ws reviewer', layer: 0 },
    { name: 'secret', description: 'probe', modelInvocable: false, layer: 1 },
    { name: 'worker', description: 'general worker', layer: 1 },
  ]);
  // Absent directories contribute nothing instead of throwing.
  assert.deepEqual(catalogEntries({ baseDir: join(ws, 'absent'), userDir: join(user, 'absent') }), []);
}));

/** Boots the agent runtime on a temp workspace+user layer pair (HOME keeps `~/.pi/agent/piher/agents` out). */
async function mountAgentRuntime(opts: {
  mountsMaster: boolean;
  ws: string;
  /** `PIHER_SUBAGENT=1` at this process: a piher child carries the report-economy section. */
  isSubagent?: boolean;
  /** Override the armed worker manifest; `null` boots a plain no-agent task. */
  manifest?: RuntimeAgentManifest | null;
}) {
  const pi = fakePi();
  // The menu exists only where spawning does: the master's registered tool set.
  if (opts.mountsMaster) pi.registerTool({ name: 'subagent' } as never);
  const runtime = createAgentRuntime({
    pi: pi as never,
    agentBase: opts.ws,
    initialManifest: opts.manifest !== undefined ? opts.manifest : {
      agent: 'worker', version: '1.0.0', tools: ['read'], permissions: { '*': 'allow' },
      unknownTools: 'allow',
    },
    mountsMaster: opts.mountsMaster,
    isSubagent: opts.isSubagent ?? false,
  });
  const sections = async (): Promise<Record<string, string>> => {
    const map: Record<string, string> = {};
    await fire(pi, 'before_agent_start', { systemPromptOptions: { sections: map } });
    return map;
  };
  return { pi, runtime, sections };
}

test('agent runtime: the derived catalog rides piher-agents and no switch command is registered', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  const home = cleanup.tempDir('catalog-home').path;
  env.set('HOME', home);
  env.set('PI_CODING_AGENT_DIR', join(home, '.pi', 'agent'));
  const ws = cleanup.tempDir('catalog-ws').path;
  const wsDir = join(ws, '.piher', 'agents');
  await mkdir(wsDir, { recursive: true });
  await writeFile(join(wsDir, 'worker.json'), JSON.stringify({ name: 'worker', version: '1.0.0', description: 'worker agent', manifest: { tools: ['read'] } }));
  const { pi, sections } = await mountAgentRuntime({ mountsMaster: true, ws });
  const first = (await sections())['piher-agents'];
  assert.ok(first, 'a spawning session gets the menu');
  assert.match(first, /^- worker — worker agent$/m);
  assert.equal((await sections())['piher-agents'], first, 'byte-identical across turns');
  assert.equal(pi.commands.has('piher-agent'), false, 'no mid-session manifest switch command exists');
}));

test('the level ceiling is measured from the live declaration and from the files a spawn would read (S6)', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HOME', cleanup.tempDir('catalog-home-ceiling').path);
  const ws = cleanup.tempDir('catalog-ws-ceiling').path;
  const wsDir = join(ws, '.piher', 'agents');
  await mkdir(wsDir, { recursive: true });
  await writeFile(join(wsDir, 'project-owner.json'), JSON.stringify({
    name: 'project-owner', version: '1.0.0', manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['tech-lead'] } },
  }));
  await writeFile(join(wsDir, 'tech-lead.json'), JSON.stringify({
    name: 'tech-lead', version: '1.0.0', manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['reviewer'] } },
  }));
  await writeFile(join(wsDir, 'reviewer.json'), JSON.stringify({ name: 'reviewer', version: '1.0.0', manifest: { tools: ['read'] } }));

  // The shipped root declares `delegate: {}`: its reported height is 1 and that 1 is NOT a ceiling.
  assert.equal(deriveLevelCeiling({ agent: { agent: 'master', delegate: {} }, level: 1, baseDir: ws }), null,
    'an open declaration leaves no derived bound');

  // A process whose declaration names a chain measures the height below it, from the live manifest…
  const owner = { agent: 'project-owner', delegate: { spawn: ['tech-lead'] } };
  assert.equal(deriveLevelCeiling({ agent: owner, level: 1, baseDir: ws }), 3,
    'three levels: the agent, its child, its grandchild');
  // …and adds its own level, because the ceiling is an absolute level, not a height.
  assert.equal(deriveLevelCeiling({ agent: owner, level: 2, baseDir: ws }), 4);

  // A declaration that is not what the file says is measured as it stands: the live manifest is the
  // authority (S4), so a switch or a mid-session edit moves the number with it.
  assert.equal(
    deriveLevelCeiling({ agent: { agent: 'project-owner', delegate: { spawn: ['reviewer'] } }, level: 1, baseDir: ws }),
    2,
  );

  // A narrowed declaration whose target disappears is a graph fault, which bounds nothing.
  await writeFile(join(wsDir, 'gone.json'), JSON.stringify({
    name: 'gone', version: '1.0.0', manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['nowhere'] } },
  }));
  assert.equal(deriveLevelCeiling({ agent: { agent: 'gone', delegate: { spawn: ['nowhere'] } }, level: 1, baseDir: ws }), null);

  // An unarmed process has no declaration to measure, and invents nothing.
  assert.equal(deriveLevelCeiling({ agent: null, level: 1, baseDir: ws }), null);
}));

test('agent runtime: a session that cannot spawn carries no piher-agents section', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HOME', cleanup.tempDir('catalog-home-worker').path);
  const ws = cleanup.tempDir('catalog-ws-worker').path;
  const { pi, sections } = await mountAgentRuntime({ mountsMaster: false, ws });
  assert.deepEqual(await sections(), {}, 'a worker gets no menu and no invented section');

  // A section under that name from anything else is cleared, never left stale.
  const map: Record<string, string> = { 'piher-agents': 'stale menu' };
  await fire(pi, 'before_agent_start', { systemPromptOptions: { sections: map } });
  assert.equal(map['piher-agents'], undefined, 'a worker never sees a menu it cannot use');
}));

test('agent runtime: a piher child carries the report-economy section, agent or none', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HOME', cleanup.tempDir('economy-home').path);
  const ws = cleanup.tempDir('economy-ws').path;
  // A plain task: no agent manifest at all, still a spawned child.
  const plain = await mountAgentRuntime({ mountsMaster: false, ws, isSubagent: true, manifest: null });
  assert.equal((await plain.sections())[REPORT_ECONOMY_SECTION], REPORT_ECONOMY_TEXT);
  assert.equal((await plain.sections())['piher-agent'], undefined, 'no manifest, no agent section');

  // An agent-carrying child carries both, in their own sections, byte-identical across turns.
  const agentd = await mountAgentRuntime({
    mountsMaster: false, ws, isSubagent: true,
    manifest: {
      agent: 'worker', version: '1.0.0', tools: ['read'], permissions: { '*': 'allow' },
      unknownTools: 'allow', guidelines: ['stay in scope'],
    },
  });
  const first = await agentd.sections();
  assert.equal(first[REPORT_ECONOMY_SECTION], REPORT_ECONOMY_TEXT);
  assert.match(first['piher-agent'] ?? '', /Agent "worker" operating constraints/);
  assert.equal((await agentd.sections())[REPORT_ECONOMY_SECTION], first[REPORT_ECONOMY_SECTION]);
}));

test('agent runtime: a root carries no report-economy section and clears a stale one', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HOME', cleanup.tempDir('economy-home-root').path);
  const ws = cleanup.tempDir('economy-ws-root').path;
  const { pi, sections } = await mountAgentRuntime({ mountsMaster: true, ws, isSubagent: false });
  assert.equal((await sections())[REPORT_ECONOMY_SECTION], undefined, 'the master reports to nobody');

  const map: Record<string, string> = { [REPORT_ECONOMY_SECTION]: 'stale block' };
  await fire(pi, 'before_agent_start', { systemPromptOptions: { sections: map } });
  assert.equal(map[REPORT_ECONOMY_SECTION], undefined, 'a stale block is cleared, never left standing');
}));
