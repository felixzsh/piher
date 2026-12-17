/**
 * Agent manifest loading, three layers in order: workspace `<cwd>/.piher/agents/` (travels with the clone)
 * → user `~/.pi/agent/piher/agents/` → bundled `src/agents/`.
 *
 * Reserved built-in names (master / worker-default) may not be overridden by a user layer: tests and the D82
 * stance are anchored to the bundled manifests.
 *
 * Agent names are restricted to [a-z0-9-] (no path traversal; invalid names never touch disk) and the manifest
 * `name` field must match the filename. Errors: unreadable = AGENT_NOT_FOUND (only after every layer missed);
 * parsed-but-invalid JSON/validation/name = INVALID_AGENT_CONFIG at the hit layer — falling through would
 * silently hide a user editing a manifest incorrectly.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { validateAgentManifest, type AgentManifest } from './agent-manifest.ts';
import { userAgentsDir, workspaceAgentsDir as layoutWorkspaceAgentsDir } from './storage-layout.ts';

export { userAgentsDir };

export const AGENTS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'agents');

/** Workspace-level directory (the default base is the process cwd, i.e. the master's working directory). */
export function workspaceAgentsDir(baseDir?: string): string {
  return layoutWorkspaceAgentsDir(baseDir ?? process.cwd());
}

export const RESERVED_AGENT_NAMES: readonly string[] = ['master', 'worker-default'];

/**
 * The base this process resolves agent names against (S8): what a spawn
 * composes at, and what that spawn hands its child as `PIHER_AGENT_BASE`. One expression, one answer —
 * a child inherits the base it was started with instead of inventing the one it happens to sit in.
 */
export function agentBaseFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return env.PIHER_AGENT_BASE || process.cwd();
}

const AGENT_NAME_RE = /^[a-z0-9-]+$/;

export class AgentLoaderError extends Error {
  readonly code: 'AGENT_NOT_FOUND' | 'INVALID_AGENT_CONFIG' | 'AGENT_RESERVED';
  readonly issues: readonly string[];
  constructor(
    code: 'AGENT_NOT_FOUND' | 'INVALID_AGENT_CONFIG' | 'AGENT_RESERVED',
    message: string,
    issues: readonly string[] = [],
  ) {
    super(message);
    this.name = 'AgentLoaderError';
    this.code = code;
    this.issues = issues;
  }
}

export type AgentReader = (fileName: string) => string;

/** Single-layer reader (injectable; production uses existsSync + readFileSync for that directory). */
export type LayerReader = (dir: string, fileName: string) => string | null;

const defaultLayerRead: LayerReader = (dir, fileName) => {
  const p = resolve(dir, fileName);
  if (!existsSync(p)) return null;
  return readFileSync(p, 'utf8');
};

export interface LoadAgentOptions {
  /** Inject one reader (legacy shape: only the bundled layer is hit, for test compatibility). */
  read?: AgentReader;
  layerRead?: LayerReader;
  /** Base directory for the workspace layer (defaults to process.cwd()). */
  baseDir?: string;
  /** The user layer, so a caller can keep the real `~/.pi` out of the search (tests, tooling). */
  userDir?: string;
  /** Direct built-in lookup (master self-application, WS-D7): reserved names skip user layers and
   *  collision checks and always load the bundled manifest — otherwise a workspace master.json could make
   *  self-application fail open and silently lose master's manifest. */
  builtinDirect?: boolean;
}

export function agentLayers(opts?: { baseDir?: string; userDir?: string }): Array<{ label: string; dir: string }> {
  const base = opts?.baseDir && isAbsolute(opts.baseDir) ? opts.baseDir
    : resolve(opts?.baseDir ?? process.cwd());
  return [
    { label: 'workspace (.piher/agents/)', dir: workspaceAgentsDir(base) },
    // userDir lets tests keep the real ~/.pi out of the search.
    { label: `user (${'~/.pi/agent/piher/agents/'})`, dir: opts?.userDir ?? userAgentsDir() },
    { label: 'builtin (src/agents/)', dir: AGENTS_DIR },
  ];
}

  /** User-layer agent names (workspace → user), deduped and sorted; built-ins are not listed — they are
   *  exactly RESERVED_AGENT_NAMES, which no user layer may override. */
export function listAgentNames(baseDir?: string, userDir?: string): string[] {
  const names = new Set<string>();
  for (const layer of agentLayers({ baseDir, userDir }).slice(0, 2)) {
    let entries: string[];
    try {
      entries = readdirSync(layer.dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.endsWith('.json')) names.add(entry.slice(0, -'.json'.length));
    }
  }
  return [...names].sort();
}

/**
 * The file `loadAgentConfig` would read for `name` — the same one-layer search, without parsing it
 * twice. Text that has to name the entry a user must fix (a graph fault, an unauthorized spawn) reads
 * the path here instead of listing directories and hoping.
 */
export function agentFile(name: string, opts?: LoadAgentOptions): string | null {
  if (typeof name !== 'string' || !AGENT_NAME_RE.test(name)) return null;
  const fileName = `${name}.json`;
  let layers = agentLayers({ baseDir: opts?.baseDir, userDir: opts?.userDir });
  if (opts?.builtinDirect && RESERVED_AGENT_NAMES.includes(name)) layers = layers.slice(2);
  const layerRead = opts?.layerRead ?? defaultLayerRead;
  for (const layer of layers) {
    if (layerRead(layer.dir, fileName) != null) return resolve(layer.dir, fileName);
  }
  return null;
}

export function loadAgentConfig(name: string, opts?: LoadAgentOptions): AgentManifest {
  if (typeof name !== 'string' || !AGENT_NAME_RE.test(name)) {
    throw new AgentLoaderError('AGENT_NOT_FOUND', `agent not found or invalid name ([a-z0-9-]+): ${JSON.stringify(name)}`);
  }
  const fileName = `${name}.json`;

  if (opts?.read && !opts.layerRead) {
    let text: string;
    try {
      text = opts.read(fileName);
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      throw new AgentLoaderError('AGENT_NOT_FOUND', `agent "${name}" not found (failed to read ${fileName}: ${typeof code === 'string' ? code : 'error'})`);
    }
    return parseAndValidate(name, fileName, text, 'builtin (src/agents/)');
  }

  const layerRead = opts?.layerRead ?? defaultLayerRead;
  let layers = agentLayers({ baseDir: opts?.baseDir, userDir: opts?.userDir });

  if (opts?.builtinDirect && RESERVED_AGENT_NAMES.includes(name)) {
    layers = [layers[2]];
  } else if (RESERVED_AGENT_NAMES.includes(name)) {
    for (const layer of layers.slice(0, 2)) {
      if (layerRead(layer.dir, fileName) != null) {
        throw new AgentLoaderError(
          'AGENT_RESERVED',
          `agent "${name}" is a reserved built-in name and cannot be defined in the ${layer.label} layer (built-in manifests take precedence; delete that file or rename it)`,
        );
      }
    }
  }

  for (const layer of layers) {
    const text = layerRead(layer.dir, fileName);
    if (text == null) continue; // No manifest in this layer; try the next layer.
    return parseAndValidate(name, fileName, text, layer.label); // At the hit layer, report errors immediately.
  }
  throw new AgentLoaderError(
    'AGENT_NOT_FOUND',
    `agent "${name}" not found (searched layers: ${layers.map((l) => l.label).join(' → ')}; available agents: ${availableAgentNames(layerRead, layers, opts?.baseDir)})`,
  );
}

/** Agent names a caller can actually ask for: user layers only (built-ins are reserved), minus
 *  `modelInvocable: false` ones, which are launchable by name but not advertised. */
function availableAgentNames(
  layerRead: LayerReader,
  layers: Array<{ label: string; dir: string }>,
  baseDir?: string,
): string {
  let names: string[] = [];
  try {
    names = listAgentNames(baseDir);
  } catch {
    return '(none)';
  }
  const visible = names.filter((n) => {
    const fileName = `${n}.json`;
    for (const layer of layers.slice(0, 2)) {
      const text = layerRead(layer.dir, fileName);
      if (text == null) continue;
      try {
        return JSON.parse(text)?.modelInvocable !== false;
      } catch {
        return true;
      }
    }
    return true;
  });
  return visible.length > 0 ? visible.join(', ') : '(none)';
}

function parseAndValidate(name: string, fileName: string, text: string, layerLabel: string): AgentManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new AgentLoaderError('INVALID_AGENT_CONFIG', `agent "${name}" (${layerLabel}) is not valid JSON: ${(err as Error).message}`);
  }
  const result = validateAgentManifest(parsed);
  // `ok === false` (instead of `!ok`) is required to narrow without strictNullChecks.
  if (result.ok === false) {
    throw new AgentLoaderError(
      'INVALID_AGENT_CONFIG',
      `agent "${name}" (${layerLabel}) failed validation:\n${result.issues.map((i) => `  - ${i}`).join('\n')}`,
      result.issues,
    );
  }
  if (result.value.name !== name) {
    throw new AgentLoaderError(
      'INVALID_AGENT_CONFIG',
      `manifest name mismatch: name="${result.value.name}" in ${fileName} of ${layerLabel}`,
      [`name field "${result.value.name}" does not match the requested "${name}"`],
    );
  }
  return result.value;
}
