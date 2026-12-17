/**
 * Storage path layout (session dirs, agent dirs) — the single owner of the
 * session-dir encoding, so session-tail / agent-loader cannot drift apart.
 *
 * Reads try pi core's own directory name first, then piher's collision-resistant encoding
 * (`a/b` ≠ `a-b`), because both spellings can exist on disk.
 */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/** One shape for every per-session id carved out of a transcript path (worker marker, session dir). */
const SAFE_SESSION_ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;

export function isValidSessionId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.length > 0 && SAFE_SESSION_ID_RE.test(id);
}

/**
 * A path's real spelling: Windows temp paths can arrive as 8.3 short names (`RUNNER~1`) from the OS
 * and as long names from git, so both sides compare and key by the same canonical spelling.
 */
export function canonicalPath(path: string): string {
  const resolved = resolve(path);
  try {
    return realpathSync.native(resolved);
  } catch {
    try {
      return join(realpathSync.native(dirname(resolved)), basename(resolved));
    } catch {
      return resolved; // a directory that is gone keeps the key it had
    }
  }
}

/** Collision-resistant name: `%` is escaped first so `/` `\` `:` round-trip (`a/b` → `--a%2Fb--`). */
export function sessionDirName(cwd: string): string {
  const encoded = cwd
    .replace(/%/g, '%25')
    .replace(/\\/g, '%5C')
    .replace(/\//g, '%2F')
    .replace(/:/g, '%3A');
  return `--${encoded}--`;
}

/**
 * pi core's own session-directory encoding, byte-for-byte: strip ONE leading separator, then flatten
 * `/` `\` `:` — it does NOT escape `%` like `sessionDirName`. `<agentDir>/sessions/` is pi core's
 * directory, so reading pi sessions must match it exactly.
 */
export function piCoreSessionDirName(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
}

/**
 * pi core's exact name first, then piher's own encoding. Read-only: writes to
 * `<agentDir>/sessions/` are pi core's business.
 */
export function piSessionDirCandidates(cwd: string): readonly string[] {
  return [...new Set([piCoreSessionDirName(cwd), sessionDirName(cwd)])];
}

/**
 * Main worktree root of the repository containing `cwd`, or null when `cwd` is not in a working
 * tree. Mirrors the first entry of `git worktree list --porcelain` without spawning git, because the
 * ledger is written on a synchronous path: a main checkout has a `.git` directory, a linked
 * worktree has a `.git` file whose `commondir` points back at the main checkout's `.git`.
 */
export function mainWorktreeRoot(cwd: string): string | null {
  let dir = canonicalPath(cwd);
  try {
    if (!statSync(dir).isDirectory()) return null;
  } catch {
    return null; // a collected checkout (deleted worktree) has no repository to write into
  }
  for (;;) {
    const dotGit = join(dir, '.git');
    let isDir: boolean | null = null;
    try {
      isDir = statSync(dotGit).isDirectory();
    } catch {
      isDir = null;
    }
    if (isDir === true) return dir;
    if (isDir === false) {
      try {
        const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
        if (!m) return null;
        const gitdir = resolve(dir, m[1]!.trim());
        // A linked worktree records the shared git dir in `commondir` (`../..` from its own gitdir).
        // A submodule or a bare redirect has no commondir and owns no working tree here.
        const common = resolve(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim());
        return canonicalPath(dirname(common));
      } catch {
        return null;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The agent dir pi core itself uses, honouring `PI_CODING_AGENT_DIR`. */
export function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
}

/** A stable short hash of a directory, used where its own path cannot be the address. */
export function dirHash(dir: string, length = 16): string {
  return createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, length);
}

/**
 * Readable, collision-resistant name for a repository's state directory: the path as a slug
 * (`-home-felix-Work-piher`) plus a short hash of the real path, so two paths that slugify alike
 * (`a/b` vs `a-b`) never share a directory. Inspected by humans, unlike `sessions/`.
 */
export function repoKey(dir: string): string {
  const slug = canonicalPath(dir)
    .replace(/\\/g, '/')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '') || 'root';
  return `${slug}-${dirHash(dir, 8)}`;
}

/**
 * The per-workspace state directory: `<agentDir>/piher/repos/<repoKey>/`. ALL runtime state
 * (task records, settlement ledgers, config reports) lives here, keyed by the main worktree
 * root of the repository containing `cwd`, so every worktree shares it and no repository ever
 * gains a `.piher/` directory (and a `.gitignore` entry) just because piher ran there.
 * A directory in no repository keeps its own keyed directory (`loose-<hash>`): two unrelated
 * directories never share a history, and a subdirectory is its own workspace.
 */
export function workspaceStateDir(cwd: string): string {
  const root = mainWorktreeRoot(cwd);
  const base = join(agentDir(), 'piher', 'repos');
  return root === null ? join(base, `loose-${dirHash(cwd)}`) : join(base, repoKey(root));
}

export function userAgentsDir(): string {
  return join(agentDir(), 'piher', 'agents');
}

/**
 * Workspace agents: the ONE `.piher/` a repository may carry, and only when its owner creates
 * it on purpose to commit agent manifests with the clone. Piher never creates it.
 */
export function workspaceAgentsDir(baseDir: string): string {
  return join(baseDir, '.piher', 'agents');
}
