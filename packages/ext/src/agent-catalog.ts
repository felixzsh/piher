/**
 * The `piher-agents` prompt section: which agents a spawn can name, derived from the agent manifests
 * (never from prose). S20 — one line per visible agent, ordered by layer then name, deduped by name,
 * closing with the default line; `master` and `modelInvocable: false` agents are absent.
 *
 * A static skill file cannot enumerate agents that appear per workspace, and an action would spend a
 * round trip on text that fits in the prompt for free — so the catalog is prompt-only (S21/S22).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESERVED_AGENT_NAMES, agentLayers } from './agent-loader.ts';

/** Prompt-budget cap: past this the section says how many agents it left out. */
export const CATALOG_MAX_AGENTS = 12;
/** The agent piher composes when a spawn omits `agent`. */
export const DEFAULT_AGENT_NAME = 'worker-default';

export interface CatalogEntry {
  name: string;
  /** Manifest `description`; absent when the file does not carry one. */
  description?: string;
  /** `false` keeps an agent launchable by name but out of the catalog. */
  modelInvocable?: boolean;
  /** Layer index (0 = workspace, 1 = user); ordering and dedupe only — the lower layer wins. */
  layer: number;
}

/**
 * Reads the two spawnable layers (workspace → user). An unreadable or unparseable manifest is
 * skipped: it cannot be spawned either, and the spawn error names it.
 */
export function catalogEntries(opts?: { baseDir?: string; userDir?: string }): CatalogEntry[] {
  const entries: CatalogEntry[] = [];
  agentLayers(opts).slice(0, 2).forEach((layer, layerIndex) => {
    let files: string[];
    try {
      files = readdirSync(layer.dir);
    } catch {
      return; // Layer absent (the workspace one commonly is).
    }
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const name = file.slice(0, -'.json'.length);
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(join(layer.dir, file), 'utf8'));
      } catch {
        continue;
      }
      if (typeof parsed !== 'object' || parsed === null) continue;
      const rec = parsed as { description?: unknown; modelInvocable?: unknown };
      entries.push({
        name,
        ...(typeof rec.description === 'string' ? { description: rec.description } : {}),
        ...(typeof rec.modelInvocable === 'boolean' ? { modelInvocable: rec.modelInvocable } : {}),
        layer: layerIndex,
      });
    }
  });
  return entries;
}

/** Renders the section body. Deterministic: same entries in, byte-identical text out. */
export function renderAgentCatalog(
  entries: readonly CatalogEntry[],
  opts?: { maxAgents?: number; searchDirs?: readonly string[] },
): string {
  const max = opts?.maxAgents ?? CATALOG_MAX_AGENTS;
  const ordered = [...entries].sort((a, b) => a.layer - b.layer || a.name.localeCompare(b.name));
  const seen = new Set<string>();
  const visible: CatalogEntry[] = [];
  for (const entry of ordered) {
    if (seen.has(entry.name)) continue; // Higher layer wins.
    seen.add(entry.name);
    if (RESERVED_AGENT_NAMES.includes(entry.name)) continue; // master is the caller; worker-default is the default line.
    if (entry.modelInvocable === false) continue;
    visible.push(entry);
  }

  const lines = ['Agents a `subagent` spawn can name (`agent` parameter):'];
  for (const entry of visible.slice(0, max)) {
    const description = entry.description?.replace(/\s+/g, ' ').trim();
    lines.push(`- ${entry.name} — ${description || '(no description)'}`);
  }
  const hidden = visible.length - max;
  if (hidden > 0) {
    const where = opts?.searchDirs?.length
      ? ` (${opts.searchDirs.join(', ')})`
      : ' (`.piher/agents/`, `~/.pi/agent/piher/agents/`)';
    lines.push(`- … ${hidden} more not listed here${where}; an unknown-agent error names them all`);
  }
  lines.push(`- (default) — \`${DEFAULT_AGENT_NAME}\`, used when \`agent\` is omitted`);
  return lines.join('\n');
}

/** Every spawn-target directory a truncation notice can point at. */
export function catalogSearchDirs(opts?: { baseDir?: string; userDir?: string }): string[] {
  return agentLayers(opts).slice(0, 2).map((layer) => layer.dir);
}
