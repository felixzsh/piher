/**
 * Adapter for the checkout piher may create (S71): `git worktree` plumbing, injectable so the spawn
 * paths stay testable without a real repository.
 *
 * Opening a checkout in the app needs no adapter: `Open worktree` lists `git worktree list`, so a
 * checkout made here shows up there by itself. Everything else piher needs from the window — the
 * space a spawn belongs in, and closing a space a checkout opened — is `HerdrApp`, the one place
 * that talks to `herdr-app`.
 */
import { execFile as nodeExecFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { runtimePolicy } from './runtime-policy.ts';
import { canonicalPath } from './storage-layout.ts';
import type { AppSpace, AppSpaces, AppWorkspaces } from './space-placement.ts';
import type { CheckoutIo, CheckoutSpace } from './worktree.ts';

const execFile = promisify(nodeExecFile);
const MAX_BUFFER = 8 * 1024 * 1024;

type Exec = (
  file: string,
  args: readonly string[],
  options: { timeout: number; encoding: 'utf8'; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

export class NodeCheckoutIo implements CheckoutIo {
  private readonly timeoutMs: number;
  private readonly git: string;
  private readonly exec: Exec;

  constructor(git = 'git', timeoutMs: number = runtimePolicy.gitTimeoutMs, exec: Exec = execFile as unknown as Exec) {
    this.git = git;
    this.timeoutMs = timeoutMs;
    this.exec = exec;
  }

  private async run(cwd: string, args: readonly string[]): Promise<string> {
    const { stdout } = await this.exec(this.git, ['-C', cwd, ...args], {
      timeout: this.timeoutMs,
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER,
    });
    return stdout;
  }

  async worktrees(cwd: string): Promise<Map<string, string | null>> {
    return parsePorcelain(await this.run(cwd, ['worktree', 'list', '--porcelain']));
  }

  /** Non-zero means git refused the name; its wording is not needed, only the verdict. */
  async validBranch(cwd: string, branch: string): Promise<boolean> {
    try {
      await this.run(cwd, ['check-ref-format', '--branch', branch]);
      return true;
    } catch {
      return false;
    }
  }

  async branchExists(cwd: string, branch: string): Promise<boolean> {
    try {
      await this.run(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
      return true;
    } catch {
      return false;
    }
  }

  async add(cwd: string, opts: { path: string; branch: string; base: string | null }): Promise<void> {
    const args = opts.base
      ? ['worktree', 'add', '-b', opts.branch, opts.path, opts.base]
      : ['worktree', 'add', opts.path, opts.branch];
    await this.run(cwd, args);
  }

  async head(cwd: string): Promise<string | null> {
    try {
      const out = (await this.run(cwd, ['rev-parse', 'HEAD'])).trim();
      return out || null;
    } catch {
      return null;
    }
  }

  async dirtyFiles(path: string): Promise<string[] | null> {
    try {
      const out = await this.run(path, ['status', '--short']);
      return out.split('\n').map((line) => line.trim()).filter(Boolean);
    } catch {
      return null;
    }
  }

  /** `git worktree remove` from the main checkout — never `--force`, never by branch prefix (S71).
   *  A dirty checkout is refused before this runs, by `dirtyFiles`. Running git with the checkout as
   *  its own cwd fails on Windows, where a process locks its current directory against deletion. */
  async remove(path: string): Promise<void> {
    const trees = await this.worktrees(path);
    const main = [...trees.keys()][0] ?? dirname(path);
    await this.run(main, ['worktree', 'remove', canonicalPath(path)]);
  }

  async exists(path: string): Promise<boolean> {
    return existsSync(path);
  }
}

/** `git worktree list --porcelain` → path → branch (`refs/heads/` stripped), null when detached. */
export function parsePorcelain(out: string): Map<string, string | null> {
  const trees = new Map<string, string | null>();
  let curPath: string | null = null;
  for (const line of out.replace(/\r/g, '').split('\n')) {
    const at = /^worktree (.+)$/.exec(line.trim());
    if (at) {
      curPath = at[1]!;
      trees.set(curPath, null);
      continue;
    }
    const branch = /^branch (.+)$/.exec(line.trim());
    if (branch && curPath) trees.set(curPath, branch[1]!.replace(/^refs\/heads\//, ''));
  }
  return trees;
}

export function createCheckoutIo(): CheckoutIo {
  return new NodeCheckoutIo();
}

/** The app is a UI: a window that does not answer must hold neither a spawn nor a close for long. */
const APP_TIMEOUT_MS = 5000;

/**
 * Reading and closing a space, which only the app can do. Opening one costs nothing (the label makes
 * the app create it), so this is the single place piher talks to `herdr-app`.
 */
export class HerdrApp implements CheckoutSpace, AppSpaces, AppWorkspaces {
  private readonly bin: string;
  private readonly timeoutMs: number;
  private readonly exec: Exec;
  private readonly home: string;

  constructor(
    bin = 'herdr-app',
    timeoutMs = APP_TIMEOUT_MS,
    exec: Exec = execFile as unknown as Exec,
    home = appHome(),
  ) {
    this.bin = bin;
    this.timeoutMs = timeoutMs;
    this.exec = exec;
    this.home = home;
  }

  /** The window's spaces, their tabs and the terminals inside them — the answer a placement joins the
   *  core's terminal cwds to. A window that is closed, missing or unreadable is no answer at all
   *  (S5/S6): the spawn goes on with no pane, and it never sees an error. */
  async list(): Promise<readonly AppSpace[] | null> {
    try {
      const { stdout } = await this.exec(this.bin, ['ls'], {
        timeout: this.timeoutMs,
        encoding: 'utf8',
        maxBuffer: MAX_BUFFER,
      });
      return parseAppSpaces(stdout);
    } catch {
      return null;
    }
  }

  /** The spaces of the workspace that keeps `spaceId`, read from the app's own shared state (the
   *  `desks` groups its spaces mod writes beside the window). Best effort like every other app
   *  answer: a missing or unexpected file is null, and the tie falls back to the lowest id (S2). */
  async spacesOf(spaceId: string): Promise<readonly string[] | null> {
    try {
      return workspaceSpacesOf(await readFile(join(this.home, 'shared.json'), 'utf8'), spaceId);
    } catch {
      return null;
    }
  }

  async close(spaceId: string): Promise<string | null> {
    try {
      const { stdout } = await this.exec(this.bin, ['do', 'space.close', '--id', spaceId, '--confirmed', 'true'], {
        timeout: this.timeoutMs,
        encoding: 'utf8',
        maxBuffer: MAX_BUFFER,
      });
      const error = errorOf(stdout);
      // Nothing left to close is a success: an idempotent close must not alarm every retry.
      return error === null || /^no space\b/i.test(error) ? null : error;
    } catch (err) {
      // A non-zero exit still carries the app's answer: `no space …` arrives exactly that way.
      const answered = errorOf((err as { stdout?: unknown } | null)?.stdout);
      if (answered !== null) return /^no space\b/i.test(answered) ? null : answered;
      const message = err instanceof Error ? err.message : String(err);
      return /ENOENT/.test(message) ? 'herdr-app is not installed — the space stays open' : `herdr-app did not answer: ${message}`;
    }
  }
}

/** The `error` field of the app's one-line JSON answer, or null when it reported success. */
function errorOf(stdout: unknown): string | null {
  if (typeof stdout !== 'string' || stdout.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(stdout.trim());
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const error = (parsed as Record<string, unknown>)['error'];
    return typeof error === 'string' && error.trim() !== '' ? error.trim() : null;
  } catch {
    return null;
  }
}

/**
 * `herdr-app ls` → its spaces, cut to what a placement reads: a space, its tabs, and the core address
 * of every terminal inside them. Anything that is not that shape is no answer (null): the app's word
 * is read best effort, and a shape piher does not recognise must not become a wrong space.
 */
export function parseAppSpaces(stdout: unknown): AppSpace[] | null {
  const root = parseJson(stdout);
  if (root === null || typeof root !== 'object' || Array.isArray(root)) return null;
  const listing = (root as Record<string, unknown>)['spaces'];
  if (!Array.isArray(listing)) return null;
  const spaces: AppSpace[] = [];
  for (const raw of listing) {
    if (raw === null || typeof raw !== 'object') return null;
    const space = raw as Record<string, unknown>;
    const id = space['id'];
    if (typeof id !== 'string' || !id) return null;
    const rawTabs = space['tabs'];
    if (!Array.isArray(rawTabs)) return null;
    const tabs: Array<{ id: string; terminals: string[] }> = [];
    for (const rawTab of rawTabs) {
      if (rawTab === null || typeof rawTab !== 'object') return null;
      const tab = rawTab as Record<string, unknown>;
      const tabId = tab['id'];
      if (typeof tabId !== 'string' || !tabId) return null;
      const rawTerminals = tab['terminals'];
      if (!Array.isArray(rawTerminals)) return null;
      const terminals: string[] = [];
      for (const entry of rawTerminals) {
        const terminal = entry !== null && typeof entry === 'object'
          ? (entry as Record<string, unknown>)['terminal']
          : null;
        if (typeof terminal === 'string' && terminal) terminals.push(terminal);
      }
      tabs.push({ id: tabId, terminals });
    }
    spaces.push({ id, tabs });
  }
  return spaces;
}

function parseJson(stdout: unknown): unknown {
  if (typeof stdout !== 'string' || stdout.trim() === '') return null;
  try {
    return JSON.parse(stdout.trim());
  } catch {
    return null;
  }
}

/** The app's home, by the rule the app itself uses (`app_dir()` in `mods.rs`): `HERDR_APP_HOME` wins,
 *  so an experiment or a test never has to read the person's real window. */
export function appHome(env: Record<string, string | undefined> = process.env): string {
  const explicit = env['HERDR_APP_HOME'];
  if (explicit) return explicit;
  return join(env['XDG_CONFIG_HOME'] || join(homedir(), '.config'), 'herdr-app');
}

/**
 * The app's `shared.json` → the spaces of the workspace that keeps `spaceId`. The `desks` groups are
 * the app's spaces mod's own state, so their shape is read and never trusted: no `desks`, no list, a
 * keep that is not all strings, or a space that no workspace keeps all answer null, and the caller
 * keeps the tie it had before.
 */
export function workspaceSpacesOf(text: unknown, spaceId: string): string[] | null {
  const root = typeof text === 'string' ? parseJson(text) : text;
  if (root === null || typeof root !== 'object' || Array.isArray(root)) return null;
  const desks = (root as Record<string, unknown>)['desks'];
  if (desks === null || typeof desks !== 'object' || Array.isArray(desks)) return null;
  const list = (desks as Record<string, unknown>)['list'];
  if (!Array.isArray(list)) return null;
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object') return null;
    const keep = (entry as Record<string, unknown>)['keep'];
    if (!Array.isArray(keep) || !keep.every((id) => typeof id === 'string')) return null;
    if ((keep as string[]).includes(spaceId)) return keep as string[];
  }
  return null;
}
