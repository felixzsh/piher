/** D104 config catalog + `/piher-config` probe: the pure catalog (provenance, rendering, drift guard
 *  against the runtime env readers) and the command-side probe over injected deps. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONFIG_KNOBS, CONFIG_PLANES, checkEnvKnobs, formatValue, knownEnvKeys, redactValue, renderCheck,
  renderIndex, renderPlane, renderReport, resolveEnvKnobs, summarizePlane,
} from '../../src/config-catalog-core.ts';
import { OPTION_SPECS } from '../../src/options.ts';
import {
  CONFIG_GUIDANCE_PROMPT, collectConfigSnapshot, guideReportMarkdown,
  renderGuide, type ConfigGuideDeps, type ConfigGuideSnapshot,
} from '../../src/config-command.ts';
import { withCleanup, type CleanupContext } from '../test-utils.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const knobsOfPlane = (plane: string): string[] => CONFIG_KNOBS.filter((k) => k.plane === plane).map((k) => k.key);
const planeReport = (snapshot: ConfigGuideSnapshot, plane: string) => snapshot.reports.find((r) => r.plane === plane)!;

/** Effective value + source of one knob, exactly as `show` reports it. */
const knobValue = (snapshot: ConfigGuideSnapshot, plane: string, key: string): string => {
  const entry = snapshot.entries.find((e) => e.knob.plane === plane && e.knob.key === key);
  return entry ? `${entry.value} [${entry.source}]` : '(unset)';
};

/* ── drift guards ───────────────────────────────────────────────────────── */

/** Every source file under `dir`, concatenated: what the code actually reads. */
function sourceText(dir: string): string {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(sourceText(path));
    else if (/\.(ts|mjs|js|json)$/.test(entry.name)) out.push(readFileSync(path, 'utf8'));
  }
  return out.join('\n');
}

test('drift guards: the catalog mirrors the planes and every runtime env read is registered', () => {
  // The catalog has exactly the planes the command renders: agents is per-file, env is derived.
  assert.deepEqual(CONFIG_PLANES.map((p) => p.id), ['agents', 'env']);
  assert.deepEqual(knobsOfPlane('agents'), [], 'the agents plane is per-file: its schema is the reference');
  assert.deepEqual(knobsOfPlane('env'), OPTION_SPECS.map((o) => o.name), 'the env plane is the OPTION_SPECS registry');

  // Every `PIHER_*` the WHOLE source tree reads must be known to the catalog: the registry, a spawn
  // contract, or a direct read. A name this set does not know is reported by `checkEnvKnobs` as a
  // removed knob, so the doctor would tell a user to unset a knob that changes behaviour.
  const found = new Set(sourceText(join(repoRoot, 'packages', 'ext', 'src')).match(/\bPIHER_[A-Z0-9_]+\b/g) ?? []);
  assert.ok(found.size >= OPTION_SPECS.length, 'the sweep found the source');
  const known = new Set(knownEnvKeys());
  assert.deepEqual([...found].filter((name) => !known.has(name)).sort(), [],
    'every knob the code reads is in the catalog (OPTION_SPECS, a spawn contract, or DIRECT_READ_KEYS)');
});

/* ── pure catalog ───────────────────────────────────────────────────────── */

test('resolveEnvKnobs and checkEnvKnobs only touch registered option keys', () => {
  const env = { PIHER_READY_TIMEOUT_MS: '5000', PIHER_SUBAGENT_TIMEOUT_MS: '9000', PIHER_GIT_TIMEOUT_MS: 'nope', SECRET_TOKEN: 'x' };
  const resolved = resolveEnvKnobs(env);
  assert.equal(resolved.length, OPTION_SPECS.length);
  const ready = resolved.find((r) => r.knob.key === 'PIHER_READY_TIMEOUT_MS')!;
  assert.equal(ready.value, '5000'); assert.equal(ready.source, 'env');
  assert.equal(resolved.find((r) => r.knob.key === 'PIHER_SUBAGENT_TIMEOUT_MS')!.source, 'env');
  assert.equal(resolved.some((r) => r.knob.key === 'SECRET_TOKEN'), false, 'unknown env keys are never reported');
});

test('checkEnvKnobs flags only unparsable/out-of-range registered values', () => {
  const issues = checkEnvKnobs({ PIHER_READY_TIMEOUT_MS: '30000', PIHER_SUBAGENT_TIMEOUT_MS: 'nope', PIHER_GIT_TIMEOUT_MS: '0' });
  assert.equal(issues.length, 2, issues.join(' | ')); assert.ok(issues.some((i) => i.includes('PIHER_SUBAGENT_TIMEOUT_MS')));
  assert.ok(issues.some((i) => i.includes('PIHER_GIT_TIMEOUT_MS'))); assert.deepEqual(checkEnvKnobs({ PIHER_READY_TIMEOUT_MS: '30000' }), []);
});

test('checkEnvKnobs names a level ceiling nobody can parse, instead of reading it as “no ceiling” (S6)', () => {
  // The grammar is three values and one refusal: unset derives, `0` is no ceiling, `n >= 1` bounds, and
  // everything else is named — the shipped root declares `delegate: {}`, so an unreadable value would
  // otherwise be exactly the unbounded run the belt exists to stop.
  for (const bad of ['3x', 'three', '-1', '2.5']) {
    const issues = checkEnvKnobs({ PIHER_MAX_LEVEL: bad });
    assert.equal(issues.length, 1, `"${bad}" is named: ${issues.join(' | ')}`);
    assert.match(issues[0]!, /PIHER_MAX_LEVEL="[^"]+" is not a valid integer >= 0/);
    assert.match(issues[0]!, /documented default/, 'and it does not pretend a default number exists');
  }
  for (const good of ['0', '3']) {
    assert.deepEqual(checkEnvKnobs({ PIHER_MAX_LEVEL: good }), [], `"${good}" is one of the documented values`);
  }
  // Unset is the documented default, not an error: the number comes from the agent graph then.
  assert.deepEqual(checkEnvKnobs({}), []);
  const knob = CONFIG_KNOBS.find((k) => k.key === 'PIHER_MAX_LEVEL')!;
  assert.equal(knob.kind, 'number', 'registered as a number, not as a string');
  assert.equal(knob.min, 0, '0 is a value (no ceiling), so the bound is 0');
  assert.equal(knob.defaultValue, undefined, 'and no invented default: unset means “derived”');
});

test('checkEnvKnobs names a removed knob instead of leaving it a silent no-op', () => {
  // A knob this build no longer reads is the one setting the runtime cannot report on: the value is
  // simply ignored, so the check names it rather than letting the export be believed.
  const issues = checkEnvKnobs({
    PIHER_SETTLE_WINDOW_MS: '4000', PIHER_POLL_INTERVAL_MS: '5000',
    PIHER_SESSION_TTL_SECONDS: '600', PIHER_GC_TICK_MS: '30000',
  });
  assert.equal(issues.length, 4, issues.join(' | '));
  assert.match(issues.join(' | '), /PIHER_SETTLE_WINDOW_MS="4000" is set but no code reads it/);
  assert.match(issues.join(' | '), /PIHER_POLL_INTERVAL_MS/);
  assert.match(issues.join(' | '), /PIHER_SESSION_TTL_SECONDS/);
  assert.match(issues.join(' | '), /PIHER_GC_TICK_MS/);
  // `PIHER_PIPE_TRACE` traced the pipe request path, which P5 deleted: it is a removed knob now.
  assert.match(checkEnvKnobs({ PIHER_PIPE_TRACE: '1' }).join(' | '), /PIHER_PIPE_TRACE="1" is set but no code reads it/);
  // The spawn contracts are read by the code and are not knobs: they are never "removed".
  assert.deepEqual(checkEnvKnobs({
    PIHER_SUBAGENT: '1', PIHER_DELEGATE: '1', PIHER_DELEGATION: '{}', PIHER_AGENT_MANIFEST: '{}', PIHER_AGENT_BASE: '/r',
  }), []);
});

test('checkEnvKnobs: a knob the code reads is never reported as removed', () => {
  // Read outside the option registry, and the first version of this guard called it removed:
  // `PIHER_TUI` picks the spawn's TUI mode (`subagent-core.ts`). Telling a user to unset that would
  // be wrong.
  assert.deepEqual(checkEnvKnobs({ PIHER_TUI: 'regular' }), []);
  const known = new Set(knownEnvKeys());
  assert.ok(known.has('PIHER_TUI'), 'a catalog-knowledgeable knob');
});

test('secret-shaped keys are redacted and never rendered verbatim', () => {
  // Deliberately narrower than a bare `token` match, so a key that merely carries token-shaped
  // vocabulary is still shown verbatim.
  assert.equal(redactValue('PIHER_READY_TIMEOUT_MS', 8000), '8000'); assert.equal(redactValue('PIHER_SUBAGENT_TIMEOUT_MS', '/tmp/x'), '/tmp/x');
  assert.equal(redactValue('PIHER_API_KEY', 'sk-live-123'), '***'); assert.equal(formatValue(undefined), '(unset)');

  const entries = [{ knob: { plane: 'env' as const, key: 'PIHER_API_KEY', kind: 'string' as const, impact: 'api key' }, value: '***', source: 'env' as const }];
  const report = renderReport(entries, { generatedAt: 'now', cwd: '/w', workspaceTrusted: true });
  assert.match(report, /# piher config report/); assert.match(report, /Precedence: env > default\./); assert.ok(!report.includes('sk-live'), 'the key never reaches the report');
});

test('renderers cover the two planes and stay compact', () => {
  const resolved = resolveEnvKnobs({ PIHER_READY_TIMEOUT_MS: '5000' });
  const index = renderIndex({ env: resolved, agentSummary: '2 agent(s)' });
  assert.match(index[0]!, /2 planes/); assert.ok(index.length <= 6, 'index stays a short summary');
  assert.ok(index.some((l) => l.includes('1 set (env 1)')));

  assert.ok(renderPlane(resolved).some((l) => l.includes('PIHER_READY_TIMEOUT_MS = 5000  [env]'))); assert.deepEqual(renderPlane([]), []);
  assert.equal(summarizePlane([]), 'all defaults'); assert.equal(summarizePlane([{ knob: CONFIG_KNOBS[0]!, value: 'true', source: 'env' }]), '1 set (env 1)');

  const check = renderCheck([{ plane: 'env', ok: false, issues: ['bad value'] }, { plane: 'agents', ok: true, issues: [] }]);
  assert.ok(check.some((l) => l.includes('FAIL env'))); assert.ok(check.some((l) => l.includes('- bad value'))); assert.ok(check.some((l) => l.includes('ok   agents')));
});

/* ── command-side probe ─────────────────────────────────────────────────── */

interface Fixture {
  base: string; deps: ConfigGuideDeps;
  paths: { cwd: string; agentsDir: string };
}

function makeFixture(cleanup: CleanupContext, opts: { brokenAgent?: boolean; reservedAgent?: boolean } = {}): Fixture {
  const base = cleanup.tempDir('cfg-guide').path;
  const cwd = join(base, 'repo');
  const agentsDir = join(cwd, '.piher', 'agents');
  const userAgentsDir = join(base, 'user-agents');
  for (const dir of [userAgentsDir, agentsDir, join(cwd, '.pi')]) mkdirSync(dir, { recursive: true });

  const agent = (name: string, version: string) => JSON.stringify({ name, version, manifest: { tools: ['read', 'web_search'], rules: {}, unknownTools: 'allow' } });
  const files: Array<[string, string]> = [
    [join(agentsDir, 'auditor.json'), agent('auditor', '1.0.0')],
    ...(opts.brokenAgent ? [[join(agentsDir, 'broken.json'), JSON.stringify({ name: 'broken' })]] as Array<[string, string]> : []),
    ...(opts.reservedAgent ? [[join(agentsDir, 'master.json'), agent('master', '9.9.9')]] as Array<[string, string]> : []),
  ];
  for (const [path, content] of files) writeFileSync(path, content);

  return {
    base,
    paths: { cwd, agentsDir },
    deps: { agentsUserDir: userAgentsDir, cwd, env: {} },
  };
}

test('collectConfigSnapshot: reports effective env values, sources and per-plane checks', withCleanup((cleanup) => {
  const fx = makeFixture(cleanup);
  const snapshot = collectConfigSnapshot({ ...fx.deps, env: { PIHER_READY_TIMEOUT_MS: '5000' } });

  assert.equal(knobValue(snapshot, 'env', 'PIHER_READY_TIMEOUT_MS'), '5000 [env]');
  assert.equal(knobValue(snapshot, 'env', 'PIHER_SUBAGENT_TIMEOUT_MS'), '300000 [default]');
  for (const plane of ['agents', 'env'] as const) assert.equal(planeReport(snapshot, plane).ok, true, planeReport(snapshot, plane).issues.join(' | '));
  assert.equal(snapshot.agentSummary, '3 agent(s): workspace 1 / user 0 / builtin 2');

  assert.ok(renderGuide(snapshot, 'index').some((l) => l.includes('/piher-config show')));
  const agentLines = renderGuide(snapshot, 'agents');
  assert.ok(agentLines.some((l) => l.includes(fx.paths.agentsDir) && l.includes('present')), 'the plane names its source file');
  assert.ok(agentLines.some((l) => l.includes('per-file plane')));
  assert.ok(renderGuide(snapshot, 'env').some((l) => l.includes('PIHER_READY_TIMEOUT_MS')));
  assert.ok(renderGuide(snapshot, 'check').some((l) => l.includes('all planes look consistent')));

  const report = guideReportMarkdown(snapshot, { generatedAt: '2026-09-13T00:00:00Z', cwd: fx.paths.cwd, piVersion: 'test' });
  assert.match(report, /# piher config report/); assert.match(report, /## Files observed/);
  assert.match(report, new RegExp(fx.paths.agentsDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
}));

interface ProbeCase {
  name: string; fixture?: { brokenAgent?: boolean; reservedAgent?: boolean };
  setup?: (fx: Fixture) => void; deps?: (fx: Fixture) => ConfigGuideDeps;
  /** [plane, issue substring, plane stays ok?] */
  expect: Array<[string, string, boolean?]>; extra?: (snapshot: ConfigGuideSnapshot, fx: Fixture) => void;
}

const PROBE_CASES: ProbeCase[] = [
  { name: 'invalid and reserved agents are flagged', fixture: { brokenAgent: true, reservedAgent: true }, expect: [['agents', 'broken'], ['agents', 'master']] },
  { name: 'an out-of-range env value is reported on the env plane', deps: (fx) => ({ ...fx.deps, env: { PIHER_READY_TIMEOUT_MS: 'nope' } }), expect: [['env', 'PIHER_READY_TIMEOUT_MS']],
    extra: (s) => assert.ok(renderGuide(s, 'all').length > 3, 'a failing plane must not break rendering') },
];

test('collectConfigSnapshot: every degraded input is reported on its plane', async (t) => {
  for (const c of PROBE_CASES) {
    await t.test(c.name, withCleanup((cleanup) => {
      const fx = makeFixture(cleanup, c.fixture ?? {});
      c.setup?.(fx);
      const snapshot = collectConfigSnapshot(c.deps?.(fx) ?? fx.deps);
      for (const [plane, substring, planeOk] of c.expect) {
        const report = planeReport(snapshot, plane);
        if (planeOk !== true) assert.equal(report.ok, false, `${plane}: ${report.issues.join(' | ')}`);
        assert.ok(report.issues.some((i) => i.includes(substring)), `${plane}: ${substring} (${report.issues.join('; ')})`);
      }
      c.extra?.(snapshot, fx);
    }));
  }
});

test('the guidance prompt stays stable', () => {
  assert.match(CONFIG_GUIDANCE_PROMPT, /^\[PIHER-CONFIG\]/); assert.match(CONFIG_GUIDANCE_PROMPT, /\/piher-config show all/);
  assert.match(CONFIG_GUIDANCE_PROMPT, /Forbidden: dumping `process\.env`/); assert.match(CONFIG_GUIDANCE_PROMPT, /Change ONE plane at a time/);
});
