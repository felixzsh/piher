/**
 * Agent manifest file format + validator; the contract document is `schemas/agent-manifest.schema.json`.
 * Validation is hand-written with zero dependencies so workers carry no ajv overhead. Strict: unknown
 * top-level keys are reported (a typo like "rulez" must not silently fail) and every issue is
 * collected in one pass so a manifest can be repaired in one go.
 */
import { isPlainObject } from './guards.ts';

export type PermissionAction = 'allow' | 'deny';
/** D82: stance for unknown tools—visibility is a trust relationship (user→master via install; master→delegated via mirror). */
export type UnknownToolStance = 'allow' | 'deny';
/** pi's thinking levels, ascending. `--thinking` on the child's argv; never carried in its runtime env. */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
/** S9/S54: a worker's lifetime is the agent's — `one-shot` settles, reports and exits, `persistent` stays for `send`. */
export const LIFECYCLES = ['persistent', 'one-shot'] as const;
export type Lifecycle = (typeof LIFECYCLES)[number];

/**
 * The delegation declaration — the `delegate` key. Its presence is what makes an agent a *delegating
 * agent* (`spec/delegation-depth` S1): the name is the operator's, the fact is this key. `spawn`
 * NARROWS the agents it may spawn; omitting it (`"delegate": {}`) accepts every agent the catalog
 * resolves, delegating or not (S3). Nothing delegates unless a file says so, which is what keeps the
 * default flat without forbidding depth.
 */
export interface DelegateDeclaration {
  readonly spawn?: readonly string[];
}

/**
 * The declaration as a runtime shape may carry it (an env-carried manifest, a session record): a
 * spawn list of agent names, `{}` for an open declaration, and nothing at all for anything else. The
 * sanitizer is the only place an unknown shape becomes a declaration, so a hand-written env or an old
 * record can never authorize an edge the file format would have refused.
 */
export function sanitizeDelegateDeclaration(value: unknown): DelegateDeclaration | undefined {
  if (!isPlainObject(value)) return undefined;
  // A key nobody knows is a typo, not an empty declaration: it must never widen an edge.
  if (Object.keys(value).some((k) => k !== 'spawn')) return undefined;
  const raw: unknown = value.spawn;
  if (raw === undefined) return {};
  if (!Array.isArray(raw)) return undefined;
  const spawn = [...new Set(raw.filter((n): n is string => typeof n === 'string' && AGENT_NAME_RE.test(n)))];
  // A list nothing valid survives is NOT an open declaration: garbage must never widen an edge.
  return spawn.length > 0 ? { spawn } : undefined;
}

export interface AgentManifest {
  name: string;
  version: string;
  /** WS-D10: `provider/model` routing by agent; omitted means follow the process default (spawn injects `--provider/--model`). */
  model?: string;
  /** Thinking level for the child launch (spawn injects `--thinking`); omitted means the process default. */
  thinking?: ThinkingLevel;
  description?: string;
  /** P0 per-agent guidelines (RFC §4.6): constraints a tool set cannot express; injected as a prompt section. */
  guidelines?: string[];
  /** Prose too long for a bullet: injected after `guidelines` in the same `piher-agent` prompt section. */
  instructions?: string;
  /** Lifetime of a worker of this agent (S9); omitted means `persistent`. Never a per-spawn choice. */
  lifecycle?: Lifecycle;
  /** `false` keeps the agent launchable by name but out of the master's agent catalog (internal/experimental). */
  modelInvocable?: boolean;
  manifest: {
    tools: string[];
    /** Three-state permissions; `*` supplies the default; omitted means `{"*":"allow"}`. */
    rules?: Record<string, PermissionAction>;
    /** S1/S3: present means this agent delegates; absent means it is a worker. Outside `rules` on
     *  purpose — `rules` grants tools, `delegate` grants the right to spawn (S4). */
    delegate?: DelegateDeclaration;
    /**
     * D82 stance for tools outside the manifest (default deny; master/worker = allow — install grants
     * the user's extension access). Separate axis from `rules['*']`: visibility vs enforcement.
     * Excluded families (worker's subagent/terminal) need an explicit deny to stay blocked under allow.
     */
    unknownTools?: UnknownToolStance;
  };
}

export type ValidateResult =
  | { ok: true; value: AgentManifest }
  | { ok: false; code: 'INVALID_AGENT_CONFIG'; issues: string[] };

const AGENT_NAME_RE = /^[a-z0-9-]+$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const TOOL_KEY_RE = /^[a-z0-9_*-]+$/;
const ACTIONS: readonly PermissionAction[] = ['allow', 'deny'];


export function validateAgentManifest(input: unknown): ValidateResult {
  const issues: string[] = [];
  if (!isPlainObject(input)) {
    return { ok: false, code: 'INVALID_AGENT_CONFIG', issues: ['agent manifest must be a JSON object'] };
  }

  const KNOWN_TOP = new Set(['name', 'version', 'model', 'thinking', 'description', 'guidelines', 'instructions', 'modelInvocable', 'lifecycle', 'manifest']);
  for (const k of Object.keys(input)) {
    if (!KNOWN_TOP.has(k)) issues.push(`unknown top-level key "${k}" (not in the contract; check spelling)`);
  }

  if (typeof input.name !== 'string' || !AGENT_NAME_RE.test(input.name)) {
    issues.push(`name must be a [a-z0-9-]+ string, got ${JSON.stringify(input.name)}`);
  }

  if (typeof input.version !== 'string' || !SEMVER_RE.test(input.version)) {
    issues.push(`version must be three dot-separated numbers x.y.z (e.g. 1.0.0), got ${JSON.stringify(input.version)}`);
  }

  if (input.model !== undefined) {
    if (typeof input.model !== 'string' || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(input.model)) {
      issues.push(`model must be in provider/model form (e.g. opencode-go/muse-spark-1.2-contributor), got ${JSON.stringify(input.model)}`);
    }
  }

  if (input.description !== undefined && typeof input.description !== 'string') {
    issues.push('description must be a string');
  }

  if (input.thinking !== undefined) {
    if (typeof input.thinking !== 'string' || !THINKING_LEVELS.includes(input.thinking as ThinkingLevel)) {
      issues.push(`thinking must be one of ${THINKING_LEVELS.join('/')}, got ${JSON.stringify(input.thinking)}`);
    }
  }

  if (input.lifecycle !== undefined) {
    if (typeof input.lifecycle !== 'string' || !LIFECYCLES.includes(input.lifecycle as Lifecycle)) {
      issues.push(`lifecycle must be one of ${LIFECYCLES.join('/')}, got ${JSON.stringify(input.lifecycle)}`);
    }
  }

  if (input.instructions !== undefined) {
    if (typeof input.instructions !== 'string' || input.instructions.trim() === '') {
      issues.push('instructions must be a non-empty string (omit it instead of passing an empty one)');
    }
  }

  if (input.modelInvocable !== undefined && typeof input.modelInvocable !== 'boolean') {
    issues.push(`modelInvocable must be a boolean, got ${JSON.stringify(input.modelInvocable)}`);
  }

  if (input.guidelines !== undefined) {
    if (!Array.isArray(input.guidelines)) {
      issues.push('guidelines must be an array of strings');
    } else if (input.guidelines.length === 0) {
      issues.push('omit guidelines entirely instead of passing an empty array');
    } else if (!input.guidelines.every((g) => typeof g === 'string' && g.trim() !== '')) {
      issues.push('every guidelines entry must be a non-empty string');
    } else if (input.guidelines.length > 20) {
      issues.push('at most 20 guidelines (prompt budget protection)');
    }
  }

  const m = input.manifest;
  if (!isPlainObject(m)) {
    issues.push('manifest must be an object');
  } else {
    const KNOWN_MANIFEST = new Set(['tools', 'rules', 'delegate', 'unknownTools']);
    for (const k of Object.keys(m)) {
      if (!KNOWN_MANIFEST.has(k)) issues.push(`unknown key "${k}" in manifest`);
    }

    if (m.unknownTools !== undefined && m.unknownTools !== 'allow' && m.unknownTools !== 'deny') {
      issues.push(`manifest.unknownTools must be allow/deny, got ${JSON.stringify(m.unknownTools)}`);
    }

    // Shape only: whether the names resolve, and whether the graph they form has a cycle, is the
    // graph walk's answer (a different failure, at load, naming the file and the entry).
    if (m.delegate !== undefined) {
      if (!isPlainObject(m.delegate)) {
        issues.push(`manifest.delegate must be an object ("delegate": {} declares the right to spawn), got ${JSON.stringify(m.delegate)}`);
      } else {
        for (const k of Object.keys(m.delegate)) {
          if (k !== 'spawn') issues.push(`unknown key "${k}" in manifest.delegate`);
        }
        const spawn = m.delegate.spawn;
        if (spawn !== undefined) {
          if (!Array.isArray(spawn)) {
            issues.push('manifest.delegate.spawn must be an array of agent names');
          } else if (spawn.length === 0) {
            issues.push('omit manifest.delegate.spawn instead of passing an empty array ("delegate": {} means the same)');
          } else {
            const named = new Set<string>();
            for (const entry of spawn) {
              if (typeof entry !== 'string' || !AGENT_NAME_RE.test(entry)) {
                issues.push(`manifest.delegate.spawn entry must be an agent name ([a-z0-9-]+), got ${JSON.stringify(entry)}`);
              } else if (named.has(entry)) {
                issues.push(`duplicate entry in manifest.delegate.spawn "${entry}"`);
              } else {
                named.add(entry);
              }
            }
          }
        }
      }
    }

    const tools = m.tools;
    const toolList = Array.isArray(tools) && tools.every((t) => typeof t === 'string') ? (tools as string[]) : null;
    if (!toolList || toolList.length === 0 || !toolList.every((t) => TOOL_KEY_RE.test(t))) {
      issues.push('manifest.tools must be a non-empty array of strings (tool names [a-z0-9_-])');
    } else {
      const seen = new Set<string>();
      for (const t of toolList) {
        if (seen.has(t)) issues.push(`duplicate entry in manifest.tools "${t}"`);
        seen.add(t);
      }
    }

    // S7: a declaration and the manifest it lives in must agree, and each disagreement names BOTH
    // keys — one switch per fact, never a silent precedence. An agent that mounts the tree but cannot
    // use it, or a one-shot that exits while its subtree still runs, is a mistake in the file.
    if (m.delegate !== undefined) {
      if (input.lifecycle === 'one-shot') {
        issues.push(
          'manifest.delegate and lifecycle contradict each other: a `one-shot` agent exits when it '
          + 'settles, which would leave the subtree it spawned running behind nobody — use ' +
          '`persistent`, or drop `delegate`',
        );
      }
      if (toolList !== null && toolList.length > 0 && !toolList.includes('subagent')) {
        issues.push(
          'manifest.delegate and manifest.tools contradict each other: the agent mounts the master '
          + `tree but "subagent" is not in its tools (${toolList.join(', ')}), so it could not use it — ` +
          'add "subagent" or drop `delegate`',
        );
      }
      const rules = isPlainObject(m.rules) ? m.rules : null;
      const denier = rules === null ? null
        : rules.subagent === 'deny' ? 'rules.subagent'
          : rules.subagent === undefined && rules['*'] === 'deny' ? 'rules["*"]'
            : null;
      if (denier !== null) {
        issues.push(
          `manifest.delegate and manifest.${denier} contradict each other: the rule denies "subagent", `
          + 'so the agent would mount a master tree it may never use — allow it or drop `delegate`',
        );
      }
    }

    if (m.rules !== undefined) {
      if (!isPlainObject(m.rules)) {
        issues.push('manifest.rules must be an object');
      } else {
        for (const [k, v] of Object.entries(m.rules)) {
          if (!TOOL_KEY_RE.test(k)) issues.push(`rules key "${k}" is not a valid tool name ([a-z0-9_-] or *)`);
          if (v === 'ask') {
            issues.push(`rules["${k}"]: "ask" is not a permission — piher ships no human-gate tool, so use "allow" or "deny"`);
          } else if (!ACTIONS.includes(v as PermissionAction)) {
            issues.push(`rules["${k}"] must be one of ${ACTIONS.join('/')}, got ${JSON.stringify(v)}`);
          }
        }
      }
    }
  }

  if (issues.length > 0) return { ok: false, code: 'INVALID_AGENT_CONFIG', issues };
  return { ok: true, value: input as unknown as AgentManifest };
}
