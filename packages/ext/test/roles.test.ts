/** Role domain: manifest validation, layered loading, composition, runtime gate and switch planning.
 * Every matrix below names its input, so a regression still points at the exact case that broke. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fakePi, fire, withCleanup } from './test-utils.ts';
import { validateRoleManifest } from '../src/role-manifest.ts';
import { RESERVED_ROLE_NAMES, ROLES_DIR, listRoleNames, loadRoleConfig, roleLayers, userRolesDir, workspaceRolesDir, type LayerReader, type RoleLoaderError, type RoleReader } from '../src/role-loader.ts';
import { ManifestError, composeForRole, composeManifest, toRuntimeManifest } from '../src/manifest-compose.ts';
import { initialRoleState, latestRoleManifestRecord, manifestFromRecord, planRoleSwitch, planSwitchActiveTools, roleRecordDiffers, type RoleManifestRecord } from '../src/role-state.ts';
import { parseRuntimeManifest, planActiveTools, planToolGate, type RuntimeRoleManifest } from '../src/tool-gate.ts';
import { CATALOG_MAX_ROLES, catalogEntries, renderRoleCatalog, type CatalogEntry } from '../src/role-catalog.ts';
import { createRoleRuntime } from '../src/index-roles.ts';
import { REPORT_ECONOMY_SECTION, REPORT_ECONOMY_TEXT } from '../src/report-economy.ts';
import { deriveLevelCeiling } from '../src/manifest-compose.ts';

/** Known-good manifest literal (independent truth: the finalized probe-role profile). */
const READONLY = {
  name: 'probe-role', version: '1.1.0', description: 'read-only worker role: research and search, no code changes',
  manifest: { tools: ['bash', 'read', 'grep', 'glob', 'web_search', 'sample_tool', 'ask_user_question'], rules: { write: 'deny', edit: 'deny', subagent: 'deny', bash: 'allow', '*': 'allow' } },
} as const;

/* ── role-manifest: file format ────────────────────────────────────── */
test('validateRoleManifest: a good profile passes and keeps every field; omitted or stale fields are tolerated', () => {
  const r = validateRoleManifest(READONLY);
  assert.equal(r.ok, true, JSON.stringify((r as { issues?: string[] }).issues));
  if (!r.ok) return;
  assert.equal(r.value.name, 'probe-role'); assert.equal(r.value.version, '1.1.0');
  assert.equal(r.value.manifest.rules?.bash, 'allow'); assert.equal(r.value.manifest.rules?.write, 'deny');

  const minimal = validateRoleManifest({ name: 'worker-default', version: '1.0.0', manifest: { tools: ['bash', 'read', 'sample_tool', 'ask_user_question'] } });
  assert.equal(minimal.ok, true, JSON.stringify((minimal as { issues?: string[] }).issues));
  for (const stance of ['allow', 'deny'] as const) {
    const s = validateRoleManifest({ ...READONLY, manifest: { ...READONLY.manifest, unknownTools: stance } });
    assert.equal(s.ok, true);
    if (s.ok) assert.equal(s.value.manifest.unknownTools, stance);
  }
  // A retired top-level block is an unknown key, not a silently tolerated one.
  assert.equal(validateRoleManifest({ ...READONLY, services: {} }).ok, false);
});

test('validateRoleManifest: `delegate` is the one key that makes a role delegating (S1, S3)', () => {
  // A delegating role mounts the master tree, so S7 requires it to be able to use it: the target
  // manifest below carries `subagent` in `tools` and allows the rule.
  const OWNER = { ...READONLY, manifest: { ...READONLY.manifest, tools: [...READONLY.manifest.tools, 'subagent'], rules: { ...READONLY.manifest.rules, subagent: 'allow' } } };
  // `"delegate": {}` — every role the catalog resolves is a legal target (S3).
  const flat = validateRoleManifest({ ...OWNER, manifest: { ...OWNER.manifest, delegate: {} } });
  assert.equal(flat.ok, true, JSON.stringify(flat.ok ? [] : flat.issues));
  if (flat.ok) assert.deepEqual(flat.value.manifest.delegate, {}, 'an empty declaration is a declaration');

  const named = validateRoleManifest({
    ...OWNER,
    manifest: { ...OWNER.manifest, delegate: { spawn: ['tech-lead', 'reviewer'] } },
  });
  assert.equal(named.ok, true, JSON.stringify(named.ok ? [] : named.issues));
  if (named.ok) assert.deepEqual(named.value.manifest.delegate, { spawn: ['tech-lead', 'reviewer'] });

  // Absent means worker: nothing else in the manifest can grant the right to spawn.
  const absent = validateRoleManifest({ ...OWNER, manifest: { ...OWNER.manifest, rules: { '*': 'allow' } } });
  assert.equal(absent.ok, true);
  if (absent.ok) assert.equal(absent.value.manifest.delegate, undefined, 'rules never delegate');
});

test('the graph is refused when a role loads: an unresolved edge names its file and entry, and a cycle names its path (S5)', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HOME', cleanup.tempDir('graph-home').path);
  const ws = cleanup.tempDir('graph-ws').path;
  const rolesDir = join(ws, '.piher', 'agents');
  await mkdir(rolesDir, { recursive: true });
  await writeFile(join(rolesDir, 'project-owner.json'), JSON.stringify({
    name: 'project-owner', version: '1.0.0',
    manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['tech-lead', 'ghost'] } },
  }));
  await writeFile(join(rolesDir, 'tech-lead.json'), JSON.stringify({
    name: 'tech-lead', version: '1.0.0',
    manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['reviewer'] } },
  }));
  await writeFile(join(rolesDir, 'reviewer.json'), JSON.stringify({ name: 'reviewer', version: '1.0.0', manifest: { tools: ['read'] } }));
  await writeFile(join(rolesDir, 'a.json'), JSON.stringify({
    name: 'a', version: '1.0.0', manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['b'] } },
  }));
  await writeFile(join(rolesDir, 'b.json'), JSON.stringify({
    name: 'b', version: '1.0.0', manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['a'] } },
  }));
  await writeFile(join(rolesDir, 'half-broken.json'), '{not json');
  // The same fault one file deep: this role is fine, the role IT names is the one naming nobody. A
  // role name resolves in three layers, so the refusal must name the file that wrote the entry.
  await writeFile(join(rolesDir, 'coordinator.json'), JSON.stringify({
    name: 'coordinator', version: '1.0.0',
    manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['nested-bad'] } },
  }));
  await writeFile(join(rolesDir, 'nested-bad.json'), JSON.stringify({
    name: 'nested-bad', version: '1.0.0',
    manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['nowhere'] } },
  }));

  assert.throws(() => composeForRole('project-owner', [], { loadRoleOpts: { baseDir: ws } }), (e: unknown) => {
    const message = (e as Error).message;
    return e instanceof ManifestError && e.code === 'INVALID_ROLE_CONFIG'
      && message.includes(join(rolesDir, 'project-owner.json')) && message.includes('"ghost"');
  }, 'the edge names the file and the entry, before a pane could be made');

  assert.throws(() => composeForRole('coordinator', [], { loadRoleOpts: { baseDir: ws } }), (e: unknown) => {
    const message = (e as Error).message;
    return e instanceof ManifestError
      && message.includes(join(rolesDir, 'nested-bad.json'))
      && message.includes('"nowhere"')
      && !message.includes(join(rolesDir, 'coordinator.json'));
  }, 'a fault a NESTED role declares names that role\u2019s file, not the one the walk started from');

  assert.throws(() => composeForRole('a', [], { loadRoleOpts: { baseDir: ws } }), (e: unknown) => {
    const message = (e as Error).message;
    return e instanceof ManifestError && /a → b → a/.test(message) && /cycle/.test(message);
  }, 'a cycle across files is a load fault, with its path');

  // Only the branch that names the fault stops: tech-lead's own closure is clean, and the shipped
  // root's open declaration names nothing at all — so no user file, broken or not, can stop a boot.
  const lead = composeForRole('tech-lead', [], { loadRoleOpts: { baseDir: ws } });
  assert.deepEqual(lead.role.manifest.delegate, { spawn: ['reviewer'] });
  const root = composeForRole('master', [], { loadRoleOpts: { baseDir: ws, builtinDirect: true } });
  assert.equal(root.role.name, 'master', 'the root loads beside a broken catalog');
}));

test('validateRoleManifest: the three contradictions of S7 are refused, each naming both keys', () => {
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
    const result = validateRoleManifest({ ...base, ...c.other, manifest: c.manifest });
    assert.equal(result.ok, false, `${c.what}: the contradiction must be refused at load`);
    if (result.ok) continue;
    const issues = result.issues.join(' | ');
    assert.match(issues, /manifest\.delegate/, `${c.what}: the declaration is named`);
    assert.match(issues, c.otherKey, `${c.what}: and so is the key it contradicts (${issues})`);
  }
  // The declaration is only contradictory WITH those keys: without it the same file is a fine worker.
  assert.equal(validateRoleManifest({ ...base, lifecycle: 'one-shot', manifest: { tools: ['read'], rules: { subagent: 'deny' } } }).ok,
    true, 'a worker may be one-shot and may deny subagent');
});

test('the shipped root role declares `delegate`, and an untouched catalog still spawns workers', () => {
  const { role, manifest } = composeForRole('master', [], { loadRoleOpts: { builtinDirect: true } });
  assert.deepEqual(role.manifest.delegate, {}, 'the root is a delegating role like any other — any target it can resolve');
  // A3 held with the spec's first reading (workers only) and still holds with this one: the root's
  // own behaviour is unchanged, because nothing else in the catalog declares `delegate`.
  // The declaration changes nothing about what the root can do today: same tools, same stance.
  assert.deepEqual(manifest.tools, ['bash', 'bg_job', 'edit', 'glob', 'grep', 'pwsh', 'read', 'subagent', 'web_search', 'write']);
  assert.equal(manifest.unknownTools, 'allow');
  assert.equal(role.lifecycle, undefined, 'a persistent root: the depth work never gives a role a lifetime');
  // Every other shipped role stays a worker, so upgrading grants nobody a new capability (A3).
  const worker = loadRoleConfig('worker-default', { builtinDirect: true });
  assert.equal(worker.manifest.delegate, undefined, 'worker-default declares nothing: a worker by absence');
});

test('validateRoleManifest: rejects every contract violation with a locatable issue', () => {
  const cases: Array<{ what: string; input: unknown; expect: string }> = [
    { what: 'version not x.y.z', input: { ...READONLY, version: '1.0' }, expect: 'version' },
    { what: 'version is a number', input: { ...READONLY, version: 1 }, expect: 'version' },
    { what: 'removed roleType key', input: { ...READONLY, roleType: 'executor' }, expect: 'roleType' },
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
    { what: 'delegate.spawn entry that is not a role name', input: { ...READONLY, manifest: { ...READONLY.manifest, delegate: { spawn: ['Tech Lead'] } } }, expect: 'Tech Lead' },
    { what: 'duplicate delegate.spawn entry', input: { ...READONLY, manifest: { ...READONLY.manifest, delegate: { spawn: ['reviewer', 'reviewer'] } } }, expect: 'duplicate' },
  ];
  for (const { what, input, expect } of cases) {
    const result = validateRoleManifest(input);
    assert.equal(result.ok, false, `${what}: expected a rejection`);
    const issues = result.ok ? [] : result.issues;
    assert.ok(issues.some((issue) => issue.includes(expect)), `${what}: expected an issue mentioning "${expect}" (got ${issues.join(' | ')})`);
  }
});

test('validateRoleManifest: an ask rule is rejected, naming the value and the missing gate', () => {
  const result = validateRoleManifest({ ...READONLY, manifest: { ...READONLY.manifest, rules: { '*': 'ask' } } });
  assert.equal(result.ok, false, 'ask must never survive validation: nothing could ever grant it');
  if (result.ok) return;
  assert.deepEqual(result.issues, [
    'rules["*"]: "ask" is not a permission — piher ships no human-gate tool, so use "allow" or "deny"',
  ], 'one issue, on the rule that carried it, and it says why');
});

/* ── role-loader: layered lookup ───────────────────────────────────── */
const CUSTOM = {
  name: 'reviewer', version: '2.5.0', description: 'read-only review',
  manifest: { tools: ['read', 'grep', 'web_search', 'sample_tool', 'ask_user_question'], rules: { write: 'deny', edit: 'deny' } },
};

/** Windows-shaped base: layer dirs must be derived through roleLayers, never pasted in by hand. */
const WIN = 'F:\\ws';
const [wsDir, userLayerDir, builtinLayerDir] = roleLayers({ baseDir: WIN }).map((layer) => layer.dir);

/** Legacy single-reader injection (bundled-layer semantics); a string value is raw file text. */
const flatRead = (files: Record<string, unknown>): RoleReader => (name) => {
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

test('loadRoleConfig: missing file, illegal names and malformed manifests are classified', () => {
  const cases: Array<{ what: string; name: string; code: string; files?: Record<string, unknown>; layers?: [Record<string, unknown>, Record<string, unknown>?, Record<string, unknown>?]; msg?: RegExp[]; issues?: RegExp[] }> = [
    { what: 'missing file', name: 'nope', files: {}, code: 'ROLE_NOT_FOUND' },
    { what: 'malformed JSON', name: 'broken', files: { 'broken.json': '{not json' }, code: 'INVALID_ROLE_CONFIG', msg: [/JSON/] },
    { what: 'contract violations', name: 'bad', files: { 'bad.json': { name: 'bad', version: '1.0', roleType: 'nope', manifest: { tools: [] } } }, code: 'INVALID_ROLE_CONFIG', issues: [/version/, /roleType/, /tools/] },
    { what: 'manifest under a different name', name: 'alpha', files: { 'alpha.json': { ...CUSTOM, name: 'beta' } }, code: 'INVALID_ROLE_CONFIG', msg: [/beta/] },
    // A hit that fails validation must fail loudly instead of falling through to a lower layer's copy.
    { what: 'invalid manifest at the hit layer', name: 'reviewer', layers: [{ 'reviewer.json': { ...CUSTOM, manifest: { tools: [] } } }, {}, { 'reviewer.json': CUSTOM }], code: 'INVALID_ROLE_CONFIG', msg: [/workspace/] },
  ];
  for (const c of cases) {
    const opts = c.layers ? { layerRead: layerRead(...c.layers), baseDir: WIN } : { read: flatRead(c.files ?? {}) };
    assert.throws(() => loadRoleConfig(c.name, opts), (e: unknown) => {
      const err = e as RoleLoaderError;
      return err.code === c.code && (c.msg ?? []).every((n) => n.test(err.message)) && (c.issues ?? []).every((n) => n.test(err.issues.join('\n')));
    }, c.what);
  }

  // An illegal name must be rejected before any disk access.
  let touched = false;
  const spy = (): string => { touched = true; throw new Error('should not read'); };
  for (const bad of ['../secret', 'a/b', 'A_B', '.hidden', '', 'café']) {
    assert.throws(() => loadRoleConfig(bad, { read: spy }), (e: unknown) => (e as RoleLoaderError).code === 'ROLE_NOT_FOUND', bad);
  }
  assert.equal(touched, false, 'an illegal name must never touch disk');
});

test('bundled manifests: loadable for both built-ins, and worker mirrors master minus the excluded families', () => {
  for (const name of ['worker-default', 'master']) {
    const role = loadRoleConfig(name);
    assert.equal(role.name, name); assert.match(role.version, /^\d+\.\d+\.\d+$/, name);
    assert.equal(role.model, undefined, `${name} leaves model routing to the process default`);
  }
  // D83 inheritance: worker-default.tools ≡ master.tools − subagent − bg_job, pinned against drift.
  const EXCLUDED = ['subagent', 'bg_job'];
  const master = loadRoleConfig('master');
  const worker = loadRoleConfig('worker-default');
  assert.deepEqual(
    [...new Set(worker.manifest.tools)].sort(),
    [...new Set(master.manifest.tools.filter((t) => !EXCLUDED.includes(t)))].sort(),
  );
  for (const family of EXCLUDED) assert.equal(worker.manifest.rules?.[family], 'deny', `${family} stays denied under unknownTools=allow`);
  // Placement of the tool families the bundled master really carries (never a fixture-only name):
  // the two herdr families, pwsh and web search must not drift out of the bundled file.
  for (const need of ['subagent', 'bg_job', 'pwsh', 'web_search']) {
    assert.ok(master.manifest.tools.includes(need), `tool placement: ${need}`);
  }
  assert.equal(master.manifest.unknownTools, 'allow'); assert.equal(worker.manifest.unknownTools, 'allow');
});

test('layers: workspace wins over user, user over absent, and a miss lists every layer tried', () => {
  const read = layerRead({ 'reviewer.json': { ...CUSTOM, description: 'from ws' } }, { 'reviewer.json': { ...CUSTOM, description: 'from user' }, 'auditor.json': { ...CUSTOM, name: 'auditor' } });
  const hit = loadRoleConfig('reviewer', { layerRead: read, baseDir: WIN });
  assert.equal(hit.description, 'from ws');
  // A hit is returned validated and verbatim: the `*`-allow default is added by composeForRole, not here.
  assert.deepEqual(hit.manifest.tools, CUSTOM.manifest.tools); assert.deepEqual(hit.manifest.rules, CUSTOM.manifest.rules);
  assert.equal(loadRoleConfig('auditor', { layerRead: read, baseDir: WIN }).description, 'read-only review');

  assert.throws(() => loadRoleConfig('ghost', { layerRead: layerRead({}), baseDir: WIN }), (e: unknown) => {
    const message = (e as Error).message;
    return (e as RoleLoaderError).code === 'ROLE_NOT_FOUND' && /workspace/.test(message) && /user/.test(message) && /builtin/.test(message);
  });

  // Layer layout: workspace → user → bundled, with the workspace one derived from the base dir.
  const WS = process.platform === 'win32' ? 'F:\\ws' : '/ws';
  assert.equal(workspaceRolesDir(WS), join(WS, '.piher', 'agents')); assert.equal(workspaceRolesDir(), join(process.cwd(), '.piher', 'agents'));
  assert.match(userRolesDir().replace(/\\/g, '/'), /\/piher\/agents$/);
  const layers = roleLayers({ baseDir: WS });
  assert.equal(layers.length, 3); assert.match(layers[0]!.dir.replace(/\\/g, '/'), /\.piher\/agents$/);
  assert.match(layers[2]!.dir.replace(/\\/g, '/'), /src\/agents$/);
});

test('layers: a reserved built-in name may not be overridden, and builtinDirect ignores the bait', () => {
  const read = layerRead({ 'master.json': { ...CUSTOM, name: 'master' } }, { 'worker-default.json': { ...CUSTOM, name: 'worker-default' } });
  for (const name of RESERVED_ROLE_NAMES) {
    assert.throws(() => loadRoleConfig(name, { layerRead: read, baseDir: WIN }),
      (e: unknown) => (e as RoleLoaderError).code === 'ROLE_RESERVED' && (e as Error).message.includes(name), name);
  }

  // builtinDirect is the master's self-application path: skipping the user layers keeps a workspace
  // master.json from making self-application fail open.
  const bundled: LayerReader = (dir, fileName) =>
    dir === ROLES_DIR ? (existsSync(join(dir, fileName)) ? readFileSync(join(dir, fileName), 'utf8') : null) : read(dir, fileName);
  const role = loadRoleConfig('master', { layerRead: bundled, baseDir: WIN, builtinDirect: true });
  assert.notEqual(role.version, CUSTOM.version); assert.ok(role.manifest.tools.includes('subagent'));
});

test('listRoleNames: the workspace and user layers, deduped and sorted, built-ins excluded', withCleanup(async (cleanup) => {
  const ws = cleanup.tempDir('roles-ws').path;
  const user = cleanup.tempDir('roles-user').path;
  await mkdir(join(ws, '.piher', 'agents'), { recursive: true });
  for (const name of ['reviewer', 'auditor']) await writeFile(join(ws, '.piher', 'agents', `${name}.json`), '{}');
  await writeFile(join(ws, '.piher', 'agents', 'notes.txt'), 'ignored');
  for (const name of ['auditor', 'builder']) await writeFile(join(user, `${name}.json`), '{}');
  // `auditor` appears in both layers, so it is listed once.
  assert.deepEqual(listRoleNames(ws, user), ['auditor', 'builder', 'reviewer']);
  // Missing directories contribute nothing instead of throwing.
  assert.deepEqual(listRoleNames(join(ws, 'absent'), join(user, 'absent')), []);
}));

/* ── manifest-compose ──────────────────────────────────────────────── */
test('composeManifest: union of baseline and suggestion, deterministic order, deny wins', () => {
  const union = composeManifest({ roleBaseline: ['bash', 'edit', 'write', 'sample_tool'], modelSuggested: ['read', 'grep', 'bash'], rulePermissions: { '*': 'allow' } });
  assert.deepEqual(union.tools, ['bash', 'edit', 'grep', 'read', 'sample_tool', 'write']);

  const denied = composeManifest({ roleBaseline: ['bash', 'edit', 'read', 'sample_tool'], modelSuggested: ['write', 'bash'], rulePermissions: { write: 'deny', edit: 'deny', '*': 'allow' } });
  assert.deepEqual(denied.tools, ['bash', 'read', 'sample_tool']);
  assert.deepEqual(denied.permissions, { write: 'deny', edit: 'deny', bash: 'allow', read: 'allow', sample_tool: 'allow' });

  // Rule mix (websearch shape): deny excludes, allow keeps, both stay visible in permissions.
  const mixed = composeManifest({ roleBaseline: ['bash', 'read', 'grep', 'web_search', 'sample_tool'], modelSuggested: ['bash', 'write'], rulePermissions: { bash: 'allow', write: 'deny', edit: 'deny', '*': 'allow' } });
  assert.deepEqual(mixed.tools, ['bash', 'grep', 'read', 'sample_tool', 'web_search']); assert.equal(mixed.permissions.bash, 'allow');
  assert.equal(mixed.permissions.write, 'deny');
});

test('composeManifest: `*` supplies the default, explicit rules win, deny rules survive outside the tool set', () => {
  const explicit = composeManifest({ roleBaseline: ['read', 'sample_tool'], modelSuggested: [], rulePermissions: { '*': 'allow', read: 'deny' } });
  assert.deepEqual(explicit.permissions, { read: 'deny', sample_tool: 'allow' });
  assert.deepEqual(explicit.tools, ['sample_tool']);

  const noStar = composeManifest({ roleBaseline: ['read', 'sample_tool'], modelSuggested: [], rulePermissions: { write: 'deny' } });
  assert.deepEqual(noStar.permissions, { write: 'deny', read: 'allow', sample_tool: 'allow' });

  const stance = composeManifest({ roleBaseline: ['bash', 'read', 'sample_tool'], modelSuggested: [], rulePermissions: { subagent: 'deny', terminal: 'deny', '*': 'allow' }, unknownTools: 'allow' });
  assert.equal(stance.unknownTools, 'allow'); assert.equal(stance.permissions.subagent, 'deny');
  assert.ok(!stance.tools.includes('subagent'));
});

test('composeManifest: empty result and empty baseline are loud, non-string tools are dropped', () => {
  assert.throws(() => composeManifest({ roleBaseline: ['bash'], modelSuggested: ['read'], rulePermissions: { bash: 'deny', read: 'deny', '*': 'deny' } }),
    (e: unknown) => e instanceof ManifestError && e.code === 'EMPTY_MANIFEST' && /bash/.test(e.message) && /read/.test(e.message));
  assert.throws(() => composeManifest({ roleBaseline: [], modelSuggested: ['bash'], rulePermissions: { '*': 'allow' } }),
    (e: unknown) => e instanceof ManifestError && e.code === 'INVALID_ROLE_CONFIG' && /baseline tools/.test(e.message));

  const dirty = { roleBaseline: ['read', 'sample_tool', 42 as never], modelSuggested: [], rulePermissions: {} };
  assert.deepEqual(composeManifest(dirty).tools, ['read', 'sample_tool']);
  assert.deepEqual(composeManifest(dirty), composeManifest(dirty), 'composition is deterministic');
});

test('toRuntimeManifest: one projection from a composed profile to the runtime shape', () => {
  const composed = composeForRole('master', [], { loadRoleOpts: { builtinDirect: true } });
  const runtime = toRuntimeManifest(composed);
  assert.equal(runtime.role, 'master'); assert.equal(runtime.version, composed.role.version);
  assert.deepEqual(runtime.tools, composed.manifest.tools); assert.deepEqual(runtime.permissions, composed.manifest.permissions);
  assert.equal(runtime.unknownTools, composed.manifest.unknownTools);
  assert.equal(runtime.guidelines, undefined, 'master ships no guidelines');
  assert.equal(runtime.instructions, undefined, 'master ships no instructions');
  // S1/S4: the declaration travels with the role the process holds, so a child carries its own edge.
  assert.deepEqual(runtime.delegate, {}, 'the root carries the declaration it was composed from');
  const worker = toRuntimeManifest(composeForRole('worker-default', [], { loadRoleOpts: { builtinDirect: true } }));
  assert.equal(worker.delegate, undefined, 'and a worker carries none: absence is the fact');
});

test('role text: guidelines and instructions both reach the runtime shape, and instructions never leaves it', () => {
  const role = {
    name: 'reviewer', version: '1.0.0', model: 'opencode-go/deepseek-v4.1-flash', thinking: 'high',
    guidelines: ['judge the change, do not edit it'],
    instructions: 'You are one-shot: your final message is the verdict.',
    manifest: { tools: ['read', 'bash'], rules: { subagent: 'deny', terminal: 'deny' }, unknownTools: 'deny' },
  };
  const ok = validateRoleManifest(role);
  assert.equal(ok.ok, true, JSON.stringify(ok.ok ? [] : ok.issues));
  const composed = composeForRole('reviewer', [], { loadRole: () => role as never });
  const runtime = toRuntimeManifest(composed);
  assert.deepEqual(runtime.guidelines, role.guidelines);
  assert.equal(runtime.instructions, role.instructions);
  // A narrow baseline with no coordination floor is now legal (P1 relaxes the old constraint).
  assert.deepEqual(runtime.tools, ['bash', 'read']);
  assert.deepEqual(parseRuntimeManifest(JSON.stringify({ ...runtime, instructions: '   ' }))?.instructions, undefined);
});

/* ── tool-gate: runtime gate and visibility ────────────────────────── */
const WORKER: RuntimeRoleManifest = { role: 'worker-readonly', version: '1.1.0', tools: ['bash', 'read', 'grep', 'web_search', 'sample_tool', 'ask_user_question'], permissions: { bash: 'deny', write: 'deny', '*': 'allow' } };
const STANCE: RuntimeRoleManifest = { role: 'worker-default', version: '1.3.0', tools: ['bash', 'read', 'sample_tool'], permissions: { subagent: 'deny', terminal: 'deny', '*': 'allow' }, unknownTools: 'allow' };

test('planToolGate: no manifest stays open; allow/deny follow the manifest and the stance', () => {
  const cases: Array<{ what: string; tool: string; manifest: RuntimeRoleManifest | null; kind: string; reason?: RegExp[] }> = [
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
  for (const raw of [undefined, '', 'not-json', 'null', '[]', '{"tools":["bash"]}', '{"role":"w"}', '{"role":1,"tools":["bash"]}', '{"role":"w","tools":"bash"}']) {
    assert.equal(parseRuntimeManifest(raw), null, JSON.stringify(raw));
  }
  const ok = parseRuntimeManifest(JSON.stringify({ role: 'worker-readonly', tools: ['bash', 'read'], permissions: { '*': 'allow' }, unknownTools: 'allow' }));
  assert.equal(ok?.role, 'worker-readonly'); assert.deepEqual(ok?.tools, ['bash', 'read']);
  assert.equal(ok?.unknownTools, 'allow');

  const garbage = parseRuntimeManifest(JSON.stringify({ role: 'w', tools: ['bash'], permissions: {}, unknownTools: 'maybe' }));
  assert.equal(garbage?.unknownTools, 'deny'); assert.equal(planToolGate('muse_deep_think', garbage).kind, 'deny');
  assert.deepEqual(parseRuntimeManifest(JSON.stringify({ role: 'w', tools: [], guidelines: [' ok ', 7, ''] }))?.guidelines, [' ok ']);

  // S4: the declaration is sanitized on the way in, so an env value can never authorize an edge with
  // a shape no role file could have written — and a list nothing valid survives widens nothing.
  const declared = parseRuntimeManifest(JSON.stringify({
    role: 'w', tools: ['read'], permissions: {}, delegate: { spawn: ['tech-lead', 'Tech Lead', 'tech-lead'] },
  }));
  assert.deepEqual(declared?.delegate, { spawn: ['tech-lead'] }, 'role names only, deduped');
  assert.deepEqual(parseRuntimeManifest(JSON.stringify({ role: 'w', tools: ['read'], delegate: {} }))?.delegate, {},
    'an open declaration is a shape of its own');
  for (const raw of [true, 'yes', { spawn: 'tech-lead' }, { spawn: ['Tech Lead'] }, { spwan: ['a'] }, null]) {
    assert.equal(parseRuntimeManifest(JSON.stringify({ role: 'w', tools: ['read'], delegate: raw }))?.delegate, undefined,
      `delegate ${JSON.stringify(raw)} grants nothing`);
  }
});

/* ── role-state: replay, change-only writes, switch planning ───────── */
const WORKER_STATE_MANIFEST: RuntimeRoleManifest = { role: 'worker-default', version: '1.0.0', tools: ['read', 'bash', 'grep', 'sample_tool', 'ask_user_question'], permissions: { '*': 'allow' }, unknownTools: 'deny' };

test('replay: takes the last well-formed entry and skips junk without losing the rest', () => {
  const entries = [
    { type: 'custom', customType: 'piher.role-manifest', data: { version: 1, role: 'worker-default', tools: ['read'], permissions: {}, unknownTools: 'deny' } },
    { type: 'message', role: 'user' },
    { type: 'custom', customType: 'piher.subs', data: { version: 2, subs: [] } },
    { type: 'custom', customType: 'piher.role-manifest', data: { role: 42 } }, // malformed: role is not a string
    { type: 'custom', customType: 'piher.role-manifest', data: { version: 1, role: 'reviewer', tools: ['read', 'grep'], permissions: { write: 'deny' }, unknownTools: 'allow', guidelines: ['bash is only for running tests'], origin: 'switch', switchedBy: 'p-master', ts: 123 } },
  ];
  const rec = latestRoleManifestRecord(entries);
  assert.equal(rec?.role, 'reviewer'); assert.equal(rec?.origin, 'switch');
  assert.equal(rec?.switchedBy, 'p-master'); assert.equal(rec?.ts, 123);
  assert.deepEqual(rec?.guidelines, ['bash is only for running tests']); assert.equal(latestRoleManifestRecord([entries[3], { type: 'custom', customType: 'x', data: null }]), null);
});

test('replay: malformed fields fall back to defaults and feed manifestFromRecord', () => {
  const rec = latestRoleManifestRecord([{ type: 'custom', customType: 'piher.role-manifest', data: { role: 'r', tools: ['read'], permissions: 'not-an-object', guidelines: ['ok', 7, null], unknownTools: 'weird' } }]);
  assert.ok(rec); assert.deepEqual(rec.guidelines, ['ok']);
  assert.deepEqual(rec.permissions, {}); assert.equal(rec.unknownTools, 'deny');
  const manifest = manifestFromRecord(rec);
  assert.equal(manifest.role, 'r'); assert.equal(manifest.version, undefined);
  assert.deepEqual(manifest.tools, ['read']); assert.deepEqual(manifest.guidelines, ['ok']);

  const empty = latestRoleManifestRecord([{ type: 'custom', customType: 'piher.role-manifest', data: { role: 'r', tools: ['read'], guidelines: [] } }]);
  assert.ok(empty); assert.equal(empty.guidelines, undefined);
  assert.equal(manifestFromRecord(empty).guidelines, undefined);
});

test('roleRecordDiffers: writes the anchor once, then only when role, tools or the declaration changed', () => {
  const state = initialRoleState(WORKER_STATE_MANIFEST);
  const record = (over: Partial<RoleManifestRecord> = {}): RoleManifestRecord => ({ version: 1 as const, role: 'worker-default', tools: [...WORKER_STATE_MANIFEST.tools], permissions: {}, unknownTools: 'deny' as const, ...over });
  const cases: Array<[string, RoleManifestRecord | null, boolean]> = [
    ['first start must write the anchor', null, true],
    ['resume without a switch is a no-op', record(), false],
    ['role changed', record({ role: 'reviewer', tools: ['read'] }), true],
    ['a manifest evolution rewrites', record({ tools: ['read'] }), true],
  ];
  for (const [what, rec, expect] of cases) assert.equal(roleRecordDiffers(rec, state), expect, what);
  assert.equal(roleRecordDiffers(record(), initialRoleState(null)), false, 'unarmed sessions never write');
});

test('replay: the declaration rides the record, so a replayed role keeps the edges it was given (S4)', () => {
  const entry = (delegate?: unknown): unknown => ({
    type: 'custom', customType: 'piher.role-manifest',
    data: { version: 1, role: 'project-owner', tools: ['read', 'subagent'], permissions: { '*': 'allow' }, ...(delegate ? { delegate } : {}) },
  });
  const rec = latestRoleManifestRecord([entry({ spawn: ['tech-lead'] })]);
  assert.deepEqual(rec?.delegate, { spawn: ['tech-lead'] });
  assert.deepEqual(manifestFromRecord(rec!).delegate, { spawn: ['tech-lead'] }, 'the replayed role carries its edges');

  // A record written before the key existed carries none — replay must not invent one.
  const old = latestRoleManifestRecord([entry()]);
  assert.equal(old?.delegate, undefined);
  assert.equal(manifestFromRecord(old!).delegate, undefined);

  // The declaration is part of what the anchor records: a changed one rewrites it on the next sync.
  const state = initialRoleState({ role: 'project-owner', tools: ['read', 'subagent'], permissions: { '*': 'allow' }, delegate: {} });
  assert.equal(roleRecordDiffers(rec!, state), true, 'the anchor follows the declaration');
  assert.equal(roleRecordDiffers(rec!, initialRoleState({ ...state.manifest!, delegate: { spawn: ['tech-lead'] } })), false);
});

test('planRoleSwitch: widening is "the target adds a tool", diffs are both directions', () => {
  const cases: Array<[string, string[], string[], { widening: boolean; added: string[]; removed: string[] }]> = [
    ['widening', ['read', 'grep'], ['read', 'grep', 'bash'], { widening: true, added: ['bash'], removed: [] }],
    ['narrowing', ['read', 'bash', 'edit'], ['read', 'bash'], { widening: false, added: [], removed: ['edit'] }],
  ];
  for (const [what, from, to, expect] of cases) assert.deepEqual(planRoleSwitch(from, to), expect, what);
});

test('planSwitchActiveTools: the universe is every registered tool, so a switch can re-admit tools', () => {
  const REGISTERED = ['read', 'bash', 'edit', 'write', 'grep', 'sample_tool', 'ask_user_question', 'subagent'];
  const cases: Array<{ what: string; tools: string[]; registered: string[]; opts?: Parameters<typeof planSwitchActiveTools>[2]; expect: string[] }> = [
    // worker-default (no edit/write) pruned the active set; switching to a role that allows edit must
    // re-admit it, which intersection with the CURRENT active set could not do.
    { what: 're-admits pruned tools', tools: ['read', 'bash', 'edit', 'sample_tool', 'ask_user_question'], registered: REGISTERED, expect: ['read', 'bash', 'edit', 'sample_tool', 'ask_user_question'] },
    // Allow stance: keep every registered tool but the explicit denies.
    { what: 'allow stance keeps registered tools', tools: ['read', 'bash'], registered: ['read', 'bash', 'web_search', 'subagent', 'sample_tool'], opts: { unknownTools: 'allow', permissions: { subagent: 'deny' } }, expect: ['read', 'bash', 'web_search', 'sample_tool'] },
    // Unregistered manifest entries are ignored; an empty result is a legitimate shrink, not a no-op.
    { what: 'unregistered entries are ignored', tools: ['read', 'ghost_tool'], registered: ['read', 'bash'], expect: ['read'] },
    { what: 'all tools unknown', tools: ['nope'], registered: ['read', 'bash'], expect: [] },
  ];
  for (const c of cases) assert.deepEqual(planSwitchActiveTools(c.tools, c.registered, c.opts), c.expect, c.what);
});

test('initialRoleState: env origin with no switch trace; a bare pi session carries no manifest', () => {
  const state = initialRoleState(WORKER_STATE_MANIFEST);
  assert.equal(state.manifest?.role, 'worker-default'); assert.equal(state.origin, 'env');
  assert.equal(state.switchedBy, null); assert.equal(state.switchedAt, null);
  assert.equal(initialRoleState(null).manifest, null);
});

/* ── role catalog (S20): the spawn menu is derived from the manifests ── */
test('renderRoleCatalog: layer then name, deduped by layer, reserved and non-invocable roles absent', () => {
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
  const lines = renderRoleCatalog(entries).split('\n');
  assert.equal(lines[0], 'Roles a `subagent` spawn can name (`role` parameter):');
  assert.deepEqual(lines.slice(1, 4), [
    '- reviewer — ws reviewer',
    '- recon — read-only scout',
    '- worker — general worker',
  ]);
  assert.equal(lines[4], '- (default) — `worker-default`, used when `role` is omitted');
  assert.equal(lines.length, 5, 'no hidden line while the catalog fits');
  const text = lines.join('\n');
  assert.doesNotMatch(text, /master/, 'reserved names never reach the menu');
  assert.doesNotMatch(text, /secret/, 'modelInvocable: false stays out of the menu');
  assert.doesNotMatch(text, /worker-default —/, 'the default appears only as the closing line');
  // A multi-line description is collapsed: the cap speaks in lines, so each role is one.
  assert.match(renderRoleCatalog([{ name: 'x', description: 'one\n  two', layer: 0 }]), /^- x — one two$/m);
  // No entries at all still teaches the default.
  assert.equal(renderRoleCatalog([]), `${lines[0]}\n${lines[4]}`);
});

test('renderRoleCatalog: past the cap it says how many roles are hidden and where to look', () => {
  const entries: CatalogEntry[] = Array.from({ length: CATALOG_MAX_ROLES + 3 }, (_, i) => ({
    name: `role-${String(i).padStart(2, '0')}`, description: `r${i}`, layer: 0,
  }));
  const lines = renderRoleCatalog(entries, { searchDirs: ['/ws/.piher/agents'] }).split('\n');
  const bullets = lines.filter((l) => l.startsWith('- ') && !l.startsWith('- (default)'));
  assert.equal(bullets.length, CATALOG_MAX_ROLES + 1, `${CATALOG_MAX_ROLES} roles plus the one truncation line`);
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

/** Boots the role runtime on a temp workspace+user layer pair (HOME keeps `~/.pi/agent/piher/agents` out). */
async function mountRoleRuntime(opts: {
  mountsMaster: boolean;
  ws: string;
  /** `PIHER_SUBAGENT=1` at this process: a piher child carries the report-economy section. */
  isSubagent?: boolean;
  /** Override the armed worker manifest; `null` boots a plain no-role task. */
  manifest?: RuntimeRoleManifest | null;
}) {
  const pi = fakePi();
  // The menu exists only where spawning does: the master's registered tool set.
  if (opts.mountsMaster) pi.registerTool({ name: 'subagent' } as never);
  const runtime = createRoleRuntime({
    pi: pi as never,
    roleBase: opts.ws,
    // Armed, so /piher-role has something to switch away from (unless overridden).
    initialManifest: opts.manifest !== undefined ? opts.manifest : {
      role: 'worker', version: '1.0.0', tools: ['read'], permissions: { '*': 'allow' },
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

test('role runtime: piher-roles is the derived menu, byte-identical until a switch recomputes it', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  const home = cleanup.tempDir('catalog-home').path;
  env.set('HOME', home);
  env.set('PI_CODING_AGENT_DIR', join(home, '.pi', 'agent'));
  const ws = cleanup.tempDir('catalog-ws').path;
  const wsDir = join(ws, '.piher', 'agents');
  const userDir = join(home, '.pi', 'agent', 'piher', 'agents');
  await mkdir(wsDir, { recursive: true });
  await mkdir(userDir, { recursive: true });
  await writeFile(join(wsDir, 'worker.json'), JSON.stringify({ name: 'worker', version: '1.0.0', description: 'worker role', manifest: { tools: ['read'] } }));
  // Every role this session may switch INTO declares `delegate`: the runtime below mounts a master
  // tree, and a switch that contradicted that mount is refused (see the mount-guard test). Each also
  // carries `subagent`: a role that mounts the tree and cannot use it is refused at load (S7).
  await writeFile(join(userDir, 'reviewer.json'), JSON.stringify({ name: 'reviewer', version: '1.0.0', description: 'static reviewer', manifest: { tools: ['read', 'subagent'], delegate: {} } }));
  await writeFile(join(userDir, 'recon.json'), JSON.stringify({ name: 'recon', version: '1.0.0', description: 'read-only scout', manifest: { tools: ['read', 'subagent'], delegate: {} } }));
  await writeFile(join(userDir, 'probe.json'), JSON.stringify({ name: 'probe', version: '1.0.0', description: 'internal', modelInvocable: false, manifest: { tools: ['read', 'subagent'], delegate: {} } }));

  const { runtime, sections } = await mountRoleRuntime({ mountsMaster: true, ws });
  const first = (await sections())['piher-roles'];
  assert.ok(first, 'a spawning session gets the menu');
  assert.match(first, /^- worker — worker role$/m);
  assert.match(first, /^- reviewer — static reviewer$/m);
  assert.match(first, /^- recon — read-only scout$/m);
  assert.match(first, /^- \(default\) — `worker-default`/m);
  assert.doesNotMatch(first, /master|probe/, 'reserved and non-invocable roles stay out');
  for (const line of first.split('\n').slice(1)) assert.ok(line.length > 0);

  // The catalog is computed once per session: a second turn hands pi an identical section (no diff, no churn).
  assert.equal((await sections())['piher-roles'], first, 'byte-identical while the catalog is unchanged');
  assert.equal((await sections())['piher-roles'], first);

  // A role written mid-session appears on the next recompute — a switch, with no skill file edited.
  await writeFile(join(wsDir, 'auditor.json'), JSON.stringify({ name: 'auditor', version: '1.0.0', description: 'audits a branch', manifest: { tools: ['read'] } }));
  assert.equal((await sections())['piher-roles'], first, 'nothing recomputes without a switch');
  const switched = await runtime.applyRoleSwitch('reviewer');
  assert.equal(switched.ok, true, switched.message);
  const after = (await sections())['piher-roles'];
  assert.match(after, /^- auditor — audits a branch$/m, 'the new workspace role is now advertised');
  assert.match(after, /^- worker — worker role$/m, 'the rest of the catalog survived the recompute');
  assert.notEqual(after, first);
}));

test('mount guard: a switch that contradicts the process’s delegation is refused, naming why (S1, S2, S10)', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HOME', cleanup.tempDir('catalog-home-mount').path);
  const ws = cleanup.tempDir('catalog-ws-mount').path;
  const wsDir = join(ws, '.piher', 'agents');
  await mkdir(wsDir, { recursive: true });
  await writeFile(join(wsDir, 'bounds-worker.json'), JSON.stringify({
    name: 'bounds-worker', version: '1.0.0', manifest: { tools: ['read'] },
  }));
  await writeFile(join(wsDir, 'project-owner.json'), JSON.stringify({
    name: 'project-owner', version: '1.0.0', manifest: { tools: ['read', 'subagent'], delegate: {} },
  }));

  // A process that mounts the tree cannot become a role that declares none: its subtree would keep
  // running behind a manifest that hides the tool reaching it.
  const mounted = await mountRoleRuntime({ mountsMaster: true, ws });
  const away = await mounted.runtime.applyRoleSwitch('bounds-worker');
  assert.equal(away.ok, false, 'the switch is refused');
  assert.match(away.message, /role "bounds-worker" declares no `delegate`/, 'naming the target and the key');
  assert.match(away.message, /fixed when it starts/, 'and the fact it cannot change');
  assert.equal(mounted.runtime.state.manifest?.role, 'worker', 'the manifest did not move');

  // ...and a process with no tree cannot become a role that declares one: it has nothing to mount.
  const bare = await mountRoleRuntime({ mountsMaster: false, ws });
  const into = await bare.runtime.applyRoleSwitch('project-owner');
  assert.equal(into.ok, false, 'the switch is refused');
  assert.match(into.message, /role "project-owner" declares `delegate`/, 'naming the target and the key');
  assert.match(into.message, /mounts no master tree/, 'and why it cannot hold it');

  // The direction that agrees with the mount is a normal switch (D77 widening is a separate
  // confirmation, not this guard).
  const allowed = await mounted.runtime.applyRoleSwitch('project-owner');
  assert.equal(allowed.ok, true, allowed.message);
  assert.equal(mounted.runtime.state.manifest?.role, 'project-owner');
}));

test('/piher-role offers exactly the names its own guard accepts (S1, S2, S10)', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HOME', cleanup.tempDir('catalog-home-menu').path);
  const ws = cleanup.tempDir('catalog-ws-menu').path;
  const wsDir = join(ws, '.piher', 'agents');
  await mkdir(wsDir, { recursive: true });
  await writeFile(join(wsDir, 'bounds-worker.json'), JSON.stringify({
    name: 'bounds-worker', version: '1.0.0', description: 'worker profile', manifest: { tools: ['read'] },
  }));
  await writeFile(join(wsDir, 'project-owner.json'), JSON.stringify({
    name: 'project-owner', version: '1.0.0', description: 'own a project',
    manifest: { tools: ['read', 'subagent'], delegate: {} },
  }));
  await writeFile(join(wsDir, 'half-broken.json'), '{not json');
  // A role whose own graph contradicts the catalog: it composes nowhere, so a switch would refuse it
  // one step later. The menu must not offer what the guard refuses, and must say why.
  await writeFile(join(wsDir, 'ghostly.json'), JSON.stringify({
    name: 'ghostly', version: '1.0.0', manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['nobody'] } },
  }));

  /** The one notification the command sends: `Available:`, then every hidden name with its reason. */
  const menu = async (mountsMaster: boolean): Promise<string> => {
    const { pi } = await mountRoleRuntime({ mountsMaster, ws });
    const seen: string[] = [];
    const ctx = { ui: { notify: (text: string) => { seen.push(text); } } };
    await pi.commands.get('piher-role')!.handler!('', ctx);
    assert.equal(seen.length, 1, `one notification: ${JSON.stringify(seen)}`);
    return seen[0]!;
  };
  const offered = (text: string): string => text.split('\n')[0]!.replace(/^.*Available: /, '');
  const hiddenLine = (text: string): string => text.split('\n').find((line) => line.startsWith('Hidden')) ?? '';

  // A process that mounts the tree may only switch into roles that declare `delegate`: the menu
  // offers those, and every name it left out carries the reason a person needs to fix the file.
  const mounted = await menu(true);
  assert.equal(offered(mounted), 'master, project-owner', `the mounted menu: ${mounted}`);
  const mountedHidden = hiddenLine(mounted);
  assert.match(mountedHidden, /^Hidden \(4\): /, `the short list says why it is short: ${mountedHidden}`);
  assert.match(mountedHidden, /bounds-worker — declares no `delegate`, and this process mounts a master tree/,
    'a worker role is hidden, and the reason says which fact disagrees');
  assert.match(mountedHidden, /half-broken — .*not valid JSON/, 'an unreadable role names the loader\u2019s own error');
  assert.match(mountedHidden, /ghostly — role graph: .*ghostly\.json.*entry "nobody"/,
    'and a role whose graph is refused names the file and the entry the switch would refuse it with');

  // ...and a worker pane is offered the worker roles, never a delegating one.
  const bare = await menu(false);
  assert.equal(offered(bare), 'bounds-worker, worker-default', `the worker menu: ${bare}`);
  const bareHidden = hiddenLine(bare);
  assert.match(bareHidden, /project-owner — declares `delegate`, and this process mounts no master tree/,
    'a delegating role is hidden from a process with no tree');
  assert.match(bareHidden, /master — /, 'nor the reserved root role is offered');
  assert.doesNotMatch(offered(bare), /project-owner|master/, 'the offered list carries neither');
}));

test('/piher-role reports the depth the catalog declares, measured from its files (S6)', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HOME', cleanup.tempDir('catalog-home-depth').path);
  const ws = cleanup.tempDir('catalog-ws-depth').path;
  const wsDir = join(ws, '.piher', 'agents');
  await mkdir(wsDir, { recursive: true });
  // A chain written down in three files, and one file whose declaration names nobody. Nothing in the
  // code knows this catalog: the number below is measured, which is the whole promise of S5/S6.
  await writeFile(join(wsDir, 'project-owner.json'), JSON.stringify({
    name: 'project-owner', version: '1.0.0',
    manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['tech-lead'] } },
  }));
  await writeFile(join(wsDir, 'tech-lead.json'), JSON.stringify({
    name: 'tech-lead', version: '1.0.0',
    manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['reviewer'] } },
  }));
  await writeFile(join(wsDir, 'reviewer.json'), JSON.stringify({ name: 'reviewer', version: '1.0.0', manifest: { tools: ['read'] } }));
  await writeFile(join(wsDir, 'ghostly.json'), JSON.stringify({
    name: 'ghostly', version: '1.0.0',
    manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['nobody'] } },
  }));

  const read = async (mountsMaster: boolean): Promise<string> => {
    const { pi } = await mountRoleRuntime({ mountsMaster, ws });
    const seen: string[] = [];
    await pi.commands.get('piher-role')!.handler!('', { ui: { notify: (text: string) => { seen.push(text); } } });
    assert.equal(seen.length, 1);
    return seen[0]!;
  };
  const mounted = await read(true);
  assert.match(mounted, /Depth: 3 roles declared — project-owner → tech-lead → reviewer/,
    `the declared chain, its length and its path: ${mounted}`);
  assert.match(mounted, /master reports height 1 instead: `delegate: \{\}` names no role/,
    'S5’s wording about an open role, on the surface that reports it');
  assert.match(mounted, /decided at spawn against this catalog — no number here bounds it, and the level ceiling defaults to none/,
    'and the belt is told not to read that 1 as a bound');
  assert.match(mounted, /1 role\(s\) could not be counted/, 'a declaration naming nobody is counted out loud');

  // A process that spawns nothing has no use for depth, and is told nothing about it.
  assert.doesNotMatch(await read(false), /Depth:/, 'the worker surface stays what it was');
}));

test('replay guard: a replayed role record never contradicts the mounted tree (S1, S2, S10)', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HOME', cleanup.tempDir('catalog-home-replay').path);
  const ws = cleanup.tempDir('catalog-ws-replay').path;
  const wsDir = join(ws, '.piher', 'agents');
  await mkdir(wsDir, { recursive: true });
  await writeFile(join(wsDir, 'bounds-worker.json'), JSON.stringify({
    name: 'bounds-worker', version: '1.0.0', manifest: { tools: ['read'] },
  }));
  await writeFile(join(wsDir, 'project-owner.json'), JSON.stringify({
    name: 'project-owner', version: '1.0.0', manifest: { tools: ['read', 'subagent'], delegate: {} },
  }));
  const record = (role: string): unknown => ({
    type: 'custom',
    customType: 'piher.role-manifest',
    data: { version: 1, role, manifestVersion: '1.0.0', tools: ['read'], permissions: { '*': 'allow' }, unknownTools: 'allow', origin: 'switch' },
  });
  const branchOf = (...roles: string[]): unknown => ({ sessionManager: { getBranch: () => roles.map(record) } });

  const { runtime } = await mountRoleRuntime({ mountsMaster: true, ws });
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  try {
    // A branch that recorded a worker role would hand a mounting process a manifest that hides the
    // tool its live subtree answers to. The mount wins, and the refusal is stated rather than swallowed.
    runtime.syncFromBranch(branchOf('bounds-worker'));
    assert.equal(runtime.state.manifest?.role, 'worker', 'the mounted role stands');
    const refusals = logged.filter((line) => /replayed role not adopted/.test(line));
    assert.equal(refusals.length, 1, `stated once: ${JSON.stringify(logged)}`);
    assert.match(refusals[0]!, /bounds-worker/, 'naming the record it refused');
    assert.match(refusals[0]!, /fixed when it starts/, 'and why');

    // A second sync of the same contradicting branch repeats nothing: the reason is stated once.
    runtime.syncFromBranch(branchOf('bounds-worker'));
    assert.equal(logged.filter((line) => /replayed role not adopted/.test(line)).length, 1);
    assert.equal(runtime.state.manifest?.role, 'worker');

    // A record that agrees with the mount is adopted, as it always was.
    runtime.syncFromBranch(branchOf('project-owner'));
    assert.equal(runtime.state.manifest?.role, 'project-owner', 'an agreeing record still replays');
  } finally {
    console.error = original;
  }
}));

test('a reserved name with a stray workspace file is offered by neither the menu nor the switch (S1, S12)', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HOME', cleanup.tempDir('catalog-home-decoy').path);
  const ws = cleanup.tempDir('catalog-ws-decoy').path;
  const wsDir = join(ws, '.piher', 'agents');
  await mkdir(wsDir, { recursive: true });
  await writeFile(join(wsDir, 'project-owner.json'), JSON.stringify({
    name: 'project-owner', version: '1.0.0', manifest: { tools: ['read', 'subagent'], delegate: {} },
  }));
  // A decoy for a reserved built-in. `master` resolves from the bundle for self-application, but the
  // workspace layer is where `listRoleNames` found this name — so the menu and the switch must agree
  // about what asking for `master` does here, and the loader's answer is a refusal naming the file.
  await writeFile(join(wsDir, 'master.json'), JSON.stringify({
    name: 'master', version: '1.0.0', manifest: { tools: ['read'] },
  }));

  const { pi, runtime } = await mountRoleRuntime({ mountsMaster: true, ws });
  const seen: string[] = [];
  const ctx = { ui: { notify: (text: string) => { seen.push(text); }, confirm: async () => true } };
  const command = pi.commands.get('piher-role')!;
  await command.handler!('', ctx);
  const menu = seen[0]!;
  const offered = menu.split('\n')[0]!.replace(/^.*Available: /, '');
  assert.equal(offered, 'project-owner', 'the decoy is not offered');
  assert.match(menu, /master — .*reserved built-in name/, `and the reason names the problem: ${menu}`);

  // The switch refuses it with the same fact — the menu offered nothing the guard would refuse.
  await command.handler!('master', ctx);
  const refusal = seen[1]!;
  assert.match(refusal, /^Error: /);
  assert.match(refusal, /reserved built-in name/);
  assert.match(refusal, /master\.json|rename it/, 'naming the file or the fix');
  assert.equal(runtime.state.manifest?.role, 'worker', 'and the manifest never moved');
}));

test('replay refusal forwards the real diagnostic of a role it cannot use (S5, S4)', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HOME', cleanup.tempDir('catalog-home-diag').path);
  const ws = cleanup.tempDir('catalog-ws-diag').path;
  const wsDir = join(ws, '.piher', 'agents');
  await mkdir(wsDir, { recursive: true });
  // The file parses and is a valid manifest: what it cannot do is name a role that resolves.
  await writeFile(join(wsDir, 'ghostly.json'), JSON.stringify({
    name: 'ghostly', version: '1.0.0', manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['nobody'] } },
  }));
  const record = {
    type: 'custom', customType: 'piher.role-manifest',
    data: { version: 1, role: 'ghostly', manifestVersion: '1.0.0', tools: ['read', 'subagent'], permissions: { '*': 'allow' }, unknownTools: 'allow', origin: 'switch' },
  };

  const { runtime } = await mountRoleRuntime({ mountsMaster: true, ws });
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  try {
    runtime.syncFromBranch({ sessionManager: { getBranch: () => [record] } });
    const refusal = logged.find((line) => /replayed role .* cannot be used here/.test(line)) ?? '';
    assert.ok(refusal, `a refusal was stated: ${JSON.stringify(logged)}`);
    assert.match(refusal, /ghostly\.json/, 'the file that holds the fault is named');
    assert.match(refusal, /entry "nobody"/, 'and the entry that resolves nowhere');
    assert.doesNotMatch(refusal, /could not be read/, 'not a file hunt: the diagnostic is the real one');
    assert.equal(runtime.state.manifest?.role, 'worker', 'the mounted role stands');
  } finally {
    console.error = original;
  }
}));

test('replay repair: a record written before the declaration travelled is mended from the role’s file (S4, S10)', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HOME', cleanup.tempDir('catalog-home-repair').path);
  const ws = cleanup.tempDir('catalog-ws-repair').path;
  const wsDir = join(ws, '.piher', 'agents');
  await mkdir(wsDir, { recursive: true });
  // The role's file declares WHO it may spawn; the record below (written by an older build) does not
  // carry that fact at all.
  await writeFile(join(wsDir, 'project-owner.json'), JSON.stringify({
    name: 'project-owner', version: '1.0.0', manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['reviewer'] } },
  }));
  await writeFile(join(wsDir, 'reviewer.json'), JSON.stringify({
    name: 'reviewer', version: '1.0.0', manifest: { tools: ['read'] },
  }));
  const record = {
    type: 'custom', customType: 'piher.role-manifest',
    data: { version: 1, role: 'project-owner', manifestVersion: '1.0.0', tools: ['read', 'subagent'], permissions: { '*': 'allow' }, unknownTools: 'allow', origin: 'switch' },
  };
  const branch = { sessionManager: { getBranch: () => [record] } };

  const { runtime } = await mountRoleRuntime({ mountsMaster: true, ws });
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  try {
    runtime.syncFromBranch(branch);
    assert.equal(runtime.state.manifest?.role, 'project-owner', 'the record is adopted: its role agrees with the mount');
    // The state that must never survive: a mounting process whose own role declares no spawn authority.
    assert.deepEqual(runtime.state.manifest?.delegate, { spawn: ['reviewer'] },
      'the declaration comes from the role\u2019s file, so this process can spawn what its role allows');
    const repairs = logged.filter((line) => /carried no `delegate` record/.test(line));
    assert.equal(repairs.length, 1, `stated once: ${JSON.stringify(logged)}`);
    assert.match(repairs[0]!, /project-owner\.json/, 'naming the file the fact came from');
    assert.match(repairs[0]!, /mounts a master tree/, 'and why the repair happened at all');

    // A second sync of the same branch repeats nothing.
    runtime.syncFromBranch(branch);
    assert.equal(logged.filter((line) => /carried no `delegate` record/.test(line)).length, 1);
  } finally {
    console.error = original;
  }

  // The other direction: a process that mounts no tree is never given a declaration by a repair.
  const bare = await mountRoleRuntime({ mountsMaster: false, ws });
  bare.runtime.syncFromBranch(branch);
  assert.equal(bare.runtime.state.manifest?.role, 'worker', 'a record that declares one is still refused by the mount');
  assert.equal(bare.runtime.state.manifest?.delegate, undefined, 'and no declaration is invented');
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
  assert.equal(deriveLevelCeiling({ role: { role: 'master', delegate: {} }, level: 1, baseDir: ws }), null,
    'an open declaration leaves no derived bound');

  // A process whose declaration names a chain measures the height below it, from the live manifest…
  const owner = { role: 'project-owner', delegate: { spawn: ['tech-lead'] } };
  assert.equal(deriveLevelCeiling({ role: owner, level: 1, baseDir: ws }), 3,
    'three levels: the role, its child, its grandchild');
  // …and adds its own level, because the ceiling is an absolute level, not a height.
  assert.equal(deriveLevelCeiling({ role: owner, level: 2, baseDir: ws }), 4);

  // A declaration that is not what the file says is measured as it stands: the live manifest is the
  // authority (S4), so a switch or a mid-session edit moves the number with it.
  assert.equal(
    deriveLevelCeiling({ role: { role: 'project-owner', delegate: { spawn: ['reviewer'] } }, level: 1, baseDir: ws }),
    2,
  );

  // A narrowed declaration whose target disappears is a graph fault, which bounds nothing.
  await writeFile(join(wsDir, 'gone.json'), JSON.stringify({
    name: 'gone', version: '1.0.0', manifest: { tools: ['read', 'subagent'], delegate: { spawn: ['nowhere'] } },
  }));
  assert.equal(deriveLevelCeiling({ role: { role: 'gone', delegate: { spawn: ['nowhere'] } }, level: 1, baseDir: ws }), null);

  // An unarmed process has no declaration to measure, and invents nothing.
  assert.equal(deriveLevelCeiling({ role: null, level: 1, baseDir: ws }), null);
}));

test('role runtime: a session that cannot spawn carries no piher-roles section', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HOME', cleanup.tempDir('catalog-home-worker').path);
  const ws = cleanup.tempDir('catalog-ws-worker').path;
  const { pi, sections } = await mountRoleRuntime({ mountsMaster: false, ws });
  assert.deepEqual(await sections(), {}, 'a worker gets no menu and no invented section');

  // A section under that name from anything else is cleared, never left stale.
  const map: Record<string, string> = { 'piher-roles': 'stale menu' };
  await fire(pi, 'before_agent_start', { systemPromptOptions: { sections: map } });
  assert.equal(map['piher-roles'], undefined, 'a worker never sees a menu it cannot use');
}));

test('role runtime: a piher child carries the report-economy section, role or none', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HOME', cleanup.tempDir('economy-home').path);
  const ws = cleanup.tempDir('economy-ws').path;
  // A plain task: no role manifest at all, still a spawned child.
  const plain = await mountRoleRuntime({ mountsMaster: false, ws, isSubagent: true, manifest: null });
  assert.equal((await plain.sections())[REPORT_ECONOMY_SECTION], REPORT_ECONOMY_TEXT);
  assert.equal((await plain.sections())['piher-role'], undefined, 'no manifest, no role section');

  // A role-carrying child carries both, in their own sections, byte-identical across turns.
  const roled = await mountRoleRuntime({
    mountsMaster: false, ws, isSubagent: true,
    manifest: {
      role: 'worker', version: '1.0.0', tools: ['read'], permissions: { '*': 'allow' },
      unknownTools: 'allow', guidelines: ['stay in scope'],
    },
  });
  const first = await roled.sections();
  assert.equal(first[REPORT_ECONOMY_SECTION], REPORT_ECONOMY_TEXT);
  assert.match(first['piher-role'] ?? '', /Role "worker" operating constraints/);
  assert.equal((await roled.sections())[REPORT_ECONOMY_SECTION], first[REPORT_ECONOMY_SECTION]);
}));

test('role runtime: a root carries no report-economy section and clears a stale one', withCleanup(async (cleanup) => {
  const env = cleanup.env();
  env.set('HOME', cleanup.tempDir('economy-home-root').path);
  const ws = cleanup.tempDir('economy-ws-root').path;
  const { pi, sections } = await mountRoleRuntime({ mountsMaster: true, ws, isSubagent: false });
  assert.equal((await sections())[REPORT_ECONOMY_SECTION], undefined, 'the master reports to nobody');

  const map: Record<string, string> = { [REPORT_ECONOMY_SECTION]: 'stale block' };
  await fire(pi, 'before_agent_start', { systemPromptOptions: { sections: map } });
  assert.equal(map[REPORT_ECONOMY_SECTION], undefined, 'a stale block is cleared, never left standing');
}));
