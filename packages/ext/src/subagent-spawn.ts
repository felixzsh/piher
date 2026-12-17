/**
 * Subagent spawn domain: git I/O, app tab placement, launch argv, readiness wait, and the `spawn`
 * action. Children are created by herdr-core (`terminal.run`) with the full argv, so no shell
 * prompt probe or pasted launch line is involved; the app adopts the terminal as a pane of its tab.
 */
import { execFile as nodeExecFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { stat as statCb } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve as pathResolve } from 'node:path';
import { promisify } from 'node:util';
import { childEnvironment, isCoreErrorKind, type CoreClientLike, type CoreEnv, type SendResult, type TerminalInfo } from './core-client.ts';
import { delegationEnv, childChainOf, childDelegation, levelOf, parseDelegationContext, DELEGATION_ENV } from './delegation-core.ts';
import { delegateEnv, levelCeilingEnv } from './index-runtime.ts';
import { saveTaskPrompt } from './prompt-store.ts';
import { bareSessionId } from './session-tail.ts';
import {
  planChildPaneVisibility,
  resolveAppPlacement,
  spaceOfTerminal,
  type AppPlacement,
  type AppSpace,
  type AppSpaces,
  type AppWorkspaces,
} from './space-placement.ts';
import { mainWorktreeRoot } from './storage-layout.ts';
import { checkoutAckLine, checkoutSpaceId, ensureCheckout, planWorktree, releaseCheckout, type CheckoutIo, type CheckoutSpace, type WorktreeRecord } from './worktree.ts';
import { composeForAgent, spawnAgentEnv } from './manifest-compose.ts';
import type { Lifecycle } from './agent-manifest.ts';
import { agentBaseFromEnv, agentFile, agentLayers } from './agent-loader.ts';
import { planSpawnEdge, planSpawnLevel } from './agent-graph.ts';
import { parseRuntimeManifest, type RuntimeAgentManifest } from './tool-gate.ts';
import { runtimePolicy } from './runtime-policy.ts';
import { toolError } from './tool-error.ts';
import {
  Semaphore,
  buildLaunchLine,
  buildLaunchParts,
  classifyWorktreeZone,
  formatSpawnFailure,
  isPathUnder,
  planLaunchValidation,
  planTabPlacement,
  sleep,
  withAdmission,
  withoutPlacement,
  type WorktreeZone,
} from './subagent-core.ts';
import { allocateTaskSlug, isRetired, taskRef, type TaskEntry, type TaskRow } from './task-row.ts';
import { readSpawns, readTaskRecord } from './task-store.ts';
import type { Poller } from './subagent-poller.ts';
import { formatWatchNotArmedNotice, REQUEST_BOUNDARY_SLACK_MS } from './subagent-poller.ts';
import { planReportDelivery, readReportDocument } from './report-documents.ts';
import type { SessionIo } from './subagent-session.ts';
import { HRESUME_LABEL, TASK_LABEL, hresumeSessionFile, hresumeReport } from './subagent-session.ts';

const statAsync = promisify(statCb);

/**
 * Where the caller's declaration was READ — the entry S4's refusal must name, so a user knows which
 * file to edit. An agent resolved from a layer names its file; one that resolves nowhere names the
 * layers that were searched.
 */
function callerSource(agent: string, agentBase: string): string {
  const file = agentFile(agent, { baseDir: agentBase });
  if (file) return `read from ${file}`;
  const searched = agentLayers({ baseDir: agentBase }).map((layer) => join(layer.dir, `${agent}.json`));
  return `no file for agent "${agent}" was found; searched ${searched.join(', ')}`;
}

/* ── git adapter ────────────────────────────────────────────────── */

export interface GitResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface GitError extends Error {
  readonly code?: string | number;
  readonly stdout?: string;
  readonly stderr?: string;
}

export type GitExecFile = (
  file: string,
  args: readonly string[],
  options: { timeout: number; encoding: 'utf8'; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

/** Output ceiling for one git call: a large checkout blows past execFile's 1MB default (ENOBUFS). */
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export interface GitAdapter {
  listWorktrees(cwd: string): Promise<GitResult>;
  status(cwd: string): Promise<GitResult>;
  /** Throws a GitError on failure/timeout; callers wanting "null on error" catch at the call site. */
  run(cwd: string, args: readonly string[]): Promise<GitResult>;
}

const execFile = promisify(nodeExecFile);

export class NodeGitAdapter implements GitAdapter {
  private readonly gitExecutable: string;
  private readonly timeoutMs: number;
  private readonly exec: GitExecFile;

  constructor(
    gitExecutable: string = 'git',
    timeoutMs: number = runtimePolicy.gitTimeoutMs,
    exec: GitExecFile = execFile as unknown as GitExecFile,
  ) {
    this.gitExecutable = gitExecutable;
    this.timeoutMs = timeoutMs;
    this.exec = exec;
  }

  listWorktrees(cwd: string): Promise<GitResult> {
    return this.run(cwd, ['worktree', 'list', '--porcelain']);
  }

  status(cwd: string): Promise<GitResult> {
    return this.run(cwd, ['status', '--short']);
  }

  async run(cwd: string, args: readonly string[]): Promise<GitResult> {
    try {
      const { stdout, stderr } = await this.exec(
        this.gitExecutable,
        ['-C', cwd, ...args],
        { timeout: this.timeoutMs, encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER },
      );
      return { stdout, stderr };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw Object.assign(err instanceof Error ? err : new Error(), {
        message: `Git ${args[0] ?? 'command'} failed: ${message}`,
      }) as GitError;
    }
  }
}

export const defaultGitAdapter = new NodeGitAdapter();

/* ── git I/O used by spawn ── */

const WORKTREES_CACHE_MS = 5000;

export interface GitIo {
  listWorktrees(cwd: string): Promise<string[]>;
}

export function createGitIo(git: GitAdapter = defaultGitAdapter): GitIo {
  let worktreesCache: { at: number; list: string[] } | null = null;

  async function listWorktrees(cwd: string): Promise<string[]> {
    if (worktreesCache && Date.now() - worktreesCache.at < WORKTREES_CACHE_MS) return worktreesCache.list;
    let list: string[] = [];
    try {
      const { stdout } = await git.listWorktrees(cwd);
      for (const line of String(stdout).split('\n')) {
        const m = /^worktree (.+)$/.exec(line.trim());
        if (m) list.push(m[1]!);
      }
    } catch {
      list = [];
    }
    worktreesCache = { at: Date.now(), list };
    return list;
  }

  return {
    listWorktrees,
  };
}

/* ── readiness and first-task delivery (pure planners) ─────────── */

const READY_BASE_INTERVAL_MS = 500;
const READY_MAX_INTERVAL_MS = 4000;
/** The screen tail only explains a failure, so it is sampled far less often than the core's status. */
const READY_TAIL_SAMPLE_MS = 2500;
/** Enough of the pane tail to carry a stack trace head into the failure text. */
const READY_TAIL_CHARS = 1200;
/** A program that never reports status (`PI_PROGRAM_STATUS=0`, or a pi that cannot answer the 7501
 *  query) leaves the core unable to gate us. After this much of the budget — half of it at most — the
 *  task is handed over anyway and the delivery's own facts decide (spec S14, S22): readiness must not
 *  depend on a program volunteering a status word. */
const READY_UNREPORTED_GRACE_MS = 3000;

interface ReadyFailure {
  readonly paneId: string;
  readonly reason: 'pane-gone' | 'timeout' | 'blocked' | 'error';
  readonly elapsedMs: number;
  readonly timeoutMs: number;
  readonly lastStatus?: string | null;
  /** The child's own turn count when the boot gave up: a turn that ran is proof the child took
   *  something, so no text about it may say it never took its first message (plan L14). */
  readonly turn?: number | null;
  readonly tail?: string | null;
  /** Whether the caller really keeps the pane it names. The text must not promise `output`/retry
   *  on a pane the caller is about to retire (the revive path: no row will ever point at it). */
  readonly kept?: boolean;
}

type ReadyAttemptPlan =
  | { readonly kind: 'ready' }
  | { readonly kind: 'retry'; readonly delayMs: number }
  | { readonly kind: 'give-up'; readonly reason: 'pane-gone' | 'blocked' | 'error' | 'timeout' };

/** The status words that mean "this agent is not in a turn, so its composer takes input": `idle` is
 *  what a booted agent reports, `done` the same fact once its last turn finished (spec S2 words).
 *  `unknown` is not among them — it is the absence of a word — so a program that reports nothing is
 *  released by `planReadyAttempt`'s grace instead, never by this predicate. `working` is not among
 *  them either: an agent inside a turn has already taken something, which is readiness for another
 *  reason (see `tookTurn` and `planReadyAttempt`). */
export function isReadyStatus(status: string | null | undefined): boolean {
  return status === 'idle' || status === 'done';
}

/** Whether the core has no word at all from this program: it reports nothing, so nothing about its
 *  readiness can be read from `status` and the delivery has to decide (spec S22). */
export function isUnreportedStatus(status: string | null | undefined): boolean {
  return status == null || status === 'unknown';
}

/** Whether the child has run at least one turn: a fact from the core's own counter, not a word, so it
 *  proves the agent is alive and working even when its status cannot be read. A turn of zero (or no
 *  turn at all, when the core did not answer) is no evidence in either direction. */
export function tookTurn(turn: number | null | undefined): boolean {
  return typeof turn === 'number' && turn >= 1;
}

/** The budget left for an unreported program before it is treated as ready: a grace, never the whole
 *  budget, so a program that does report status is still waited for. */
export function unreportedGraceMs(timeoutMs: number): number {
  return Math.min(READY_UNREPORTED_GRACE_MS, Math.floor(Math.max(0, timeoutMs) / 2));
}

/** Decide one readiness attempt. `alive` is tri-state on purpose: an unavailable liveness probe
 * (`null`) must not be read as death, or a slow herdr socket fails spawns that are merely slow.
 *
 * `turn` is the core's own turn count for the pane: readiness is a question about whether the child
 * has taken something and is running, and an agent inside a turn has taken something — waiting for an
 * idle window it may never show is how a working child was reported as a failed start (plan L14).
 * The task is typed into the busy agent instead, which holds it for its next turn, so accepting
 * `working` cannot lose the brief. */
export function planReadyAttempt(opts: {
  elapsedMs: number;
  attempt: number;
  timeoutMs: number;
  alive: boolean | null;
  status: string | null | undefined;
  turn?: number | null;
}): ReadyAttemptPlan {
  // A finished terminal is never ready, whatever word it last reported.
  if (opts.alive === false) return { kind: 'give-up', reason: 'pane-gone' };
  // A dialog or a reported error needs a person, not more waiting: saying so at once is the only
  // advice that can still be acted on, because the boot keeps the pane it is talking about. Both are
  // decided before the running facts below: a blocked agent that ran a turn is still blocked.
  if (opts.status === 'blocked') return { kind: 'give-up', reason: 'blocked' };
  if (opts.status === 'error') return { kind: 'give-up', reason: 'error' };
  if (isReadyStatus(opts.status)) return { kind: 'ready' };
  // The child has taken something and is running: `working` says so, and so does a turn the core
  // counted. Either is readiness, because a worker that is already busy takes its first message as a
  // queued one (the composer is where the core types) rather than being read as one that never came up.
  if (opts.status === 'working' || tookTurn(opts.turn)) return { kind: 'ready' };
  // Nobody can tell: the program never reported. Hand the task over after the grace and let the
  // send's own result and the pane's turn decide, instead of failing a worker that cannot answer.
  if (isUnreportedStatus(opts.status) && opts.elapsedMs >= unreportedGraceMs(opts.timeoutMs)) {
    return { kind: 'ready' };
  }
  // With `working` accepted above, no word in the core's vocabulary reaches this line any more: it is
  // the loop's own terminator, kept so the wait cannot spin forever if a status word is ever added.
  if (opts.elapsedMs >= opts.timeoutMs) return { kind: 'give-up', reason: 'timeout' };
  return { kind: 'retry', delayMs: readyBackoffMs(opts.attempt) };
}

/** Exponential backoff with a cap: 500ms, 1s, 2s, 4s, 4s, … */
export function readyBackoffMs(attempt: number, baseMs = READY_BASE_INTERVAL_MS, capMs = READY_MAX_INTERVAL_MS): number {
  const n = Math.max(0, Math.floor(attempt));
  return Math.min(capMs, baseMs * 2 ** n);
}

/** Whether a boot failure leaves a pane worth keeping: everything but a pane that is gone keeps its
 *  terminal, its task row and its record, because a person (a dialog to answer) or the master's next
 *  action (read it, retry, retire) can still act on it. Removing it would make the advice a lie and
 *  throw away the only place the reason is visible. */
export function keepsPane(reason: ReadyFailure['reason']): boolean {
  return reason !== 'pane-gone';
}

/** Failure text for the model. Every live-pane case names the action that follows from it: when the
 *  caller keeps the pane, `output` reads it and the task can be retried or retired; when it does not
 *  (`kept: false`), the text says the pane was retired instead of promising actions on nothing. */
export function readyFailureText(failure: ReadyFailure): string {
  const seconds = Math.round(failure.elapsedMs / 1000);
  const kept = failure.kept !== false && failure.reason !== 'pane-gone';
  const head = failure.reason === 'pane-gone'
    ? `subagent pane ${failure.paneId} exited before its agent reported ready (waited ${seconds}s)`
    : failure.reason === 'blocked'
      ? `subagent pane ${failure.paneId} is blocked on a dialog (trust, auth or a question)`
      : failure.reason === 'error'
        ? `subagent pane ${failure.paneId} reported an error before it was ready`
        : `subagent pane ${failure.paneId} was not ready within ${seconds}s (limit ${Math.round(failure.timeoutMs / 1000)}s)`;
  const why = failure.reason === 'pane-gone'
    ? 'The child process is gone — its last output below usually carries the reason.'
    : !kept
      ? 'Nothing was pasted, and the pane it created was retired: no task points at it, so it is not left behind.'
      : failure.reason === 'blocked'
        ? 'Nothing was pasted. The pane is kept: answer that dialog in the pane, then retry this task.'
        : failure.reason === 'error'
          ? 'Nothing was pasted. The pane is kept so its last output can be read; retry the task or retire it.'
          : tookTurn(failure.turn)
            ? `Nothing was pasted: the pane is alive and already running a turn of its own (turn ${failure.turn}). The pane is kept — give it time, read it with action "output", then retry this task.`
            : `The pane is alive but its agent never reported \`idle\` (last status: ${failure.lastStatus ?? 'none'}). The pane is kept: the child pi process may still be starting, or the program reports no status at all (piher's status comes from the program's own OSC 7501 report; \`PI_PROGRAM_STATUS=0\` turns that off).`;
  const tail = failure.tail ? `\nlast output of ${failure.paneId}:\n${failure.tail}` : '';
  return `${head}\n${why}${tail}`;
}

/** The notice a failed boot sends the master. `kept` says whether the pane it names survives, and
 *  `turn` is the child's own turn count when the boot gave up: a turn that ran is a fact the text may
 *  not deny, so a child that ran one is described as running (with `output` as the way to watch it)
 *  instead of as one that never took its first message — the lie the live run caught (plan L14). */
export function formatBootFailureNotice(f: {
  description: string;
  paneId: string;
  taskId: string;
  /** The boot's own failure text, verbatim: it carries the cause and the advice that follows. */
  reason: string;
  kept: boolean;
  turn?: number | null;
  /** Whether a settlement watch reads this pane. A notice may not promise a silence budget without one. */
  armed: boolean;
}): string {
  const head = `Subagent "${f.description}" (pane ${f.paneId}, task ${f.taskId})`;
  if (!f.kept) {
    return `${head} failed to start: ${f.reason} Nothing is running there; spawn it again if the task still matters.`;
  }
  const state = tookTurn(f.turn)
    ? `is running (turn ${f.turn}) and its first message was not confirmed: ${f.reason}`
    : `is up but did not take its first message: ${f.reason}`;
  const watch = f.armed
    ? 'If nothing answers, its silence budget ends it.'
    : 'No settlement watch could be armed for it, so its outcome will not arrive on its own — check it with action "output", then retry or retire it.';
  return `${head} ${state} The pane and the task are still there — read it with action "output" (agentId ${f.paneId}), then retry task ${f.taskId} or retire it. ${watch}`;
}

/** Whether a core error about the pane means nothing is there any more: the row and the advice must
 *  not claim a terminal the core says is gone (`not_found`, `finished`). Every other kind — a dialog,
 *  a status mismatch, a transient transport failure — leaves a pane a person or the master can act on. */
export function keepsPaneForCoreError(err: unknown): boolean {
  return !(isCoreErrorKind(err, 'not_found') || isCoreErrorKind(err, 'finished'));
}

/** What one delivery attempt proved (spec S25): `started: true`, or a turn that began where none had
 *  begun before. The core's `started` cannot say "no" — `null` means "the program does not report
 *  status, so nobody can tell" — so `null` alone proves nothing in either direction, and the turn is
 *  read on both sides of the send to decide it. */
export interface TaskAttemptFacts {
  /** The core refused the send with `status_mismatch`: nothing was typed, so a fresh send is safe. */
  refusedNotIdle: boolean;
  started: boolean | null;
  /** The pane's turn before the attempt. */
  turnBefore: number | null;
  /** The pane's turn and status right after the attempt. */
  turnAfter: number | null;
  statusAfter: string | null;
  elapsedMs: number;
  timeoutMs: number;
}

export type TaskSendPlan =
  | { readonly kind: 'delivered' }
  /** The text is in the composer and only the submit is missing: press Enter, never paste again. */
  | { readonly kind: 'resubmit'; readonly delayMs: number }
  /** Nothing was typed (the core's `if` gate refused): a fresh send is safe and cannot duplicate. */
  | { readonly kind: 'repaste'; readonly delayMs: number }
  | { readonly kind: 'give-up' };

export function planTaskSend(f: TaskAttemptFacts): TaskSendPlan {
  // Spec S25: delivery is `started: true`, or a turn that began where none had begun before.
  if (f.started === true) return { kind: 'delivered' };
  if (f.statusAfter === 'working') return { kind: 'delivered' };
  if (f.turnAfter !== null && f.turnBefore !== null && f.turnAfter > f.turnBefore) return { kind: 'delivered' };
  if (f.elapsedMs >= f.timeoutMs) return { kind: 'give-up' };
  return f.refusedNotIdle
    ? { kind: 'repaste', delayMs: readyBackoffMs(0) }
    : { kind: 'resubmit', delayMs: readyBackoffMs(0) };
}

/** The send never became a turn: name what the core answered, and keep the advice to what is known —
 *  the pane is alive and was not retired, which is all the delivery loop can prove. */
export function taskNotStartedText(opts: {
  paneId: string;
  attempts: number;
  elapsedMs: number;
  last: { started: boolean | null; status: string | null; turn: number };
}): string {
  const seconds = Math.round(opts.elapsedMs / 1000);
  const started = opts.last.started === null ? 'null (the agent never reported status)' : String(opts.last.started);
  return `subagent pane ${opts.paneId} took no turn from its first message after ${opts.attempts} attempts in ${seconds}s `
    + `(last result: started ${started}, status ${opts.last.status ?? 'none'}, turn ${opts.last.turn}). `
    + 'The pane is kept: read it with action "output", then retry this task or retire it.';
}

/* ── spawner ────────────────────────────────────────────────────── */

interface SpawnerHost {
  client: CoreClientLike;
  env: CoreEnv | null;
  runtime: { nodePath: string; cliPath: string; extPath: string };
  git: GitIo;
  /** S6: the app's space list. Absent means this host has no app, so a spawn names no space. */
  appSpaces?: AppSpaces;
  /** S2: the app's workspaces, read only to break a tie between two spaces that own one directory.
   *  Absent means the tie keeps its old answer, the lowest space id. */
  appWorkspaces?: AppWorkspaces;
  /** Test override. Production reads `runtimePolicy.readinessTimeoutMs`. */
  readinessTimeoutMs?: number;
}

/** A boot failure, and whether the pane it names is worth keeping: a live pane that never took its
 *  task is not the same thing as a pane that died (see `keepsPane`). `turn` is the child's own turn
 *  count at the moment the boot gave up, so the notice can say "running" when that is the fact. */
export class BootFailure extends Error {
  readonly keepPane: boolean;
  readonly turn: number | null;
  constructor(message: string, keepPane: boolean, turn: number | null = null) {
    super(message);
    this.name = 'BootFailure';
    this.keepPane = keepPane;
    this.turn = turn;
  }
}

type ReadyOutcome =
  | { ok: true; status: string | null }
  | { ok: false; message: string; keepPane: boolean; turn: number | null };

export interface Spawner {
  spawnPaneInTaskTab(
    placement: {
      desiredTab?: string | null;
      description: string;
      zone?: WorktreeZone;
      spaceId?: string | null;
      /** S2: the space the child's own cwd belongs to, when the caller asked for none by name. */
      cwdSpace?: AppPlacement | null;
      /** S5: the caller named a `cwd`, so no resolved space means no placement — never a fallback. */
      cwdNamed?: boolean;
      /** S7: the placement the task recorded when it was created. A revive reuses it as it is — no
       *  lookup by directory, and a space that is gone means no placement, never a different one. */
      recorded?: { spaceId: string; tabId: string } | null;
      visible: boolean;
      /** The task the terminal is made for: written as its `piher.task` label, which is what makes the
       *  address identifiable later (spec S18/S26). */
      taskId: string;
    },
    cwd: string,
    /** Overrides on this process's env; `undefined` removes a key instead of leaving it inherited. */
    envOver: Record<string, string | undefined>,
    argv: readonly string[],
  ): Promise<{ spaceId: string; tabId: string; paneId: string; tabName: string }>;
  /** S1/S2/S32: the space a spawn in `cwd` belongs to, the tab it joins there, and the space
   *  the caller speaks from (the comparison S32 decides on); null when the app does not answer
   *  or owns no such directory (S5), and null when this host has no app at all. */
  spaceOfCwd(cwd: string): Promise<(AppPlacement & { ownSpaceId: string | null }) | null>;
  launchParts(resumeFile?: string | null, agentModel?: string | null, agentThinking?: string | null, approve?: boolean): string[];
  approveFor(cwd: string, masterCwd: string): Promise<boolean>;
  /** Wait for the core to say the worker's agent is up and idle (never a ping on a private socket),
   *  spending at most `budgetMs` of the caller's budget. `keepPane: false` is for a caller that cannot
   *  keep the pane it names (a revive): the outcome and the text both say it is retired. */
  waitReady(paneId: string, budgetMs?: number, opts?: { keepPane?: boolean }): Promise<ReadyOutcome>;
  /** Send the first task through the core and believe only the core's own result or a new turn. */
  deliverFirstTask(
    paneId: string,
    text: string,
    opts: { budgetMs: number; statusAtReady: string | null },
  ): Promise<void>;
  /** The boot budget: readiness plus the delivery retries share this one number. */
  readonly readinessTimeoutMs: number;
  findExistingPane(sessionFile: string | null): Promise<{ paneId: string; tabId: string } | null>;
}

export function createSpawner(h: SpawnerHost): Spawner {
  const readyTimeoutMs = h.readinessTimeoutMs ?? runtimePolicy.readinessTimeoutMs;

  async function approveFor(cwd: string, masterCwd: string): Promise<boolean> {
    if (isPathUnder(cwd, masterCwd)) return true;
    const zone = classifyWorktreeZone({ cwd, masterCwd, worktrees: await h.git.listWorktrees(masterCwd) });
    return zone.zone === 'worktree';
  }

  /** Wait for the core's readiness with backoff; give up early when the pane is gone, blocked or in
   * error. The screen tail is sampled while the pane exists so a crash that leaves a shell still
   * explains itself. `budgetMs` is what the caller has left: one budget per boot, never a fresh one per
   * attempt. `opts.keepPane: false` is for a caller that cannot keep the pane it names (a revive), so
   * both the outcome and the text say the pane is retired instead of promising actions on it. */
  async function waitReady(
    paneId: string,
    budgetMs: number = readyTimeoutMs,
    opts: { keepPane?: boolean } = {},
  ): Promise<ReadyOutcome> {
    const startedAt = Date.now();
    let attempt = 0;
    let lastTailAt = 0;
    let tail: string | null = null;

    while (true) {
      const now = Date.now();
      const elapsedMs = now - startedAt;
      const probe = await probeChildPane(paneId);
      if (now - lastTailAt >= READY_TAIL_SAMPLE_MS || attempt === 0) {
        lastTailAt = now;
        const sampled = await paneTail(paneId);
        if (sampled) tail = sampled;
      }
      const plan = planReadyAttempt({
        elapsedMs, attempt, timeoutMs: budgetMs, alive: probe.alive, status: probe.status, turn: probe.turn,
      });
      if (plan.kind === 'ready') return { ok: true, status: probe.status };
      if (plan.kind === 'give-up') {
        const keepPane = opts.keepPane === false ? false : keepsPane(plan.reason);
        const failure: ReadyFailure = {
          paneId,
          reason: plan.reason,
          elapsedMs: Math.max(elapsedMs, 1),
          timeoutMs: budgetMs,
          lastStatus: probe.status,
          tail,
          kept: keepPane,
          turn: probe.turn,
        };
        return { ok: false, message: readyFailureText(failure), keepPane, turn: probe.turn };
      }
      attempt += 1;
      // Never sleep past the budget: a retry may not overshoot the deadline the caller is waiting on.
      await sleep(Math.min(plan.delayMs, Math.max(0, budgetMs - elapsedMs)));
    }
  }

  /** Hand the worker its first task through the core (spec S14, S22) inside the caller's remaining
   * budget. Three rules, in order:
   *
   *  - the paste is conditional on the status the core sees when it types (`if: idle`) whenever the
   *    agent reports a status, so readiness and paste are one request and a status change in the gap
   *    (a person typing, a turn starting) cannot land the paste in a program that stopped being idle;
   *  - a send the core did not report as started is never re-pasted: its own result says the text went
   *    in, so the composer holds the brief and only the submit is missing — Enter submits it, which
   *    cannot put the brief in the turn twice;
   *  - a turn that was not there before the attempt, or one still in flight, is delivery even when
   *    `started` is null, because that word only ever means "nobody can tell". */
  async function deliverFirstTask(
    paneId: string,
    text: string,
    opts: { budgetMs: number; statusAtReady: string | null },
  ): Promise<void> {
    const startedAt = Date.now();
    const timeoutMs = opts.budgetMs;
    // `if: idle` only where it can hold: for a program the core has a word from, and only when that
    // word is `idle` (the schema's gate has no `done`). On a program that reports nothing the gate
    // would refuse forever, so the delivery's own facts decide instead.
    let gateAllowed = !isUnreportedStatus(opts.statusAtReady);
    let gate: { if?: 'idle' } = opts.statusAtReady === 'idle' ? { if: 'idle' } : {};
    let before = await probeChildPane(paneId);
    let pending: 'send' | 'enter' = 'send';
    let attempts = 0;

    while (true) {
      let result: SendResult | null = null;
      let refusedNotIdle = false;
      try {
        if (pending === 'send') result = await h.client.send(paneId, text, gate);
        else await h.client.keys(paneId, ['enter']);
      } catch (err) {
        if (pending === 'send' && isCoreErrorKind(err, 'status_mismatch')) {
          // Nothing was typed, so a fresh send is safe; and the core's status reading is out of step
          // with ours, so stop gating on its word and let the turn facts decide.
          refusedNotIdle = true;
          gateAllowed = false;
          gate = {};
        } else {
          throw new BootFailure(
            `subagent pane ${paneId} could not take its first message: ${(err as Error)?.message ?? String(err)}`,
            keepsPaneForCoreError(err),
            before.turn,
          );
        }
      }
      attempts += 1;
      const after = await probeChildPane(paneId);
      const plan = planTaskSend({
        refusedNotIdle,
        started: result?.started ?? null,
        turnBefore: before.turn,
        turnAfter: after.turn,
        statusAfter: after.status,
        elapsedMs: Date.now() - startedAt,
        timeoutMs,
      });
      if (plan.kind === 'delivered') return;
      if (plan.kind === 'give-up') {
        throw new BootFailure(taskNotStartedText({
          paneId,
          attempts,
          elapsedMs: Date.now() - startedAt,
          last: result ?? { started: null, status: after.status, turn: after.turn ?? 0 },
        }), after.alive !== false, after.turn);
      }
      pending = plan.kind === 'resubmit' ? 'enter' : 'send';
      await sleep(plan.delayMs);
      // Readiness again, on the same budget and before every retry: the measured failure is a send
      // issued before the agent reports `idle`, and the identical send after it starts the turn.
      const ready = await waitReady(paneId, Math.max(0, timeoutMs - (Date.now() - startedAt)));
      if (!ready.ok) throw new BootFailure(ready.message, ready.keepPane, ready.turn);
      if (gateAllowed) gate = ready.status === 'idle' ? { if: 'idle' } : {};
      before = await probeChildPane(paneId);
    }
  }

  /** The core's facts about the pane: liveness, its own status word and its turn. A core failure
   * degrades to "unknown", never "dead" — and to no turn at all, which reads as "no evidence". */
  async function probeChildPane(paneId: string): Promise<{ alive: boolean | null; status: string | null; turn: number | null }> {
    try {
      const terminal = await h.client.getTerminal(paneId);
      return {
        alive: terminal != null && terminal.state !== 'finished',
        status: terminal?.status ?? null,
        turn: terminal?.turn ?? null,
      };
    } catch {
      /* core unreachable: liveness stays unknown, never "dead" */
      return { alive: null, status: null, turn: null };
    }
  }

  /** Last visible output, for the failure text only: a screen read never decides anything (spec S16). */
  async function paneTail(paneId: string): Promise<string | null> {
    try {
      const read = await h.client.read(paneId, { lines: 40 });
      return read.text ? read.text.slice(-READY_TAIL_CHARS) : null;
    } catch {
      /* reaped terminal or socket blip: the caller keeps the last cached tail */
      return null;
    }
  }

  /**
   * Create the worker terminal where its labels say.
   *
   * A worker opens no pane at all unless asked: with no placement label the app never adopts it, so
   * it lives in core alone. The app's agents view still lists it — that view walks the core's
   * terminals and nests pane-less children under their parent (`mods/agents/main.js:176`), with
   * `peek` to watch one on demand. A pane beside the master was noise nobody asked for.
   *
   * Three cases do ask for a pane: a worker in its own checkout names the checkout's `herdr.space`
   * (the app's worktree button), a spawn whose `cwd` resolves to a space S32 allows names that
   * space and joins the tab it already has (S1/S2), and an explicit `tab` with no `cwd` to resolve
   * joins a tab of this master's space. Workers in one checkout or one space share its tab instead
   * of making one each. A leaf S32 keeps pane-less arrives here with no placement to give: it lives
   * in core alone, exactly as a worker nobody asked to place.
   */
  async function spawnPaneInTaskTab(
    placement: {
      desiredTab?: string | null;
      description: string;
      zone?: WorktreeZone;
      spaceId?: string | null;
      cwdSpace?: AppPlacement | null;
      /** S5: the caller named a `cwd`, so a space that resolved to nothing means no placement at all
       *  — never the caller's own space as a fallback. */
      cwdNamed?: boolean;
      /** S7: the placement the task recorded at creation. Reused as it is — no lookup by directory,
       *  and a space that is gone means no placement rather than a different one. */
      recorded?: { spaceId: string; tabId: string } | null;
      /** Only an explicit `tab`, with no `cwd` to resolve, puts the worker in this master's space. */
      visible: boolean;
      /** The task this terminal is made for, written as its `piher.task` label (spec S18/S26). */
      taskId: string;
    },
    cwd: string,
    /** Overrides on this process's env; `undefined` removes a key instead of leaving it inherited. */
    envOver: Record<string, string | undefined>,
    argv: readonly string[],
  ): Promise<{ spaceId: string; tabId: string; paneId: string; tabName: string }> {
    const plan = planTabPlacement({
      desiredTab: placement.desiredTab,
      description: placement.description,
      zone: placement.zone,
    });
    const placementLabels = await h.client.placementLabels();
    // A second worker on the same checkout joins the tab the app already made in its space, so a
    // worker and the reviewer that reads it sit side by side instead of in two tabs of one space. A
    // `cwd` space answers from the app's own listing, which already carries its tabs (S3).
    const space = placement.spaceId
      ? { spaceId: placement.spaceId, tabId: await tabInSpace(placement.spaceId) }
      : placement.recorded
        ? await recordedPlacement(placement.recorded)
        : placement.cwdSpace
          ? {
            spaceId: placement.cwdSpace.spaceId,
            // A named tab joins the one a sibling already sits in; the first pane of a space finds
            // nothing to read and takes the tab the app lists for it.
            tabId: (placement.visible ? await tabInSpace(placement.cwdSpace.spaceId) : '')
              || placement.cwdSpace.tabId,
          }
          : null;
    // S5/S7: a spawn whose placement was already decided — by a directory it named, or by the space
    // its task recorded — never falls back to the caller's space when that placement is gone.
    const decided = placement.cwdNamed || placement.recorded != null;
    const labels = space
      ? {
        ...withoutPlacement(placementLabels),
        'herdr.space': space.spaceId,
        ...(space.tabId ? { 'herdr.tab': space.tabId } : {}),
      }
      : placement.visible && !decided
        ? plan.tabId ? { ...placementLabels, 'herdr.tab': plan.tabId } : placementLabels
        : withoutPlacement(placementLabels);
    const terminal = await h.client.run({
      argv: [...argv],
      cwd,
      env: childEnvironment(process.env, envOver),
      // The task label travels with the terminal: `resume` and the transcript resolver read it to tell
      // this task's worker from whatever a reused address holds now (spec S18/S26).
      labels: { ...labels, [TASK_LABEL]: placement.taskId },
      noNotify: true,
    });
    if (space) return { spaceId: space.spaceId, tabId: space.tabId, paneId: terminal.id, tabName: '' };
    if (!placement.visible || decided) return { spaceId: '', tabId: '', paneId: terminal.id, tabName: '' };
    return {
      spaceId: '',
      tabId: plan.tabId ?? placementLabels['herdr.tab'] ?? '',
      paneId: terminal.id,
      tabName: plan.tabName,
    };
  }

  /** S7: the placement a task recorded, if that space still exists. A space the person closed means
   *  no placement — never a different space, and never a lookup by directory: the record is the fact,
   *  and the one read here only asks whether it is still there.
   */
  async function recordedPlacement(
    recorded: { spaceId: string; tabId: string },
  ): Promise<{ spaceId: string; tabId: string } | null> {
    if (!h.appSpaces) return null;
    try {
      const spaces = await h.appSpaces.list();
      if (!spaces?.some((space) => space.id === recorded.spaceId)) return null;
      return recorded;
    } catch {
      return null;
    }
  }

  /** S1/S2/S5: the space of a directory, as the app and the core agree on it — the app's spaces
   *  joined to the core's terminal cwds, never a guess from a folder name. Every failure is the same
   *  answer (no placement): a closed window, an unreachable core, a directory in no space.
   */
  async function spaceOfCwd(
    cwd: string,
  ): Promise<(AppPlacement & { ownSpaceId: string | null }) | null> {
    if (!h.appSpaces) return null;
    try {
      const spaces = await h.appSpaces.list();
      if (!spaces) return null;
      const terminals = await h.client.listTerminals({ all: true });
      const terminalCwds = new Map(terminals.map((terminal) => [terminal.id, liveFolder(terminal)]));
      const ownSpaceId = await callerSpace(spaces);
      const workspaceSpaceIds = ownSpaceId && h.appWorkspaces
        ? new Set((await h.appWorkspaces.spacesOf(ownSpaceId)) ?? [])
        : null;
      const placement = resolveAppPlacement({
        cwd, spaces, terminalCwds, ownSpaceId, workspaceSpaceIds,
      });
      return placement ? { ...placement, ownSpaceId } : null;
    } catch {
      return null;
    }
  }

  /** S2: the space this process speaks from — its own placement label when it has one, else the space
   *  the app says holds this terminal. A person's own terminal carries no label, and a root launched
   *  there still has a workspace whose spaces its leads belong in. */
  async function callerSpace(spaces: readonly AppSpace[]): Promise<string | null> {
    const labelled = (await h.client.placementLabels())['herdr.space'];
    if (labelled) return labelled;
    const self = h.client.selfId;
    return self ? spaceOfTerminal(spaces, self) : null;
  }

  /** Where a terminal is NOW, not where it was launched: a terminal's `cwd` is the launch folder the
   *  core keeps for it, and a person's shell walks away from it — a space they named by walking into
   *  a repo has to be found where the shell is. `foreground.cwd` is that folder; a terminal with no
   *  foreground (a program that exited, a finished pane) keeps its launch folder. */
  function liveFolder(terminal: TerminalInfo): string {
    return terminal.foreground?.cwd || terminal.cwd;
  }

  /** The tab a space already has, if a terminal there already carries one.
   *
   * A space spawn names only `herdr.space`: the app creates the space and a tab inside it, and writes
   * the tab id back onto the terminal it adopted. Reading it from a sibling is what keeps the next
   * spawn of that space — a checkout's, or a repository's (S3) — in the same tab; the first pane
   * there finds nothing to read. A worker of ours wins over an unrelated terminal that happens to
   * sit in the space, and any failure falls back to the caller's own behaviour.
   */
  async function tabInSpace(spaceId: string): Promise<string> {
    try {
      const terminals = await h.client.listTerminals({ all: true });
      const inSpace = terminals.filter((t) => t.labels['herdr.space'] === spaceId && t.labels['herdr.tab']);
      const ours = inSpace.find((t) => hresumeSessionFile(t.labels[HRESUME_LABEL]) !== null);
      return (ours ?? inSpace[0])?.labels['herdr.tab'] ?? '';
    } catch {
      return '';
    }
  }

  /** D94: reuse a terminal that already runs the same session instead of competing on one transcript.
   *  The worker's own Herdr extension reports its session in the `hresume` label (spec S18), and only a
   *  pi process is a candidate: another agent's label matching the same id is not a pi session to
   *  share, and reusing it would point the row at a program piher cannot resume. */
  async function findExistingPane(sessionFile: string | null): Promise<{ paneId: string; tabId: string } | null> {
    if (!sessionFile) return null;
    const wanted = bareSessionId(sessionFile);
    try {
      const terminals = await h.client.listTerminals();
      const match = terminals.find((t) => {
        const reported = hresumeReport(t.labels[HRESUME_LABEL]);
        return reported != null && reported.agent === 'pi' && bareSessionId(reported.file) === wanted;
      });
      if (!match) return null;
      return { paneId: match.id, tabId: match.labels['herdr.tab'] ?? '' };
    } catch {
      return null;
    }
  }

  return {
    spawnPaneInTaskTab,
    spaceOfCwd,
    launchParts: (resumeFile, agentModel, agentThinking, approve) => buildLaunchParts(h.runtime, { resumeFile, agentModel, agentThinking, approve: approve ?? false }),
    approveFor,
    waitReady,
    deliverFirstTask,
    readinessTimeoutMs: readyTimeoutMs,
    findExistingPane,
  };
}

/* ── spawn action ───────────────────────────────────────────────── */

interface SpawnActionHost {
  client: CoreClientLike;
  env: CoreEnv | null;
  subSemaphore: Semaphore;
  tasks: Map<string, TaskEntry>;
  panes: Map<string, string>;
  writeRecord(entry: TaskEntry): boolean;
  appendView(taskId: string): void;
  /** A spawn that never started leaves no record and no view id behind. */
  dropTask?(taskId: string): void;
  /** Pane id → its in-flight boot (readiness, first task, session resolution). */
  boots: Map<string, Promise<void>>;
  /** A spawn whose boot failed off the caller's turn: the only report a failed start can make. */
  notifySpawnFailed: (content: string) => Promise<void>;
  git: GitIo;
  /** S71: the checkout piher may create on request. */
  checkout: CheckoutIo;
  /** Closes the app space a checkout worker opened; omitted means no app at all. */
  checkoutSpace?: CheckoutSpace;
  session: SessionIo;
  spawn: Spawner;
  poller: Poller;
  /** Master session id for the delegation identity handed to the worker. */
  getSessionId: () => string;
  /** S8: the base agent names resolve against at this process; absent means `PIHER_AGENT_BASE`, then cwd. */
  getAgentBase?: () => string;
  /** S4: this process's own composed manifest — the only thing that authorizes an edge. */
  getSelfManifest?: () => RuntimeAgentManifest | null;
  /** S6: the ceiling for a spawn from `level` down — the operator's number, the derived one, or the
   *  refusal an invalid knob owes. Absent means this mount enforces no ceiling. */
  getLevelCeiling?: (level: number) => { ceiling: number | null } | { refusal: string };
}

/** The lead that already owns `cwd`, if any: this process's board first, then the spawn
 *  index's records (a restored session whose board missed a cross-repo record still finds it). */
export function existingLeadOwner(
  board: ReadonlyMap<string, TaskEntry>,
  masterCwd: string,
  cwd: string,
): TaskRow | null {
  const live = [...board.values()].find((e) => e.kind === 'lead' && e.cwd === cwd && !isRetired(e));
  if (live) return live;
  return readSpawns(masterCwd)
    .filter((ref) => ref.cwd === cwd)
    .map((ref) => readTaskRecord(ref.cwd, ref.taskId))
    .find((row): row is TaskRow => row !== null && row.kind === 'lead' && !isRetired(row)) ?? null;
}

export function createSpawnAction(h: SpawnActionHost) {
  const { client, env, git, tasks, panes } = h;
  const { resolveSessionFile } = h.session;
  const { spawnPaneInTaskTab, spaceOfCwd, launchParts, waitReady, deliverFirstTask, readinessTimeoutMs } = h.spawn;
  const { startPoller } = h.poller;

  /** E2/E12: what a boot that never confirmed its delivery asks before it may be called a failure.
   *  The report document is the one fact that outlives the pane (S12), and it names the task, so a
   *  report here is proof that the child took its task and answered — the case the live probes lose
   *  when the core's own Enter lands after the send result and the worker answers and exits inside
   *  the delivery retry's wait. The boundary is the spawn's own, with the same slack the settlement
   *  watch uses, so a document from an earlier generation at a reused address stays `stale` here too. */
  const reportedSettlement = async (taskId: string, paneId: string, sinceTs: number): Promise<boolean> => {
    const read = await readReportDocument(client, paneId);
    if (read.kind !== 'read') return false;
    return planReportDelivery({
      value: read.value,
      taskId,
      address: paneId,
      sinceTs: Math.max(0, sinceTs - REQUEST_BOUNDARY_SLACK_MS),
      delivered: null,
      deliveredKeys: new Set(),
    }).kind === 'deliver';
  };

  /** Arm this pane's settlement watch and answer whether one took it. A worker no watch reads
   *  settles into silence: its outcome never arrives by itself, so the caller must say so now. */
  const armSettlementWatch = async (
    paneId: string,
    cwd: string,
    injectTs: number,
    description: string,
  ): Promise<boolean> => {
    try {
      return await startPoller(paneId, cwd, injectTs, description);
    } catch {
      return false; // startPoller reports its own failure; a throwing host is the same fact
    }
  };

  return async function executeSubagentSpawn(
    params: Record<string, unknown> | undefined,
    toolCtx: unknown,
  ): Promise<unknown> {
    const launch = planLaunchValidation(params, client.available);
    if (launch.kind === 'error') return toolError(launch.text);
    const { spec, cwdParam, worktreeParam, agentKind: kind, suggested, manifestAgent, tab } = launch;
    const masterCwd = (toolCtx as { cwd?: string })?.cwd ?? process.cwd();
    // S8: agents resolve at THIS process's base and nowhere else — the base the process started with,
    // the same one the row records and the child is handed. A spawn placed in another checkout still
    // speaks one catalog, and a revive reads that catalog back rather than the reviver's.
    const agentBase = h.getAgentBase?.() ?? agentBaseFromEnv();
    // S4: the edge comes first and costs nothing: the caller's own declaration decides it, before a
    // agent file is read or a pane is made. `rules` never authorizes a spawn, whatever it allows.
    const self = h.getSelfManifest?.() ?? parseRuntimeManifest(process.env.PIHER_AGENT_MANIFEST);
    const caller = self?.agent ?? '(no agent)';
    const edge = planSpawnEdge({
      caller,
      delegate: self?.delegate,
      target: manifestAgent ?? 'worker-default',
      source: callerSource(caller, agentBase),
    });
    if (edge.ok === false) return toolError(edge.reason);
    // S5b/S6: the chain this spawn would join decides two more things, before any pane exists — an agent
    // the chain already carries, the ROOT's agent included (the chain starts there), and the level
    // ceiling. `parent` is this process's own delegation record: null at the root.
    const parent = parseDelegationContext(process.env[DELEGATION_ENV]);
    const ownLevel = levelOf(parent);
    const childChain = childChainOf(parent, caller, manifestAgent ?? 'worker-default');
    const plannedCeiling = h.getLevelCeiling ? h.getLevelCeiling(ownLevel) : { ceiling: null };
    // A knob nobody can parse is refused here rather than read as "no ceiling": the operator asked
    // for a bound, and the tree must not be the place the typo goes unnoticed.
    if ('refusal' in plannedCeiling) return toolError(plannedCeiling.refusal);
    const ceiling = plannedCeiling.ceiling;
    const level = planSpawnLevel({ caller, chain: childChain, ceiling });
    if (level.ok === false) return toolError(level.reason);
    const taskId = randomUUID();
    // Validate the agent before any pane exists: this early return has no cleanup path.
    let agentManifestEnv: Record<string, string> = {};
    let agentModel: string | null = null;
    let agentThinking: string | null = null;
    /** S9: the sessions that delegate this task, root first (see `childDelegation`). */
    let chainSessions: string[] | null = null;
    /** S54: one-shot lifetimes get their pane reclaimed at settlement; persistent ones live until retire. */
    let agentLifecycle: Lifecycle = 'persistent';
    /** S15/S18: whether the child's agent may delegate. Nothing below it is verified yet, so its row
     *  starts `unaccounted` and only its own settlement replaces that with numbers — a child killed
     *  mid-flight leaves the parent saying exactly what it knows. */
    let childDelegates = false;
    // Delegation identity (RFC rfc-delegation-identity §2.1): the worker learns who delegated it.
    let delegationEnvPatch: Record<string, string> = {};
    /** S10/S14: the second fact rides the same spawn — the child may delegate because its agent says so,
     *  and a worker's spawn REMOVES the fact rather than leaving the spawner's behind (S2, S13). */
    let delegatePatch: Record<string, string | undefined> = {};
    try {
      const composed = composeForAgent(manifestAgent ?? 'worker-default', suggested, { loadAgentOpts: { baseDir: agentBase } });
      const { agent } = composed;
      agentManifestEnv = spawnAgentEnv(composed, agentBase);
      // S9/S54: the lifetime is the agent's, and the worker learns it from its own delegation record.
      agentLifecycle = agent.lifecycle === 'one-shot' ? 'one-shot' : 'persistent';
      delegatePatch = delegateEnv(agent.manifest.delegate !== undefined);
      childDelegates = agent.manifest.delegate !== undefined;
      const child = childDelegation({
        parent,
        caller,
        parentPaneId: env?.terminalId ?? '',
        parentSessionId: bareSessionId(h.getSessionId()),
        taskId,
        description: spec.description,
        agent: agent.name,
        lifecycle: agentLifecycle,
      });
      delegationEnvPatch = delegationEnv(child);
      // S9: the row carries the same chain the child does, so a listing can tell its own children
      // from its subtree and from another session's work.
      if (child.chainSessions && child.chainSessions.length > 0) chainSessions = [...child.chainSessions];
      if (typeof agent.model === 'string' && agent.model.trim()) agentModel = agent.model.trim();
      if (typeof agent.thinking === 'string' && agent.thinking.trim()) agentThinking = agent.thinking.trim();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return toolError(`Error: agent "${manifestAgent}" manifest invalid — ${msg}`);
    }
    let cwd = masterCwd;
    let worktreeRecord: WorktreeRecord | null = null;
    let worktreeOutcome: 'created' | 'reused' | null = null;
    /** Only what this call created may be undone by this call (S71). */
    let createdCheckout = false;
    /** A spawn that fails after the checkout was made leaves nothing behind for the human. */
    const discardCheckout = (): void => {
      const record = worktreeRecord;
      if (!createdCheckout || !record) return;
      void (async (): Promise<void> => {
        await releaseCheckout(h.checkout, record, h.checkoutSpace).catch(() => null);
      })();
    };
    if (worktreeParam) {
      const repoRoot = mainWorktreeRoot(masterCwd);
      if (!repoRoot) {
        return toolError(`Error: \`worktree\` needs a git repository: ${masterCwd} is not inside one, so there is no branch to create the checkout from.`);
      }
      const planned = planWorktree({ name: worktreeParam, repoRoot, home: homedir() });
      if (planned.kind === 'error') return toolError(planned.text);
      const ensured = await ensureCheckout(h.checkout, { plan: planned.plan, cwd: masterCwd });
      if (ensured.kind === 'error') return toolError(ensured.text);
      createdCheckout = ensured.kind === 'created';
      worktreeOutcome = ensured.kind;
      cwd = planned.plan.path;
      worktreeRecord = { path: planned.plan.path, branch: planned.plan.branch };
      // S72: the task record names the checkout, so `resume` and `retire` find it after a restart.
      // The app opens it by listing worktrees, so there is nothing else to record.
    } else if (cwdParam) {
      cwd = pathResolve(masterCwd, cwdParam);
      try {
        if (!(await statAsync(cwd)).isDirectory()) throw new Error('not a directory');
      } catch {
        return toolError(`Error: \`cwd\` is not an existing directory: ${cwdParam}`);
      }
    }
    // One lead per repository, mechanically: a second lead over a checkout whose lead still
    // lives would own the same files under a second context. The board covers this process;
    // the spawn index covers a restored session whose board a cross-repo record missed.
    // A worktree spawn names a checkout made for this task, so it cannot duplicate an owner.
    if (manifestAgent === 'lead' && !worktreeRecord) {
      const owned = existingLeadOwner(tasks, masterCwd, cwd);
      if (owned) {
        return toolError(`Error: a lead already owns ${cwd}: ${taskRef(owned.gen)} (task ${owned.taskId}). `
          + 'One lead per repository: send to it with action "send", or resume its task, instead of spawning a second.');
      }
    }
    // D86 R1: group by the git worktree containing cwd (main checkout → main tab; other → its tab).
    // A checkout piher just made is not in the (cached) worktree list yet, so it is its own case.
    const zone: WorktreeZone = worktreeRecord
      ? { zone: 'worktree', tabName: basename(worktreeRecord.path) }
      : classifyWorktreeZone({ cwd, masterCwd, worktrees: await git.listWorktrees(masterCwd) });
    // A checkout piher just made gets its own app space, named by the label the app adopts.
    const spaceId = worktreeRecord ? checkoutSpaceId(worktreeRecord.path) : null;
    // An explicit `tab` asks for a pane; S32 decides whether one may open. The directory's space
    // is resolved under the old gate (a tab, or a persistent agent — a one-shot without a tab
    // opens none anywhere, S4); S32 then suppresses the pane when it would land in the caller's
    // own space for a leaf. A checkout piher just made keeps its own space (S1).
    const visible = tab != null && String(tab).trim() !== '';
    const cwdNamed = cwdParam !== null;
    const resolvedSpace = !worktreeRecord && cwdNamed && (visible || agentLifecycle !== 'one-shot')
      ? await spaceOfCwd(cwd)
      : null;
    const paneAllowed = planChildPaneVisibility({
      childSpaceId: resolvedSpace?.spaceId ?? null,
      callerSpaceId: resolvedSpace?.ownSpaceId ?? null,
      mayDelegate: childDelegates,
      explicitTab: visible,
      cwdNamed,
    });
    const cwdSpace = paneAllowed ? resolvedSpace : null;
    // D86 trust: pass -a only for the master's checkout/worktrees; external dirs stay behind pi's Trust dialog.
    const approve = worktreeRecord != null || isPathUnder(cwd, masterCwd) || zone.zone === 'worktree';

    let paneId = '';
    try {
      const spawnedAt = Date.now();
      const argv = launchParts(null, agentModel, agentThinking, approve);
      // The slot covers pane creation only: the readiness wait and the prompt injection run off this
      // call's turn (S50), so they must never hold a slot a spawn would have to queue behind.
      const spawned = await withAdmission(h.subSemaphore, () => spawnPaneInTaskTab(
        {
          desiredTab: tab,
          description: spec.description,
          zone,
          spaceId,
          cwdSpace,
          cwdNamed,
          // S32: a suppressed pane stays suppressed end to end — no space, and no tab ask either.
          visible: visible && paneAllowed,
          taskId,
        },
        cwd,
        // Status comes ONLY from pi's native OSC 7501 reporter; piher never writes it.
        // Status comes ONLY from pi's native OSC 7501 reporter; piher never writes it. The reporter is
        // gated on a handshake with the terminal, and that handshake happens once at boot — exactly when
        // a fan-out has six panes asking at once. A lost answer would leave that pane mute for its whole
        // life (a lead lives for hours, a worker for minutes, which is why the mute ones look like
        // leads), so the worker is told to report without being asked. Readiness gating already depends
        // on this word (READY_UNREPORTED_GRACE_MS is the fallback for a pane that never speaks).
        { PIHER_SUBAGENT: '1', PI_PROGRAM_STATUS: '1', ...delegatePatch, ...levelCeilingEnv(ceiling), ...agentManifestEnv, ...delegationEnvPatch },
        argv,
      ));
      paneId = spawned.paneId;
      // Allocate once per spawn; revives keep the row's slug (stability beats beauty).
      const slug = allocateTaskSlug(
        spec.description,
        taskId,
        new Set([...tasks.values()].map((s) => s.gen.slug ?? '').filter(Boolean)),
      );
      const entry: TaskEntry = {
        taskId,
        kind,
        lifecycle: agentLifecycle,
        // Only the background declaration is written: absent reads as blocking, so the common
        // row stays exactly what it was before the field existed.
        ...(spec.blocking === false ? { blocking: false } : {}),
        cwd,
        description: spec.description,
        ...(chainSessions ? { chainSessions } : {}),
        ...(childDelegates ? { subtree: { kind: 'unaccounted' as const } } : {}),
        // S14: the base this spawn composed the agent at. The revive reads exactly this, so a task
        // placed with `cwd:`/`worktree:` resumes the agent it was spawned with, not the reviver's.
        agentBase,
        ...(worktreeRecord ? { worktree: worktreeRecord } : {}),
        createdAt: Date.now(),
        retiredAt: null,
        gen: {
          paneId,
          slug,
          // S7: the placement is written with the task, so a revive lands where the pane did.
          spaceId: spawned.spaceId,
          tabId: spawned.tabId,
          tabName: spawned.tabName,
          sessionFile: null,
          launchCommand: [buildLaunchLine(argv)],
          startedAt: Date.now(),
          consumedAt: null,
          reportDelivered: null,
        },
      };
      // A spawn's acknowledgement is the whole answer: what follows happens off the caller's turn.
      // Spawn writes the record and the view, then answers (domain: spawn reads nothing).
      tasks.set(taskId, entry);
      panes.set(paneId, taskId);
      // Bookkeeping never fails a spawn, and with a directory for records it always has somewhere
      // to write: the id joins the view only when that write happened.
      const durable = h.writeRecord(entry);
      if (durable) h.appendView(taskId);
      // Keep the brief: an upstream failure is nobody's fault in the task, and `retry` re-sends this
      // text instead of making the master spend tokens writing it again.
      saveTaskPrompt(taskId, spec.prompt);
      const boot = (async (): Promise<void> => {
        // S14: the core's own status is the readiness gate, and the send's own result is delivery.
        // One budget for the whole boot (readiness + delivery retries): a retry may not restart a
        // clock the first attempt already spent, since a `send`/`retry` action waits on this boot.
        const deadline = Date.now() + readinessTimeoutMs;
        const ready = await waitReady(paneId, readinessTimeoutMs);
        if (!ready.ok) throw new BootFailure(ready.message, ready.keepPane, ready.turn);
        // The worker's `hresume` report lags right after spawn (its own Herdr extension writes it a
        // moment later), so the mtime fallback would otherwise adopt the newest PRE-EXISTING session in
        // cwd; only a file written after the terminal existed counts.
        entry.gen.sessionFile = await resolveSessionFile(paneId, cwd, undefined, { minMtimeMs: spawnedAt - 2_000 });
        h.writeRecord(entry);
        // M11: the first task goes through the core's own `send`, reserving the PTY keyboard channel
        // for the human; injection and injectTs must stay together or the spawn leaves a ghost row.
        // S22: the send's own result (or a turn that did not exist before it) is delivery, and a send
        // that left the text in the composer is submitted, never pasted again.
        const injectTs = Date.now();
        await deliverFirstTask(paneId, spec.prompt, {
          budgetMs: Math.max(0, deadline - Date.now()),
          statusAtReady: ready.status,
        });
        // S6: the report document is the settlement channel, and only an armed watch reads it. A
        // watch that could not arm is said out loud here, while the master can still act on it.
        if (!await armSettlementWatch(paneId, cwd, injectTs, spec.description)) {
          try {
            await h.notifySpawnFailed(formatWatchNotArmedNotice({ paneId, taskId, description: spec.description }));
          } catch { /* a missed notice must not break the session */ }
        }
        h.writeRecord(entry);
      })();
      h.boots.set(paneId, boot);
      void boot.catch(async (err: unknown) => {
        const reason = (err as Error)?.message ?? String(err);
        const keep = err instanceof BootFailure && err.keepPane;
        /** The child's own turn count when the boot gave up: a turn that ran is a fact, and the
         *  notice below must not describe such a child as one that never took its first message. */
        const turn = err instanceof BootFailure ? err.turn : null;
        /** Whether a watch took this pane: only a kept row arms one, and the notice says which. */
        let armed = false;
        // E2/E12: a child that took its task, answered and exited loses the probe race — the answer is
        // written, the pane is gone, and the delivery retry reads that as "never started". Judged
        // against its own report document it settled, so this spawn is not a failure: the settlement
        // watch reads the document and announces it as the settle it is, and nothing tells the master
        // to spawn again work whose report exists.
        if (await reportedSettlement(taskId, paneId, spawnedAt)) {
          armed = await armSettlementWatch(paneId, cwd, spawnedAt, spec.description);
          if (!armed) {
            try {
              await h.notifySpawnFailed(
                `Subagent "${spec.description}" (pane ${paneId}, task ${taskId}) settled before its start could be confirmed — its report is in the core — and no settlement watch could be armed for it, so the report will not arrive on its own: read it with action "output" (agentId ${paneId}). Do not spawn it again.`,
              );
            } catch { /* a missed notice must not break the session */ }
          }
          return;
        }
        // A pane that is gone leaves nothing behind: retire the terminal, drop the row and its record.
        // A pane that is alive is kept with its row, because the failure text tells the master to read
        // it, answer its dialog or retry — advice a kill would make impossible.
        if (!keep) {
          h.dropTask?.(taskId);
          tasks.delete(taskId);
          panes.delete(paneId);
          discardCheckout();
          try { await client.kill(paneId); } catch { /* already gone */ }
          try { await client.remove(paneId); } catch { /* core reaps finished terminals */ }
        } else {
          // A kept row has no settlement to come, and every reclaim path (the tab sweep, the pane
          // sweep, the checkout sweep) waits on `gen.consumedAt`, which only a settlement sets. The
          // poller is what sets it here: its silence budget is the watchdog that ends a worker which
          // never took its task, and it also owns the blocked-gate notice for a pane a person must
          // answer. Without it the pane, row, record and any checkout would live out the session.
          // A watch that cannot arm leaves no watchdog: the notice below must not promise one.
          armed = await armSettlementWatch(paneId, cwd, Date.now(), spec.description);
        }
        try {
          await h.notifySpawnFailed(formatBootFailureNotice({
            description: spec.description,
            paneId,
            taskId,
            reason,
            kept: keep,
            turn,
            armed,
          }));
        } catch { /* a missed notice must not break the session */ }
      }).finally(() => {
        if (h.boots.get(paneId) === boot) h.boots.delete(paneId);
      });
      return {
        content: [{
          type: 'text',
          text: `started subagent ${taskRef(entry.gen)} (task ${taskId}, ${agentLifecycle === 'one-shot' ? 'one-shot — reports once and exits' : 'persistent — stays until you retire it'})${worktreeRecord && worktreeOutcome ? ` ${checkoutAckLine(worktreeRecord, worktreeOutcome)}` : ''}.${durable ? '' : ' Its record could not be written, so after a restart it cannot be listed or retired.'} Your prompt is already its first message — do not resend it. Its result arrives as a settlement notice at your next turn boundary — do not sleep or poll for it.`,
        }],
        details: {
          paneId,
          taskId,
          agent: kind,
          ...(slug ? { slug } : {}),
          ...(worktreeRecord ? { worktree: worktreeRecord } : {}),
        },
      };
    } catch (err) {
      // A mid-spawn failure must remove the task and retire its terminal, or a ghost entry never settles.
      if (paneId) {
        h.dropTask?.(taskId);
        tasks.delete(taskId);
        panes.delete(paneId);
        discardCheckout();
        void (async () => {
          try { await client.kill(paneId); } catch { /* already gone */ }
          try { await client.remove(paneId); } catch { /* core reaps finished terminals */ }
        })();
      }
      return {
        content: [{
          type: 'text',
          text: formatSpawnFailure(spec.description, String((err as Error)?.message ?? err)),
        }],
        details: {},
      };
    }
  };
}
