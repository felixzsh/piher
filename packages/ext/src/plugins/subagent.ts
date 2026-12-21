/**
 * subagent — master-only plugin entry: tool registration, action dispatch, the resume / send / interrupt /
 * output / list actions, and port binding. Inbound deps arrive via `piher.subagent-deps`; the outbound
 * board `port.current` binds atomically.
 */
import { Context } from '@deepseek-ai/cordis';
import { Type } from 'typebox';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { cordisGet } from '../cordis-services.ts';
import { CORE_REQUIRED, type CoreClientLike, type CoreEnv, type TerminalInfo } from '../core-client.ts';
import { terminalControlFromClient, type TerminalControlPort } from '../terminal-runtime.ts';
import type { NoticeService } from '../notice-service.ts';
import {
  Semaphore,
  SUBAGENT_OUTPUT_SCHEMA,
  attachSubagentStructuredContent,
  buildAliveNotice,
  buildLaunchLine,
  entryScript,
  formatAgentCatalog,
  idParam,
  flattenToolParams,
  isAlive,
  newestPerTaskId,
  resolveTaskIdPrefix,
  taskIdResolutionError,
  tabNameForTask,
  withAdmission,
  type AliveProbe,
  type SubagentPort,
  type SubagentPortBox,
} from '../subagent-core.ts';
import {
  classifyForeignRow,
  describeTaskState,
  isActionable,
  type TaskStateText,
  isRetired,
  isSpent,
  subtreeCountsOf,
  taskForPane,
  taskRef,
  type ResolvedTaskEntry,
  type TaskEntry,
  type TaskObservation,
  type TaskRow,
} from '../task-row.ts';
import {
  deleteTaskRecord,
  listTaskRecords,
  readSpawns,
  readTaskRecord,
  recordSpawn,
  repoTasksDir,
  taskRecordPath,
  writeTaskRecord,
  writeTaskView,
} from '../task-store.ts';
import { platformPaths } from '../platform-paths.ts';
import { listAgentNames, agentLayers } from '../agent-loader.ts';
import { composeForAgent, deriveLevelCeiling, spawnAgentEnv } from '../manifest-compose.ts';
import type { RuntimePolicy } from '../runtime-policy.ts';
import { runtimePolicy } from '../runtime-policy.ts';
import { createSpawnSerializer } from '../spawn-queue.ts';
import type { Lifecycle } from '../agent-manifest.ts';
import { agentBaseFromEnv } from '../agent-loader.ts';
import { LEVEL_CEILING_ENV, levelCeilingEnv, planLevelCeilingSetting } from '../index-runtime.ts';
import { parseRuntimeManifest, type RuntimeAgentManifest } from '../tool-gate.ts';
import { toolError, ToolError } from '../tool-error.ts';
import { readTaskPrompt } from '../prompt-store.ts';
import { bareSessionId, resolveSessionFileValue } from '../session-tail.ts';
import { mainWorktreeRoot } from '../storage-layout.ts';
import type { SettlementCard } from '../settlement-card.ts';
import { DELEGATION_ENV, childDelegation, levelOf, parseDelegationContext } from '../delegation-core.ts';
import { delegateEnv } from '../index-runtime.ts';
import { createGitIo, createSpawnAction, createSpawner } from '../subagent-spawn.ts';
import { HerdrApp, createCheckoutIo } from '../worktree-io.ts';
import {
  interruptSubtree,
  reapSubtree,
  recoverOrphanedSettlements,
  restoreTasks,
  retirePane,
  seedForkView,
  type OrphanSettlement,
} from '../subagent-lifecycle.ts';
import {
  missingCheckoutText,
  closeCheckoutSpace,
  releaseCheckout,
  releasedCheckoutLine,
  checkoutSpaceId,
  type CheckoutIo,
  type CheckoutSpace,
} from '../worktree.ts';
import { createPoller, replaySettlements, type PollerHost } from '../subagent-poller.ts';
import { openSettlementLedger, planOwedBodies, settlementLedgerPath, type OwedBody, type SettlementLedger } from '../settlement-ledger.ts';
import { collectRosterTasks, planCompactRoster } from '../compact-roster.ts';
import { awaitCommandPickup, commandDocumentOverflow, steerCommand, writeCommandDocument, type CommandPickup } from '../command-documents.ts';
import { MAX_DOCUMENT_BYTES, commandDocName, readReportDocument, type ReportDocumentRead } from '../report-documents.ts';
import { createSessionIo, executeSubagentOutput, type SessionReport, type SubagentOutputCursor } from '../subagent-session.ts';
import type { AppSpaces, AppWorkspaces } from '../space-placement.ts';
import type { NoticeRow, NoticeWakeInfo } from '../index-notices.ts';
import { formatAge, type WorkerWidgetRow } from '../tree-view.ts';

type ToolParams = Record<string, unknown> | undefined;

/** S17: what `interrupt` says when it could not read the subtree it is meant to reach. Stated rather
 *  than passed over: a level whose workers were never enumerated must not read as a tree that is
 *  already quiet. */
const SUBTREE_UNREACHED =
  ' Its subtree could not be enumerated, so the workers below it were not reached.';

export interface SubagentDeps {
  client: CoreClientLike;
  /** The terminal service control port (S2/S17); absent builds one over the client. */
  terminal?: TerminalControlPort;
  /** The shared notice service (S18); absent keeps the isolated-mount notice fallback. */
  notice?: NoticeService;
  env: CoreEnv | null;
  /** Extension entry (index.ts) path — launchLine `-e`. */
  extPath: string;
  /** Master tree root (scope mount). */
  sessionRoot: Context;
  port: SubagentPortBox;
  getSessionId: () => string;
  /** This session's transcript path, for piher's per-session state root; null when it has none. */
  getSessionFile?: () => string | null;
  /** S8: the base agent names resolve against at this process (what a spawn hands its child). Absent means the process's own `PIHER_AGENT_BASE`, then its cwd. */
  getAgentBase?: () => string;
  /** S4: this process's own composed manifest — where a spawn reads the right to delegate. Live, so a
   *  mid-session switch is answered by the agent it switched into. Absent means the env-carried one. */
  getSelfManifest?: () => RuntimeAgentManifest | null;
  /** S6: the level ceiling this process enforces, resolved per spawn from `level` (mine) — absent means
   *  the one its environment carries, else the one its own declaration measures. */
  getLevelCeiling?: (level: number) => number | null;
  /** Repository the restore reads task records from; the session's own checkout (default: cwd). */
  getCwd?: () => string;
  /** Test seam: tasks the session starts out holding, as a restore would have seeded them. */
  initialTasks?: TaskEntry[];
  /** Settlement notice injector from index: buffer while busy, flush at turn_end. `onAccepted` fires
   *  only when pi took the message — the one moment a settlement may be recorded as delivered. */
  deliverNotice?: (
    content: string,
    paneId?: string,
    card?: SettlementCard | null,
    onAccepted?: () => void,
    row?: NoticeRow,
    wake?: NoticeWakeInfo,
  ) => Promise<void>;
  /** Test seam for the budgets the loop reads, so a suite never waits out a production default. */
  policy?: Partial<RuntimePolicy>;
  /** Test seam for the checkout piher may create and the app space that shows it (S71). */
  checkoutIo?: CheckoutIo;
  checkoutSpace?: CheckoutSpace;
  /** Test seam for the app's own space list, the only authority on where a `cwd` belongs (S2/S6). */
  appSpaces?: AppSpaces;
  /** Test seam for the app's workspaces: the tie between two spaces that own one directory (S2). */
  appWorkspaces?: AppWorkspaces;
}

/** Sent with every request: what a call needs. Details live in SUBAGENT_MANUAL (`action: "help"`). */
const SUBAGENT_DESCRIPTION = [
  'Delegate to a subagent: a separate pi session in its own herdr pane (own context — it does NOT see this conversation; a human can talk to it there).',
  'Actions (default spawn): spawn | send | output | list | interrupt | resume | suspend | retire | help.',
  'spawn: `prompt` is the COMPLETE task — it is all the worker gets; `description` labels the pane. Up to 4 run in parallel, placed by `cwd` or `worktree` (a name piher creates, with its branch).',
  'spawn returns at once: the result arrives as a settlement notice at your turn boundary — never sleep/poll. Wake at the last blocking settlement; `blocking:false` stores silently unless it blocks/fails.',
  'spawn: a new task from `prompt`, or from the brief already stored for `taskId` — the recovery when a spawn never got going, so the master never retypes a long brief. send: follow-up steered between tool calls; a task with no pane revives first. output: report when finished, lines while it runs — normally unneeded. resume: revive an unfinished task by taskId, continuing its session. list: yours plus other sessions\' live ones, marked.',
  'help: the manual.',
].join(' ');

/** Returned by `action: "help"`: the reference text kept out of the per-request description. */
const SUBAGENT_MANUAL = [
  'subagent manual — `help` returns this: what a call needs beyond the description.',
  '',
  'spawn — an independent worker on this workspace; its result arrives as a settlement notice, so return at once. `prompt` is the whole task (the worker does not see this conversation): paths, acceptance criteria, what to report. Every spawn mints a `taskId`. `description` labels the pane. No pane by default; `tab` joins or creates one. `cwd` or `worktree` (a name piher creates, with its branch) places it, never both. `blocking:false` = background, stored silently.',
  '',
  'agent + allowed_tools — the list below: workspace `.piher/agents/`, then the user directory, then builtin. `allowed_tools` adds on top; agent denies win. Unknown names stay labels; the agent manifest is fixed.',
  '',
  'durability — one record per task under the agent dir (`<agentDir>/piher/repos/<repo>/tasks/<taskId>.json`, never inside the repository), the append-only settlement ledger beside it, and this session\'s view at `<sessionDir>/piher/<sessionId>/tasks.json`. Liveness is observed, never stored; spawn, settle and retire write it.',
  '',
  'list — every actionable task: `<slug>@<paneId> [<state> <age>] (<kind> · <lifecycle>) <description>`. States: `running`, `idle`, `no report`, `no pane`; age is how long the state has held. Another session\'s live task is marked `[otra sesión]`; grandchildren list under their own parent; gone panes and retired or spent rows never print.',
  '',
  'output — `agentId`; state plus finalized report or latest lines (`max_chars`; whole pane with `full: true`). Normally unneeded: the notice carries the words, and a body it could not carry arrives in the next delivery by itself.',
  '',
  'send — `agentId` + `message`: steered into a working worker at its next tool gap. A task whose pane is gone revives first, then takes the text. A retired or spent task is refused; `Message sent` means it was applied.',
  '',
  'retire — `agentId`; reclaims a finished worker: pane and tab go, the record keeps the decision, retire is final. A turn in flight is refused — interrupt first. One-shots reclaim automatically; a `worktree` checkout goes too (dirty refused, branch survives). Another session\'s task retires the same way.',
  '',
  'suspend — `agentId`; closes only the pane and process of an idle persistent worker (report consumed, no turn in flight, no live descendants), freeing RAM while keeping the task and session; `resume` or `send` brings it back.',
  '',
  'spawn — `prompt` + `description`, `cwd` or `worktree`, `agent`, `allowed_tools`, `tab`. Or `taskId` instead of `prompt`: the same brief, agent and checkout as that task, as a new task — what a spawn that failed to get going needs.',
  '',
  'resume — `taskId`; the inverse of suspend: revives an unfinished task in a new generation, reusing a live pane of the same session, never the master\'s own. A turn in flight is not resumed — use send or output. Retired tasks are refused, as is another session\'s; a missing transcript names its path, with `retry` as the way out.',
].join('\n');

const SUBAGENT_CONCURRENCY = 4;

/** Per-task memory of the current state word and when it began; `list` prints `<state> <age>`. */
const stateSpans = new Map<string, { state: TaskStateText; since: number }>();

function stateSpanFor(
  row: Pick<TaskRow, 'taskId' | 'gen'>,
  state: TaskStateText,
  now: number,
): { state: TaskStateText; since: number } {
  const prev = stateSpans.get(row.taskId);
  if (prev && prev.state === state) return prev;
  // An idle row has a durable start: when its report was accepted. Every other state is only
  // known from when it was observed, so its span starts at first sight of it.
  const since = state === 'idle' && row.gen.consumedAt !== null ? row.gen.consumedAt : now;
  const next = { state, since };
  stateSpans.set(row.taskId, next);
  return next;
}

/**
 * S14: what a revive must know about the task's agent, re-derived from the stored agent at the base
 * the SPAWN used — never from the launch, and never from this process's own cwd or environment (the
 * child inherits them). `agentBase` comes from the task row for exactly this reason: a task placed
 * with `cwd:`/`worktree:` was composed at the spawner's base, and re-resolving anywhere else could
 * hand the revived pane a different manifest, lifetime and `delegate` than the worker was spawned
 * with.
 *
 * An agent nobody can read is REFUSED here rather than degraded: reviving a delegating pane as a
 * worker would leave a live subtree behind a manifest that hides the tool that reaches it (S2,
 * S13).
 */
function reviveIdentity(kind: string, recordedBase: string | undefined): {
  agent: string;
  lifecycle: Lifecycle;
  delegate: boolean;
  model: string | null;
  thinking: string | null;
  env: Record<string, string>;
} {
  // A "task" pane was spawned with no agent of its own: the same substitution the spawn made.
  const agent = kind === 'task' ? 'worker-default' : kind;
  // A row written before the base was recorded has only the process's own: name it, do not pretend
  // it.
  const baseDir = recordedBase ?? agentBaseFromEnv();
  try {
    const composed = composeForAgent(agent, [], { loadAgentOpts: { baseDir } });
    const model = typeof composed.agent.model === 'string' && composed.agent.model.trim()
      ? composed.agent.model.trim() : null;
    const thinking = typeof composed.agent.thinking === 'string' && composed.agent.thinking.trim()
      ? composed.agent.thinking.trim() : null;
    return {
      agent,
      lifecycle: composed.agent.lifecycle === 'one-shot' ? 'one-shot' : 'persistent',
      delegate: composed.agent.manifest.delegate !== undefined,
      model,
      thinking,
      env: spawnAgentEnv(composed, baseDir),
    };
  } catch (err) {
    // The files it searched, exactly as the loader searched them: the recovery is to fix the one
    // that holds the mistake and resume again. Re-spawning the same agent name would fail for the
    // same cause.
    const files = agentLayers({ baseDir }).map((layer) => join(layer.dir, `${agent}.json`));
    throw new ToolError(
      `cannot revive this task: its agent "${agent}" could not be read — ${(err as Error).message}. `
      + `Fix ${files.join(' or ')}, then resume this task again. A reviving pane never quietly `
      + 'becomes a different agent than the worker was spawned with.',
    );
  }
}

function defaultAgentSessionsDir(): string {
  const base = process.env.PI_CODING_AGENT_DIR || platformPaths.agentDataDir;
  return join(base, 'sessions');
}

/** The outcomes a `send` reports in its result: `unread` is a refusal, never a message. */
type ReportedPickup = Exclude<CommandPickup, { kind: 'unread' }>;

/**
 * What a `send` says it achieved (spec S15). `Message sent to subagent <ref>.` is the contract's
 * wording for a delivered steer, so it is used only when the worker cleared the document one version
 * after the write; every other outcome says what is actually known. Nothing here claims a steer was
 * *not* applied — no read of the document can establish that (spec S7 forbids delivering the same
 * steer twice, so an unprovable claim must not invite a resend). `unread` never gets here: it is a
 * refusal (`unreadCommandText`).
 */
function steerResultText(ref: string, paneId: string, commandId: string, pickup: ReportedPickup): string {
  if (pickup.kind === 'applied') return `Message sent to subagent ${ref}.`;
  const document = `piher.cmd.${paneId}`;
  if (pickup.kind === 'unsettled') {
    // The worker's own log records the same event: it applied the command and its clear lost to a
    // newer write. The document cannot separate that from our write being overwritten unread.
    return `Message written for subagent ${ref} as command ${commandId} in ${document}, but another `
      + 'write took the document before its fate was known: whether the worker applied it cannot be '
      + 'told — it may have been applied and left behind when a newer command arrived. Check with '
      + 'action "output" before resending.';
  }
  return `Message written for subagent ${ref} as command ${commandId} in ${document}, but delivery is unconfirmed: ${pickup.reason}. Check with action "output" before resending.`;
}

/**
 * The non-refusal reading of an unread command, for the operator who set the pickup budget to 0
 * (`PIHER_COMMAND_PICKUP_MS`): the send reported the write alone, exactly as the knob documents.
 */
function writtenOnlyText(ref: string, paneId: string, commandId: string): string {
  return `Message written for subagent ${ref} as command ${commandId} in piher.cmd.${paneId}: the core `
    + 'holds it (PIHER_COMMAND_PICKUP_MS=0 does not wait for the worker to read it). Check with action '
    + '"output" before resending.';
}

/**
 * The refusal for a command nothing confirmed reading (spec S16 keeps the diagnosis this replaces):
 * a live pane whose extension host is not watching. Three things leave this trace and none of them
 * can be told apart from the document: the host is not running; it read the command and its clear
 * lost; or its document watch is reconnecting and will read it within seconds (a core restart). The
 * write landed, so nothing is lost — but nothing is confirmed delivered either, and a master that
 * called that delivered would wait for a turn that may never start.
 *
 * `revived` says this very call brought the pane up: a worker that just booted is not a dead channel,
 * and the row is already watched (`send` re-arms it when it revives), so its answer arrives by
 * itself. Naming `resume` is someone else's advice — it only works in the task's own workspace, and
 * the task's record lives in the child's repository.
 */
function unreadCommandText(paneId: string, taskId: string, command: string, budgetMs: number, revived = false): string {
  const tail = revived
    ? 'The pane was just revived by this call, so this is its boot, not a dead channel: the command '
      + 'stays in the core and the worker applies it once its extension host is up. Its row is '
      + 'watched, so the report arrives by itself — check action "output" before resending.'
    : 'Nothing is confirmed delivered and the command stays in the core, so a worker that comes back '
      + 'applies it — check action "output" before resending, or raise PIHER_COMMAND_PICKUP_MS if the '
      + 'core is just slow.';
  const state = revived ? 'booting' : 'alive';
  return `Error: subagent pane ${paneId} is ${state} and its message channel did not confirm the write `
    + `(${command} was not read within ${budgetMs} ms): the worker's extension host is not up yet; or `
    + 'it read the command and could not clear it; or its document watch is reconnecting and will read '
    + `it within seconds. ${tail} action "retire" ends the row ${taskId}.`;
}

/** The `resume` refusal for a task with no session anywhere: it names the three places the session
 *  could still be and says only what each read established. A clause is never asserted on a read that
 *  did not happen — when the core never answered, the whole refusal says that instead (the second
 *  shape below), and every other clause is the fact one read returned. */
function noSessionText(input: {
  taskId: string;
  paneId: string;
  address: ReportDocumentRead;
  report: SessionReport;
}): string {
  if (input.report.kind === 'unavailable' || input.address.kind === 'unavailable') {
    return `Error: task ${input.taskId} cannot be checked for a session right now: the core did not `
      + `answer for its terminal ${input.paneId || '(none)'} or its settlement document, so no session `
      + 'could be read. Try action "resume" again once the core answers.';
  }
  const terminal = input.paneId === ''
    ? 'it has no terminal left'
    : input.report.kind === 'gone'
      ? 'its core terminal is gone'
      : input.report.kind === 'not-ours'
        ? `its core terminal ${input.paneId} is not its own (${input.report.why})`
        : input.report.kind === 'unestablished'
          ? `its core terminal ${input.paneId} cannot be attributed (${input.report.why}); `
            + 'its own report was never read'
          : 'its core terminal reports no session';
  const document = input.address.kind === 'read'
    ? (input.address.value.taskId === input.taskId
      ? 'its settlement document reported no session'
      : 'the settlement document at its address belongs to another task')
    : input.address.kind === 'not-a-report'
      ? 'the document at its address is not a report piher can read'
      : 'it has no settlement document';
  return `Error: task ${input.taskId} has no session to resume: ${terminal}, ${document}, and its `
    + 'record carries none — reviving it would start a fresh conversation. Use action "spawn" for new '
    + `work, or spawn with taskId ${input.taskId} to start a new task from the same brief.`;
}

/** The `resume` refusal for a session that was named but cannot be opened: the value the document or the
 *  label reported, resolved to the path it should be, and `spawn` + `taskId` as the way out. */
function goneTranscriptText(taskId: string, path: string): string {
  return `Error: task ${taskId} cannot be resumed: its transcript ${path} is gone, and reviving it would `
    + `start a fresh conversation that knows nothing of the task. Spawn with taskId ${taskId} to start a `
    + 'new task from the same brief, or action "spawn" for new work.';
}

/** The transcript a reported session names, when this machine can read it: a bare session id is resolved
 *  through pi's own session directories, and only an existing `.jsonl` counts — the same rule the record
 *  guard applies (`applyReportedSessionFile`), so a resume never claims a restore it cannot perform. */
function usableTranscript(value: string, cwd: string): string | null {
  const file = resolveSessionFileValue(cwd, defaultAgentSessionsDir(), value) ?? value;
  return /\.jsonl$/i.test(file) && existsSync(file) ? file : null;
}

/** Where the transcript for a reported session should be: the resolved path when pi's directories know
 *  the id, else the value itself (what the refusal names). */
function expectedTranscript(value: string, cwd: string): string {
  return resolveSessionFileValue(cwd, defaultAgentSessionsDir(), value) ?? value;
}

export default function subagentPlugin(ctx: Context): void {
  const surface = cordisGet(ctx, 'piher.surface');
  const d = cordisGet(ctx, 'piher.subagent-deps');
  const { client, env, sessionRoot, port } = d;
  const pi = surface.raw as {
    appendEntry?: (customType: string, data: unknown) => void;
    /** Fire-and-forget in pi: the method returns void, not a promise. */
    sendUserMessage?: (content: string, opts?: { deliverAs?: string }) => void;
  };
  const scoped = surface.forModule(import.meta.url);

  /** S8/S4: what a spawn reads from THIS process — the base every agent name resolves against, and the
   *  composed manifest that carries the right to delegate. Both are read per call, so a mid-session
   *  switch is answered by the agent the process switched into. */
  const selfAgentBase = (): string => d.getAgentBase?.() ?? agentBaseFromEnv();
  const selfManifest = (): RuntimeAgentManifest | null => d.getSelfManifest
    ? d.getSelfManifest()
    : parseRuntimeManifest(process.env.PIHER_AGENT_MANIFEST);
  /**
   * S6: what the declaration this process holds measures from `level` down, over the files a spawn
   * would read at this base. Resolved per call, never at boot: an agent file edited mid-session, or a
   * switch that moved the manifest, moves the bound with it (S4/S8).
   */
  const deriveOwnCeiling = (level: number): number | null =>
    deriveLevelCeiling({ agent: selfManifest(), level, baseDir: selfAgentBase() });

  /** The ceiling for a spawn made from `level` down, or the refusal an invalid knob owes. */
  const spawnCeiling = (level: number): { ceiling: number | null } | { refusal: string } => planLevelCeilingSetting({
    raw: process.env[LEVEL_CEILING_ENV],
    derived: () => (d.getLevelCeiling ? d.getLevelCeiling(level) : deriveOwnCeiling(level)),
  });

  /** Every launchable agent manifest, read at call time: workspace agents change without restarting pi.
   *  S8: at the process's own base, so `help` lists the same catalog a spawn composes from. S5: through
   *  the same composition a spawn uses, so an agent whose graph is refused is listed as invalid here
   *  instead of being advertised until the spawn that names it fails. */
  function agentCatalog(agentBase: string): string {
    const manifests = listAgentNames(agentBase, undefined).map((name) => {
      try {
        const { agent } = composeForAgent(name, [], { loadAgentOpts: { baseDir: agentBase } });
        return {
          name,
          description: agent.description ?? null,
          tools: agent.manifest.tools,
          lifecycle: agent.lifecycle === 'one-shot' ? ('one-shot' as const) : ('persistent' as const),
        };
      } catch (err) {
        return { name, invalid: (err as Error).message.split('\n')[0] ?? 'invalid manifest' };
      }
    });
    return formatAgentCatalog(manifests);
  }

  const runtime = { nodePath: process.execPath, cliPath: entryScript(process.argv[1], existsSync), extPath: d.extPath };
  const subSemaphore = new Semaphore(SUBAGENT_CONCURRENCY);
  /* Tasks this session owns, keyed by taskId: a task outlives its pane (S1). */
  const tasks = new Map<string, TaskEntry>();
  /* Pane→task index: the pane id is part of the generation, so calls arriving by pane id
   * resolve through the task. A revive re-keys it; the task map is never re-keyed. */
  const panes = new Map<string, string>();
  /* In-memory session view: the task ids this session delegated, in order (S4). Spawn appends;
   * without a transcript path it stays in memory only (S25). */
  const viewIds: string[] = [];
  /** Every session id this PROCESS has run under (S9). A resume or a branch switch inside one
   *  process re-derives the live id while the `chainSessions` a row carries were frozen at spawn, so
   *  a listing that compared against the live id alone would hand this process's own subtree to the
   *  "another session" case after a switch. The set only grows: a row of an earlier run stays mine.
   *  A RESTARTED process starts empty, and honestly treats the previous run's rows as another
   *  session's work — they are that session's view and ledger, shown as `[otra sesión]` while live. */
  const ownSessions = new Set<string>();
  function noteOwnSession(): void {
    const id = bareSessionId(d.getSessionId());
    if (id !== '') ownSessions.add(id);
  }
  /* Observation cache: the last liveness core reported per task. It feeds only the state text
   *  surfaces print; an action never reads it to decide (S26). */
  const observations = new Map<string, TaskObservation>();
  /** Panes this session suspended on purpose: their watched exit is not an unexpected death. */
  const suspendedPanes = new Set<string>();

  /** Record one probe result for the state text. Stale entries mislabel, never authorize (S26). */
  function noteObservation(taskId: string, probe: AliveProbe): void {
    const obs: TaskObservation = {
      paneExists: probe.paneExists,
      agentStatus: probe.agentStatus,
      lastActivityMs: probe.lastActivityMs,
      at: Date.now(),
    };
    observations.set(taskId, obs);
    const entry = tasks.get(taskId);
    if (entry) stateSpanFor(entry, describeTaskState(entry, obs), obs.at);
  }
  const outputCursors = new Map<string, SubagentOutputCursor>();
  /** Read counters shown in `subagent output` headers (one monotonic number per worker). */
  const outputRevisions = new Map<string, number>();
  /** Pane id → its in-flight boot (readiness, first task); a follow-up waits for it. */
  const boots = new Map<string, Promise<void>>();

  /**
   * The session's settlement ledger (E1): one append-only file beside the task records it explains,
   * opened at mount from the session's checkout and re-pointed when a start or a checkpoint names a
   * different repository. Without a repository there is nowhere durable to write, so it stays in
   * memory and the session behaves exactly as it did before the ledger.
   */
  const ledger: SettlementLedger = d.notice?.ledger ?? openSettlementLedger({
    file: settlementLedgerPath(d.getCwd?.() ?? process.cwd(), d.getSessionId()),
  });
  const control = d.terminal ?? terminalControlFromClient(client);
  /** Point the ledger at the workspace the session actually restored in (a checkpoint may have
   *  moved it). A directory in no repository keeps its records under the agent dir, so the facts
   *  survive there too; no file at all means the session has no id to name one. */
  function ledgerFor(cwd: string): SettlementLedger {
    if (d.notice) {
      d.notice.repoint(cwd);
      return d.notice.ledger;
    }
    const file = settlementLedgerPath(cwd, d.getSessionId());
    ledger.repoint(file);
    return ledger;
  }

  /** Write one task record: the task, its current generation and its decision. False when the
   *  spawn sits outside a git repository, where no record can exist. */
  function writeRecord(entry: TaskEntry): boolean {
    const ok = writeTaskRecord(entry.cwd, entry);
    // D: the pointer that outlasts this session. A master that dies before its worker reports leaves
    // a record in the child's repository that no view names any more; this index is what the next
    // session in the same workspace reads to find it. Best effort, like the record itself.
    const master = d.getCwd?.() ?? process.cwd();
    if (ok) {
      recordSpawn(master, entry.taskId, {
        master,
        cwd: entry.cwd,
        paneId: entry.gen.paneId,
        description: entry.description,
        at: entry.gen.startedAt || Date.now(),
      });
    }
    return ok;
  }

  /**
   * S15: every child this session delegated, for its own settlement's accounting — the same set
   * before and after a restart. Memory holds the live rows; a row this process retired, and every
   * row of a previous run, lives only as a record (a restore deliberately drops retired rows), so
   * reading the board alone would make one level report 2 children before a restart and 1 after it.
   * The view names the ids this session delegated, which also keeps another session's rows out of
   * the count: they live in the same directory, one tasks directory per repository (S16).
   */
  function ownSubtreeRows(): TaskRow[] {
    const rows: TaskRow[] = [...tasks.values()];
    const cwd = d.getCwd?.() ?? process.cwd();
    for (const taskId of viewIds) {
      if (tasks.has(taskId)) continue;
      const row = readTaskRecord(cwd, taskId);
      if (row) rows.push(row);
    }
    return rows;
  }

  /** Write the retire decision onto the freshest record: the rename is atomic against a torn
   *  file, not against a lost field, so a concurrent report delivery from the owning session
   *  is merged in, never dropped by flushing a snapshot read earlier in the call. */
  function writeRetireRecord(cwd: string, entry: TaskEntry): void {
    const at = Date.now();
    entry.retiredAt = at;
    const fresh = readTaskRecord(cwd, entry.taskId);
    if (!fresh) {
      writeTaskRecord(cwd, entry);
      return;
    }
    fresh.retiredAt = at;
    writeTaskRecord(cwd, fresh);
    // Keep memory truthful: the record may carry a delivery this session had not seen.
    if (fresh.gen.consumedAt !== null) entry.gen.consumedAt = fresh.gen.consumedAt;
    if (fresh.gen.reportDelivered !== null) entry.gen.reportDelivered = fresh.gen.reportDelivered;
    adoptSettlementFacts(entry, fresh);
  }

  /** The disk is the authority (S24): adopt durable decisions another session may have written
   *  since this row was read. Facts only move toward final — retiredAt, consumedAt and the
   *  delivered fingerprint are set, never cleared — so a refresh can never revive a task. */
  function refreshFromRecord(entry: TaskEntry): void {
    const row = readTaskRecord(entry.cwd, entry.taskId);
    if (!row) return;
    if (row.retiredAt !== null) entry.retiredAt = row.retiredAt;
    if (row.gen.consumedAt !== null) entry.gen.consumedAt = row.gen.consumedAt;
    if (row.gen.reportDelivered !== null) entry.gen.reportDelivered = row.gen.reportDelivered;
    adoptSettlementFacts(entry, row);
  }

  /** S15: the two facts a delivery adds to a row — how it ended and what the child stated about
   *  its subtree. They move with `consumedAt`, never against it, so a refresh can only make the
   *  parent's accounting more true than it was. */
  function adoptSettlementFacts(entry: TaskEntry, row: TaskRow): void {
    if (row.gen.outcome) entry.gen.outcome = row.gen.outcome;
    // Never downgrade: a counted account is numbers, `unaccounted` is their absence, so a record
    // read mid-delivery cannot erase what this session already verified.
    if (row.subtree && (row.subtree.kind === 'counted' || !entry.subtree)) {
      entry.subtree = row.subtree;
    }
  }

  /** A spawn appends its id to the view; every other operation touches one record. */
  function appendView(taskId: string): void {
    if (!viewIds.includes(taskId)) viewIds.push(taskId);
    writeTaskView(d.getSessionFile?.() ?? null, viewIds);
  }

  /** A spawn that never started leaves no record and no view id behind. */
  function dropTask(taskId: string): void {
    const entry = tasks.get(taskId);
    if (entry) {
      deleteTaskRecord(entry.cwd, taskId);
      suspendedPanes.delete(entry.gen.paneId);
    }
    observations.delete(taskId);
    stateSpans.delete(taskId);
    const at = viewIds.indexOf(taskId);
    if (at >= 0) {
      viewIds.splice(at, 1);
      writeTaskView(d.getSessionFile?.() ?? null, viewIds);
    }
  }

  const board = {
    client,
    tasks,
    panes,
    restoreCwd: () => d.getCwd?.() ?? process.cwd(),
    sessionFile: () => d.getSessionFile?.() ?? null,
    viewIds,
  };

  // Test seam: the session starts out holding these tasks, the way a restore would have seeded them.
  for (const seed of d.initialTasks ?? []) {
    tasks.set(seed.taskId, seed);
    if (seed.gen.paneId) panes.set(seed.gen.paneId, seed.taskId);
    if (!viewIds.includes(seed.taskId)) viewIds.push(seed.taskId);
  }
  const git = createGitIo();
  const checkout = d.checkoutIo ?? createCheckoutIo();
  // One adapter for the window: the space list a placement joins, and the close a checkout's space
  // ends with. Both are the app's, and both are best effort (S6).
  const app = new HerdrApp();
  const checkoutSpace = d.checkoutSpace ?? app;
  const appSpaces = d.appSpaces ?? app;
  const appWorkspaces = d.appWorkspaces ?? app;

  /** True while another row of this session still works in the checkout at `path`. The app space is
   *  the checkout's, not the worker's: a reviewer and the worker it reads share one, and closing it
   *  under the survivor takes its tab away while the worker keeps running in it. */
  function checkoutInUseByAnother(entry: TaskEntry, path: string): boolean {
    for (const other of tasks.values()) {
      if (other === entry || isRetired(other)) continue;
      if (other.worktree?.path === path) return true;
    }
    return false;
  }

  /** S54/S71: an agent-declared one-shot reclaims its pane and the checkout its spawn created. */
  function reclaim(entry: TaskEntry): void {
    void (async () => {
      if (entry.worktree) {
        // A one-shot closes its window, never its checkout: the master decides whether to merge, and
        // the working tree is what it reviews. Removing it here would leave only the branch behind.
        const record = entry.worktree;
        // A checkout can host more than one worker (a reviewer reading its worker's tree), so the
        // space goes only with the last row that works in it — never under a live sibling.
        if (!checkoutInUseByAnother(entry, record.path)) {
          await closeCheckoutSpace(checkoutSpace, record).catch(() => null);
        }
        writeRecord(entry);
      }
      await retirePane(control, entry.gen.paneId);
    })();
  }

  /**
   * E8b: who is still alive and unsettled, as the two durable sources say it — the session's task
   *  records and the ledger's unread settlements. Reading them here is the whole point: a compaction
   *  has just replaced the conversation, so nothing may be reconstructed from what the master
   *  remembers.
   */
  function buildCompactRoster(): string {
    const live = [...tasks.values()]
      .filter((entry) => isActionable(entry) && entry.gen.consumedAt === null)
      .map((entry) => ({
        taskId: entry.taskId,
        paneId: entry.gen.paneId,
        description: entry.description,
        startedAt: entry.gen.startedAt,
      }));
    return planCompactRoster(collectRosterTasks({
      live,
      events: ledger.events(),
      deliveredSeq: ledger.deliveredSeq(),
      now: Date.now(),
    }));
  }

  /** A row observed without a pane cannot settle or report on its own; the watch that announces its
   *  death/report owns the wake. It must never hold a barrier or read as a running worker. */
  const observedDead = (taskId: string): boolean => observations.get(taskId)?.paneExists === false;

  const boundPort: SubagentPort = {
    listRunningSubs() {
      // The widget shows the tasks still awaiting a report. The state text comes from the last
      // observation, defaulting to the zero-observation base a fresh spawn shares (S26).
      return [...tasks.values()]
        .filter((s) => isActionable(s) && s.gen.consumedAt === null && !observedDead(s.taskId))
        .map((s): WorkerWidgetRow => ({
          paneId: s.gen.paneId,
          slug: s.gen.slug,
          agent: s.kind,
          state: describeTaskState(s, observations.get(s.taskId)),
          startedAt: s.createdAt,
          description: s.description,
        }));
    },
    pendingWakeCounts(excludePanes) {
      let barrierPending = 0;
      let totalPending = 0;
      for (const s of tasks.values()) {
        if (!isActionable(s) || s.gen.consumedAt !== null) continue;
        if (excludePanes.has(s.gen.paneId) || observedDead(s.taskId)) continue;
        totalPending += 1;
        if (s.blocking !== false) barrierPending += 1;
      }
      return { barrierPending, totalPending };
    },
    // The notice buffer lives in index.ts, this session's ledger lives here: one delivery that pi
    // took as a single message is recorded as one cursor step through this seam (E1).
    openDeliveryBatch: () => ledger.openBatch(),
    // S15: the numbers this level states in its own settlement, from the rows it holds. This port
    // is bound by the master mount alone (a worker never loads this plugin, S13), so a settlement
    // that passes through here belongs to a process that may delegate — and one that spawned
    // nothing says so with zeroes its parent can read.
    ownSubtreeCounts: () => subtreeCountsOf(ownSubtreeRows()),
    // E14: what still owes the master a body, oldest first. A report the core no longer holds is
    // stated as such instead of staying owed forever: the fact is already in the ledger, and a debt
    // that can never be paid would wedge the cursor behind it for the rest of the session.
    owedBodies: async () => {
      const owed = planOwedBodies({ events: ledger.events(), bodySeq: ledger.bodiesDeliveredSeq() });
      const out: OwedBody[] = [];
      for (const fact of owed) {
        const read = await readReportDocument(client, fact.pane);
        out.push({
          seq: fact.seq,
          id: fact.pane,
          text: read.kind === 'read'
            ? read.value.text ?? `${fact.pane} · its report carried no text`
            : `${fact.pane} · its report is no longer in the core (${read.kind})`,
        });
      }
      return out;
    },
    markBodiesDelivered: (seq) => ledger.markBodiesDelivered(seq),
    // S30: what the ledger holds and the master never read, re-announced when the session is idle.
    reconcileSettlements: () => reconcileSettlements(),
    // E8b: the state a compaction re-states, from the ledger and the records — never from what the
    // conversation said before the summary replaced it.
    compactRoster: () => buildCompactRoster(),
  };
  port.current = boundPort;
  ctx.effect(() => () => {
    if (port.current === boundPort) port.current = null;
  }, 'subagent-port');

  const injectNotice = (
    content: string,
    paneId?: string,
    card?: SettlementCard | null,
    onAccepted?: () => void,
    row?: NoticeRow,
    wake?: NoticeWakeInfo,
  ): Promise<void> => {
    if (d.deliverNotice) return d.deliverNotice(content, paneId, card, onAccepted, row, wake);
    // No notice buffer in this host: hand the notice to pi directly. The delivery is claimed only
    // when a message method actually took it — the same answer `sendSettlementNotice` gives, and for
    // the same reason: `onAccepted` writes the row's `consumedAt` and the ledger cursor, so claiming
    // one where nothing was sent would hide the settlement from every later replay for good.
    if (typeof pi.sendUserMessage !== 'function') return Promise.resolve();
    pi.sendUserMessage(content, { deliverAs: 'followUp' });
    onAccepted?.();
    return Promise.resolve();
  };

  const session = createSessionIo({
    client,
    terminal: control,
    getSessionId: d.getSessionId,
    sessionsDir: defaultAgentSessionsDir,
    getTaskIdForPane: (paneId: string) => panes.get(paneId) ?? null,
  });
  const spawn = createSpawner({
    client,
    terminal: control,
    env,
    runtime,
    git,
    appSpaces,
    appWorkspaces,
    readinessTimeoutMs: d.policy?.readinessTimeoutMs,
  });
  const pollerHost: PollerHost = {
    client,
    terminal: control,
    sessionRoot,
    tasks,
    panes,
    writeRecord,
    ledger,
    noteObservation: (paneId, obs) => {
      const taskId = panes.get(paneId);
      if (taskId) noteObservation(taskId, obs);
    },
    isSuspendedPane: (paneId) => suspendedPanes.has(paneId),
    session,
    injectNotice,
    reclaim,
    policy: d.policy,
  };
  const poller = createPoller(pollerHost);
  const { startPoller, pollers } = poller;
  const { probeAlive } = session;
  const { spawnPaneInTaskTab, launchParts, approveFor, waitReady, findExistingPane } = spawn;
  /** How long a `send` waits for the worker to read the command it wrote (spec S15). */
  const commandPickupMs = d.policy?.commandPickupMs ?? runtimePolicy.commandPickupMs;
  /** The gap between two spawn starts: what keeps a fan-out from being a burst of boots. */
  const spawnIntervalMs = d.policy?.spawnIntervalMs ?? runtimePolicy.spawnIntervalMs;

  /** The terminal ids the core currently lists; null when it cannot be asked (blindness is not death). */
  async function readLiveTerminalIds(): Promise<ReadonlySet<string> | null> {
    if (!client.available) return null;
    try {
      return new Set((await control.listTerminals()).map((terminal) => terminal.id));
    } catch {
      return null;
    }
  }

  /** Restored rows still awaiting a report whose pane the core does not list are `no pane` work:
   *  mark them dead before any replay verdict is measured, so they cannot hold the wake frontier as
   *  phantom blocking workers. They stay actionable for `resume`/`retire`. */
  function noteGoneRestoredPanes(liveTerminalIds: ReadonlySet<string>): void {
    for (const entry of tasks.values()) {
      if (!isActionable(entry) || entry.gen.consumedAt !== null || pollers.has(entry.gen.paneId)) continue;
      if (!liveTerminalIds.has(entry.gen.paneId)) {
        noteObservation(entry.taskId, { paneExists: false, agentStatus: null, lastActivityMs: null });
      }
    }
  }

  /** Re-arm settlement watches after a restart: only rows still awaiting a report whose pane core
   *  still lists. A delivered report needs no watch; a retired task is final; a gone pane is
   *  `resume` work, not a re-arm, observed dead so it never holds the wake frontier. The liveness
   *  lookup decides — never a stored status. */
  async function recoverRunningPollers(
    via: string,
    preloadedLive?: ReadonlySet<string> | null,
  ): Promise<void> {
    if (!client.available) return;
    const running = [...tasks.values()].filter((s) =>
      isActionable(s) && s.gen.consumedAt === null && !pollers.has(s.gen.paneId));
    if (running.length === 0) return;
    const liveTerminalIds = preloadedLive === undefined ? await readLiveTerminalIds() : preloadedLive;
    if (liveTerminalIds === null) return; // liveness lookup failed → do not guess
    const recovered: string[] = [];
    for (const entry of running) {
      if (!liveTerminalIds.has(entry.gen.paneId)) {
        // A gone pane is resume work, not a re-arm; observed dead, it stops counting as a barrier.
        noteObservation(entry.taskId, { paneExists: false, agentStatus: null, lastActivityMs: null });
        continue;
      }
      // Only a watch that actually armed is announced: `startPoller` answers that fact, not the intent.
      if (await startPoller(entry.gen.paneId, entry.cwd, entry.gen.startedAt, entry.description)) {
        recovered.push(`${entry.gen.paneId} (${entry.description})`);
      }
    }
    if (recovered.length > 0) {
      try {
        await injectNotice(
          `Session recovery (${via}): ${recovered.length} background subagent(s) still running — settlement watch re-armed for: ${recovered.join('; ')}.`,
        );
      } catch { /* non-fatal */ }
    }
  }

  /**
   * E1: deliver what the ledger holds and the master never read, before anything else about this
   * start is announced. A `/reload`, a crash and a compaction are one case: what was lost is exactly
   * what the notice buffer kept in RAM, and the ledger is the list of it. Re-delivery is
   * at-least-once and idempotent by `(taskId, at)` — a settlement this session's record already
   * carries as accepted is not shown twice.
   */
  async function replaySettlementLedger(cwd: string | undefined): Promise<void> {
    ledgerFor(cwd ?? d.getCwd?.() ?? process.cwd());
    try {
      await replaySettlements(pollerHost);
    } catch (err) {
      console.error(`piher: settlement replay failed: ${(err as Error)?.message ?? err}`);
    }
  }

  /** S30: the same replay at every idle boundary. A settlement fact the master never accepted — a
   *  notice the host refused, a crash between the ledger append and the send — is re-announced the
   *  next time this session can hear it, so a lost notice is a delay and never a silence the master
   *  waits on. Idempotent by `(taskId, at)`: nothing already read is shown twice. */
  async function reconcileSettlements(): Promise<void> {
    if (!client.available) return;
    try {
      await replaySettlements(pollerHost);
    } catch (err) {
      console.error(`piher: settlement reconcile failed: ${(err as Error)?.message ?? err}`);
    }
  }

  /** D: settlements a previous session in this workspace never consumed — the worker reported after
   *  its master's session ended, so no view names it any more. Said once, with the way to read each:
   *  the task is not adopted (another session owns it), but the work stops being invisible. */
  async function recoverOrphanedSettlementsFor(cwd: string | undefined): Promise<void> {
    let orphans: readonly OrphanSettlement[] = [];
    try {
      orphans = await recoverOrphanedSettlements(cwd ?? d.getCwd?.() ?? process.cwd(), new Set(viewIds));
    } catch (err) {
      console.error(`piher: orphaned settlement recovery failed: ${(err as Error)?.message ?? err}`);
      return;
    }
    if (orphans.length === 0) return;
    const lines = [
      `Settlements never consumed in this workspace (${orphans.length}): a worker reported after its master's`,
      'session ended. Each one is finished work whose answer nobody read. Its report is the document',
      '`piher.rep.<pane>`; its record, with the task id and the pane, is the path below:',
      ...orphans.map((o) => `- ${o.description || 'worker'} (task ${o.taskId}, pane ${o.paneId})`
        + (o.cwd ? ` — record ${taskRecordPath(repoTasksDir(o.cwd), o.taskId)}` : '')),
    ];
    try { await injectNotice(lines.join('\n')); } catch { /* a refused notice is not a failed start */ }
  }

  scoped.on('session_start', async (event: unknown, eventCtx: unknown) => {
    // S9: the id this run will use joins the set the listing attributes rows to (it only grows).
    noteOwnSession();
    // The reason is core's own word for it (`startup`, `reload`, `new`, `resume`, `fork`): a fork is
    // the only one that lands on a session file with no state of its own, so it inherits the parent's
    // view document before the restore reads it.
    const reason = (event as { reason?: string } | undefined)?.reason;
    const previous = (event as { previousSessionFile?: string } | undefined)?.previousSessionFile;
    if (reason === 'fork' || reason === 'resume') seedForkView(d.getSessionFile?.() ?? null, previous ?? null);
    // Records live in the session's own repository: its checkout from the event context, else the
    // configured override, else the process checkout.
    const ctxCwd = (eventCtx as { cwd?: string } | undefined)?.cwd;
    restoreTasks(board, typeof ctxCwd === 'string' ? ctxCwd : undefined);
    const restoredLive = await readLiveTerminalIds();
    if (restoredLive !== null) noteGoneRestoredPanes(restoredLive);
    await replaySettlementLedger(typeof ctxCwd === 'string' ? ctxCwd : undefined);
    await recoverOrphanedSettlementsFor(typeof ctxCwd === 'string' ? ctxCwd : undefined);
    await recoverRunningPollers('session_start', restoredLive);
  });
  scoped.on('session_tree', async (_event: unknown, eventCtx: unknown) => {
    // S9: a branch navigation may land on a session file with another id: both stay mine.
    noteOwnSession();
    const ctxCwd = (eventCtx as { cwd?: string } | undefined)?.cwd;
    restoreTasks(board, typeof ctxCwd === 'string' ? ctxCwd : undefined);
    const restoredLive = await readLiveTerminalIds();
    if (restoredLive !== null) noteGoneRestoredPanes(restoredLive);
    await replaySettlementLedger(typeof ctxCwd === 'string' ? ctxCwd : undefined);
    await recoverRunningPollers('session_tree', restoredLive);
  });

  /** A failing subagent call must not read as a dead worker: probe liveness first, so the model
   * stops seizing work from a healthy subagent. */
  scoped.on('tool_result', async (rawEvent: unknown) => {
    const event = (rawEvent ?? {}) as { toolName?: string; isError?: boolean; content?: Array<{ type: string; text?: string }> };
    if (event.toolName !== 'subagent' || !event.isError) return;
    // Extract only ids of rows we know; leave unrelated errors untouched.
    const errText = (event.content ?? []).map((c) => c.text ?? '').join(' ');
    const paneId = [...panes.keys()].find((id) => errText.includes(id));
    if (!paneId) return;
    const entry = taskForPane(tasks, panes, paneId);
    if (!entry || isRetired(entry) || isSpent(entry)) return;
    const probe = await probeAlive(paneId, entry.cwd);
    if (!isAlive(probe, Date.now())) return; // keep the original error only when the agent is truly dead
    // Move a live agent to the poller so its eventual result replaces the false error.
    if (!pollers.has(paneId)) {
      startPoller(paneId, entry.cwd, entry.gen.startedAt, entry.description);
      writeRecord(entry);
    }
    return {
      content: [{ type: 'text', text: buildAliveNotice({ paneId, description: entry.description, probe }, Date.now()) }],
    };
  });

  async function reviveEntry(entry: TaskEntry): Promise<TaskEntry> {
    // A revive only continues a resident row: a transient record copy from another session must
    // never grow a generation here — that write belongs to its own session (S7).
    if (tasks.get(entry.taskId) !== entry) {
      throw new ToolError(
        `Error: task ${entry.taskId} belongs to another session; only its own session can revive `
        + 'it — retire it with action "retire" if its work is over.',
      );
    }
    const latest: TaskRow = readTaskRecord(entry.cwd, entry.taskId) ?? entry;
    // S9: retire is final for every session, and the disk is the authority. A retired (or spent)
    // task never grows a new generation — otherwise a live pane would sit behind a record that
    // still says retired, and the revive would carry the stale `retiredAt` into the new record.
    const verdict = spentText(latest);
    if (verdict !== null) throw new ToolError(verdict);
    // S71: resume decides by existence, never by a flag — the same refusal whether `retire`, a
    // one-shot settlement or a human removed the checkout.
    if (!existsSync(entry.cwd)) {
      throw new ToolError(missingCheckoutText({
        taskId: entry.taskId,
        cwd: entry.cwd,
        worktree: latest.worktree ?? entry.worktree ?? null,
      }));
    }
    // Never relaunch the master's own transcript in a worker pane (two pi processes competing on
    // one jsonl): a mis-attributed record degrades to a fresh conversation instead.
    const resumeFile = latest.gen.sessionFile && /\.jsonl$/.test(latest.gen.sessionFile)
      && bareSessionId(latest.gen.sessionFile) !== bareSessionId(d.getSessionId())
      ? latest.gen.sessionFile : null;
    // D86 trust matches spawn; revive has no tool context, so use the process cwd.
    const approve = await approveFor(entry.cwd, process.cwd());
    // S14: the agent's facts come from its file at the base the SPAWN used (recorded on the row),
    // and a file nobody can read refuses the revive here — before a pane exists to carry the wrong
    // agent. The agent's model and thinking are passed just as the spawn does: resuming a session
    // otherwise inherits the model that session last recorded, which may be a retired or different
    // provider/model.
    const identity = reviveIdentity(entry.kind, latest.agentBase ?? entry.agentBase);
    const lifecycle = identity.lifecycle;
    const argv = launchParts(resumeFile, identity.model, identity.thinking, approve);
    // S6: a revive continues the SAME level, so the ceiling a fresh spawn of this child would have
    // carried is the one to hand it now. Resolved on this call from the live declaration — a frozen
    // start-time number would let a revived level spawn past the belt its first generation obeyed.
    const parentDelegation = parseDelegationContext(process.env[DELEGATION_ENV]);
    const plannedCeiling = spawnCeiling(levelOf(parentDelegation));
    if ('refusal' in plannedCeiling) throw new ToolError(plannedCeiling.refusal);
    const levelCeiling = plannedCeiling.ceiling;
    // Admission, not readiness: the slot is held only while the pane is created, so a revive still
    // waiting for its agent to report ready cannot starve a spawn (S50). The wait below runs outside
    // the slot.
    const spawned = await withAdmission(subSemaphore, () => spawnPaneInTaskTab(
      {
        desiredTab: entry.gen.tabName || latest.gen.tabName || null,
        description: entry.description,
        // A revive keeps the visibility the worker was given: only one that had a tab gets a pane.
        visible: entry.gen.tabId !== '',
        // A revived worker goes back to the window its checkout owns. Without this a spawn carries
        // no `herdr.space` at all, and the app adopts the pane into whatever space is focused — the
        // worker reappears in a different workspace than the one its checkout lives in.
        zone: entry.worktree ? { zone: 'worktree', tabName: basename(entry.worktree.path) } : undefined,
        spaceId: entry.worktree ? checkoutSpaceId(entry.worktree.path) : null,
        // S7: anything else goes back to the space and tab its own record names, as recorded facts —
        // never resolved again, and never a different space when that one is gone. A row written
        // before the field existed records none, and keeps the placement it always had.
        recorded: !entry.worktree && (entry.gen.spaceId || latest.gen.spaceId)
          ? {
            spaceId: entry.gen.spaceId || latest.gen.spaceId,
            tabId: entry.gen.tabId || latest.gen.tabId,
          }
          : null,
        taskId: entry.taskId,
      },
      entry.cwd,
      {
        PIHER_SUBAGENT: '1',
        // A revive gets the same word: the handshake is per pane and its loss is silent (see the spawn).
        PI_PROGRAM_STATUS: '1',
        ...delegateEnv(identity.delegate),
        ...levelCeilingEnv(levelCeiling),
        ...identity.env,
        [DELEGATION_ENV]: JSON.stringify(childDelegation({
          parent: parentDelegation,
          caller: selfManifest()?.agent ?? 'worker-default',
          parentPaneId: env?.terminalId ?? '',
          parentSessionId: bareSessionId(d.getSessionId()),
          taskId: entry.taskId,
          description: entry.description,
          agent: identity.agent,
          lifecycle,
        })),
      },
      argv,
    ));
    // A revive that cannot come up has no row to give its pane: the generation swap below never runs,
    // so this terminal would exist with no record and no reaper. Ask waitReady for the retired wording
    // and retire it here — the row keeps pointing at the generation it had.
    const ready = await waitReady(spawned.paneId, undefined, { keepPane: false });
    if (!ready.ok) {
      try { await control.kill(spawned.paneId); } catch { /* already gone */ }
      try { await control.remove(spawned.paneId); } catch { /* core reaps finished terminals */ }
      throw new Error(`${ready.message} Task ${entry.taskId} still points at pane ${entry.gen.paneId}.`);
    }
    const previousPaneId = entry.gen.paneId;
    Object.assign(entry.gen, {
      paneId: spawned.paneId,
      spaceId: spawned.spaceId,
      tabId: spawned.tabId,
      tabName: spawned.tabName,
      sessionFile: resumeFile,
      consumedAt: null,
      launchCommand: [buildLaunchLine(argv)],
      startedAt: Date.now(),
    });
    // S15/S18: the previous generation's accounting dies with it. `consumedAt` already says the new
    // generation has not reported; `outcome` said how the OLD one ended, and leaving it would count
    // a level as settled before its new generation said a word — and keep saying it if that
    // generation is killed. A revived delegating level therefore starts `unaccounted` again: that
    // is what its parent's row must read until this generation states its own numbers (S18).
    delete entry.gen.outcome;
    if (identity.delegate) entry.subtree = { kind: 'unaccounted' };
    else delete entry.subtree;
    // S3: only the generation is replaced — `createdAt` is the task's durable fact, and the new
    // generation's start rides `gen.startedAt` above.
    // A revived row is reclaimed at settlement too when its agent still declares one-shot (S54).
    entry.lifecycle = lifecycle;
    // A task outlives its pane: the pane index moves to the new generation, and the dead id must
    // go, or a later zombie sweep retires the live row.
    if (previousPaneId !== entry.gen.paneId) panes.delete(previousPaneId);
    suspendedPanes.delete(previousPaneId);
    panes.set(entry.gen.paneId, entry.taskId);
    // The new generation has not been observed yet: no stale "no pane" from its predecessor.
    observations.delete(entry.taskId);
    stateSpans.delete(entry.taskId);
    writeRecord(entry);
    // S7/S12: the generation changed, so the settlement document's name changed with it
    // (`piher.rep.<pane>`). Arm the watch for the pane that now exists: the previous generation's
    // watch reads an address nobody writes again, and a revive that left its report unread would
    // settle in silence. The boundary is this generation's start, and a later steer re-arms it again.
    await startPoller(entry.gen.paneId, entry.cwd, entry.gen.startedAt, entry.description);
    return entry;
  }

  /** A row that lives only as a record, never adopted: actions read it, never join it to the
   *  tasks, the panes or the view (S4). */
  function transientFromRecord(row: TaskRow): TaskEntry {
    const worktree = row.worktree ? { worktree: { ...row.worktree } } : {};
    return { ...row, gen: { ...row.gen }, ...worktree };
  }

  /** Ownership refusal: the row belongs to another session, so this one may only retire it (S24).
   *  Retire and interrupt never reach here; send, retry and resume do. */
  function foreignRefusal(taskId: string, action: string): string {
    return `Error: task ${taskId} belongs to another session (list marks it [otra sesión]); `
      + `action "${action}" only runs where the task lives. Retire it with action "retire" `
      + 'if its work is over — retire is final for every session.';
  }

  /** Resolve every id `list` prints (S17): this session's rows first, then the repository records
   *  in the same form order — pane id, `slug@paneId`, bare slug, taskId prefix. A record match
   *  belongs to another session: resolved for action, never adopted into the view (S4). */
  function resolveSubEntry(rawId: string, cwd?: string): ResolvedTaskEntry {
    if (!rawId) return { error: 'Error: unknown subagent id "" (see action list)' };
    const direct = taskForPane(tasks, panes, rawId);
    if (direct) return { entry: direct, foreign: false };
    // Slug reference: exact match against live rows (paneId stays first for back-compat).
    // `slug@paneId` accepts both parts; a revived task changed its paneId, so the slug part wins then.
    const at = rawId.indexOf('@');
    const slugPart = at > 0 ? rawId.slice(0, at) : rawId;
    const panePart = at > 0 ? rawId.slice(at + 1) : null;
    const combined = panePart !== null
      ? (taskForPane(tasks, panes, panePart)
        ?? [...tasks.values()].find((s) => s.gen.slug === slugPart && s.gen.paneId === panePart) ?? null)
      : null;
    if (combined) return { entry: combined, foreign: false };
    const bySlug = [...tasks.values()].find((s) => s.gen.slug === slugPart);
    if (bySlug) return { entry: bySlug, foreign: false };

    // Beyond the view: another session's record, same form order. Exact pane and slug ids match
    // at any length; only prefixes keep the four-character rule.
    const records = listTaskRecords(cwd ?? d.getCwd?.() ?? process.cwd());
    const recordByPane = new Map<string, TaskRow>();
    for (const row of records) {
      if (!row.gen.paneId || recordByPane.has(row.gen.paneId)) continue;
      recordByPane.set(row.gen.paneId, row);
    }
    const foreignPane = recordByPane.get(rawId);
    if (foreignPane) return { entry: transientFromRecord(foreignPane), foreign: true };
    const foreignCombined = panePart !== null
      ? (recordByPane.get(panePart)
        ?? records.find((r) => r.gen.slug === slugPart && r.gen.paneId === panePart) ?? null)
      : null;
    if (foreignCombined) return { entry: transientFromRecord(foreignCombined), foreign: true };
    const foreignSlug = records.find((r) => r.gen.slug === slugPart);
    if (foreignSlug) return { entry: transientFromRecord(foreignSlug), foreign: true };

    const byTaskId = newestPerTaskId(tasks.values());
    const res = resolveTaskIdPrefix(rawId, byTaskId.keys());
    if (res.kind === 'resolved') return { entry: byTaskId.get(res.taskId)!, foreign: false };
    const resError = taskIdResolutionError(res, 'subagent id', rawId);
    if (resError) return { error: resError };

    const recordRes = resolveTaskIdPrefix(rawId, records.map((r) => r.taskId));
    if (recordRes.kind === 'resolved') {
      const row = records.find((r) => r.taskId === recordRes.taskId)!;
      return { entry: transientFromRecord(row), foreign: true };
    }
    const recordError = taskIdResolutionError(recordRes, 'subagent id', rawId);
    if (recordError) return { error: recordError };
    // A view id the records here cannot answer for: the spawn's write failed, or the record was
    // deleted. Naming that beats "unknown id" for a task this very session started.
    const unrecorded = viewIds.filter((id) => !records.some((r) => r.taskId === id));
    const dangling = resolveTaskIdPrefix(rawId, unrecorded);
    if (dangling.kind === 'resolved') {
      return {
        error: `Error: task ${dangling.taskId} has no record in this repository's tasks, so it cannot be addressed from here: `
          + 'a task is known by its record, and the record for it is missing or lives under another checkout; resume it from there, and check the agents view before spawning a replacement.',
      };
    }
    return { error: `Error: unknown subagent id "${rawId}" (see action list)` };
  }

  /**
   * `retire` is the master's final word on a worker and a one-shot spends itself when its result is
   * consumed: neither may be revived. Resume exists for work that was left unfinished.
   */
  /** Refusal verdict from the durable facts alone (S12): a synthesized memory status never
   *  authorizes it, so a retired record answers final whatever the caller resolved. */
  function spentText(row: TaskRow): string | null {
    if (isRetired(row)) {
      return `Error: task ${row.taskId} was retired by the master; retire is final, so there is nothing to resume or send to. Start a new subagent for further work.`;
    }
    if (isSpent(row)) {
      return `Error: task ${row.taskId} was a one-shot and already delivered its verdict; there is nothing to resume. Spawn a new one-shot for new work.`;
    }
    return null;
  }

  function targetOf(
    params: ToolParams,
    toolCtx: unknown,
  ): { entry: TaskEntry; cwd: string; foreign: boolean } {
    const cwd = (toolCtx as { cwd?: string })?.cwd ?? process.cwd();
    const resolved = resolveSubEntry(idParam(params, 'agentId', 'taskId'), cwd);
    if ('error' in resolved) toolError(resolved.error);
    // Freshness at the single shared spine: no decision below may read a stale memory copy.
    // Transient rows are already fresh — they were read from the record in this same call.
    if (!resolved.foreign) refreshFromRecord(resolved.entry);
    return { entry: resolved.entry, cwd, foreign: resolved.foreign };
  }

  /** Bring back a worker whose pane is gone (a person closed it, the core restarted, or the
   *  process died) but whose task was never retired. A vanished pane and a retired task are
   *  different states: the former is unfinished work, the latter is final. The probe decides;
   *  a retired or spent task never reaches here (`send` refuses it first, `reviveEntry` guards). */
  async function ensureLive(entry: TaskEntry): Promise<boolean> {
    let alive = false;
    try {
      alive = (await probeAlive(entry.gen.paneId, entry.cwd)).paneExists;
    } catch {
      alive = true; // a probe that fails must not spawn a second pane over a live one
    }
    if (alive) return false;
    // B: a generation this young is still coming up, whatever the probe says. Reading "gone" inside
    // the boot budget is the core or pi starting — a second pane here would put two pi processes on
    // one session file, and a steer whose row is not settled yet is not a reason to guess. Only the
    // implicit revive pays this: `resume` is the operator saying they know the pane is gone.
    const budget = d.policy?.readinessTimeoutMs ?? runtimePolicy.readinessTimeoutMs;
    const ageMs = Date.now() - (entry.gen.startedAt || 0);
    if (entry.gen.consumedAt === null && ageMs >= 0 && ageMs < budget) {
      throw new ToolError(
        `Error: task ${entry.taskId} started ${Math.round(ageMs / 1000)}s ago and has not reported yet — `
        + `that is inside its ${Math.round(budget / 1000)}s boot budget, so its pane is coming up, not `
        + 'gone. Use action "output" to read it, or action "retire" to end the task: a revive now '
        + 'would put a second pi on the same session.',
      );
    }
    await reviveEntry(entry);
    return true;
  }

  /** The settlement document at a worker address, as the core holds it (spec S12 keeps it across a
   *  core restart): where a record that lost its session can still find it, and the fact that says
   *  whether the address is still this task's. */
  function readAddressReport(paneId: string): Promise<ReportDocumentRead> {
    return paneId ? readReportDocument(client, paneId) : Promise.resolve({ kind: 'absent' as const });
  }

  async function executeSubagentResume(params: ToolParams, toolCtx: unknown) {
    if (!client.available) return toolError(`subagent: ${CORE_REQUIRED}`);
    const rawTaskId = idParam(params, 'taskId', 'agentId');
    // Refuse a spent task by its record verdict, before any pane is made for it.
    {
      const known = resolveSubEntry(rawTaskId ?? '');
      if ('entry' in known) {
        const spent = spentText(known.entry);
        if (spent !== null) return toolError(spent);
      }
    }
    if (!rawTaskId) return toolError('missing taskId for resume (see action list).');
    // A task with a turn in flight is not resumed — use send or output. The probe decides (S26).
    // A delivered report ends the turn, so consumed rows skip the probe; a live but silent pane
    // with an active settlement watch — or a boot still injecting its first prompt — still counts
    // as in flight, so resume never doubles it.
    {
      const live = resolveTaskIdPrefix(rawTaskId, tasks.keys());
      if (live.kind === 'resolved') {
        const entry = tasks.get(live.taskId)!;
        let running = false;
        if (entry.gen.consumedAt === null) {
          try {
            const probe = await probeAlive(entry.gen.paneId, entry.cwd);
            noteObservation(entry.taskId, probe);
            const silent = probe.agentStatus === null || probe.agentStatus === 'unknown';
            const tracked = pollers.has(entry.gen.paneId) || boots.has(entry.gen.paneId);
            running = probe.paneExists && (probe.agentStatus === 'working'
              || probe.agentStatus === 'blocked'
              || (silent && tracked));
          } catch {
            running = false; // a failed probe never strands a resume; the revive path re-checks
          }
        }
        if (running) {
          const busyText =
            `task ${entry.taskId} is already running as pane ${entry.gen.paneId}. `
            + 'Use action send or output; resume is only for a collected task whose pane is gone.';
          return {
            content: [{ type: 'text', text: busyText }],
            details: { paneId: entry.gen.paneId, taskId: entry.taskId, alreadyRunning: true },
          };
        }
      } else {
        const liveError = taskIdResolutionError(live, 'task id', rawTaskId);
        if (liveError) return toolError(liveError);
      }
    }
    // S41: one task directory per workspace — a repository, or a directory that is in no
    // repository — so resume resolves against the current one, never a sweep of other checkouts.
    const cwd = (toolCtx as { cwd?: string })?.cwd ?? process.cwd();
    const dir = repoTasksDir(cwd);
    const records = listTaskRecords(cwd);
    const resolution = resolveTaskIdPrefix(rawTaskId, records.map((e) => e.taskId));
    if (resolution.kind !== 'resolved') {
      return toolError(taskIdResolutionError(resolution, 'task id', rawTaskId)
        ?? `Error: no history for task "${rawTaskId}" in this repository's tasks (${dir}).`);
    }
    const taskId = resolution.taskId;
    const latest = readTaskRecord(cwd, taskId);
    if (!latest) return toolError(`Error: no history for task "${taskId}" in this repository's tasks (${dir}).`);
    // Resume needs an unresolved task: a retired one is final, a spent one-shot has no session
    // left. The verdict derives from the record's durable facts, never from a synthesized status —
    // a record retired before its report was consumed still says retired (S9).
    {
      const verdict = spentText(latest);
      if (verdict !== null) return toolError(verdict);
    }
    // S18/S26: this task's session can be in three places — its record, the core's `hresume` label on
    // its address, and the settlement document its worker wrote there (S12 keeps that across a core
    // restart). An address is not an identity, so the label is read only from a terminal that carries
    // this task's own `piher.task` label (written at spawn: the one fact there that names the task and
    // survives a restart); the document is read always, so the refusal can say what it holds. The live
    // label wins when it belongs to this task: it is the terminal's current identity, while the document
    // is a past settle's report — a person who resumed the worker's pi in place is what the task
    // continues from, and picking the older conversation would spawn a second pi beside it (D94).
    //
    // No value is taken on the record's word. A `session` reaches the record unvalidated through the
    // settlement document (`index.ts` records `report.file ?? sessionId`, a bare id when the worker
    // could not resolve its transcript) and through the poller's raw write, while `reviveEntry` drops
    // any value that is not an existing `.jsonl` — so a resume that trusted the record would answer
    // "session restored" over a fresh conversation. Every value is therefore resolved to a transcript
    // this machine can open, in trust order: the record's own, the live label, the document.
    let restoredFrom: 'record' | 'document' | 'label' | null = null;
    let usable = latest.gen.sessionFile
      ? usableTranscript(latest.gen.sessionFile, latest.cwd) : null;
    if (usable !== null) {
      restoredFrom = 'record';
    } else {
      // The record cannot answer on its own, so the core is asked: the label first (this terminal's
      // current identity) and the document always, so a refusal can say what each one holds.
      const report = await session.readSessionReport(latest.gen.paneId);
      const address = await readAddressReport(latest.gen.paneId);
      const fromLabel = report.kind === 'reported' ? report.file : null;
      // Only this task's own document may lend its session: another task's means the address was reused.
      const fromDocument = address.kind === 'read' && address.value.taskId === taskId
        ? address.value.session : null;
      // A reported session is not yet a transcript: a bare id is resolved through pi's directories,
      // and a value that names nothing readable is not a candidate — a label naming a pruned transcript
      // must not hide a document that can still be opened.
      const labelUsable = fromLabel ? usableTranscript(fromLabel, latest.cwd) : null;
      const documentUsable = fromDocument ? usableTranscript(fromDocument, latest.cwd) : null;
      if (labelUsable !== null) {
        usable = labelUsable;
        restoredFrom = 'label';
      } else if (documentUsable !== null) {
        usable = documentUsable;
        restoredFrom = 'document';
      } else {
        const named = [latest.gen.sessionFile, fromLabel, fromDocument]
          .find((v): v is string => typeof v === 'string' && v !== '') ?? null;
        // An unanswered read establishes nothing: when the core could have named a better session,
        // say the check could not be made instead of calling the record's value the final word.
        if (named === null || report.kind === 'unavailable' || address.kind === 'unavailable') {
          return toolError(noSessionText({ taskId, paneId: latest.gen.paneId, address, report }));
        }
        // A value that names nothing readable is refused by its path instead of "restoring" a fresh
        // conversation under the old task's name (`reviveEntry` would silently drop it).
        return toolError(goneTranscriptText(taskId, expectedTranscript(named, latest.cwd)));
      }
    }
    // The record is what a later resume reads, so what was established is written down now — including
    // a record value the resolver normalized from a bare id to its transcript path.
    if (latest.gen.sessionFile !== usable) {
      latest.gen.sessionFile = usable;
      writeTaskRecord(latest.cwd, latest);
    }
    // D94: reuse an existing pane for the same session to avoid competing pi processes. This
    // lookup only reads terminal labels, so it runs before the ownership check below.
    const existing = await findExistingPane(latest.gen.sessionFile);
    // A record sessionFile mis-attributed to the master's own transcript would match the MASTER
    // terminal here, registering the master as its own subagent — never adopt self, whatever
    // session the row belongs to.
    if (existing?.paneId === env?.terminalId) {
      return toolError(
        `Error: task ${taskId} is attributed to the master's own session (mis-recorded sessionFile `
        + 'in the record); it cannot be resumed here — '
        + 'spawn a fresh subagent for this work instead.',
      );
    }
    // Reviving would write a generation this session does not own (S7): another session's task
    // is resumed where it lives, never adopted here (S4).
    if (!viewIds.includes(taskId)) return toolError(foreignRefusal(taskId, 'resume'));

    try {
      const entry: TaskEntry = {
        ...latest,
        gen: {
          ...latest.gen,
          paneId: existing?.paneId ?? '',
          tabId: existing?.tabId ?? '',
          tabName: latest.gen.tabName || tabNameForTask(latest.description),
          consumedAt: null,
        },
      };
      // One row per task: the revived generation replaces whatever the restore seeded, and stale
      // pane ids for it go so the index never points at the dead generation.
      for (const [paneId, id] of [...panes]) if (id === taskId) panes.delete(paneId);
      tasks.set(taskId, entry);
      if (existing) {
        panes.set(entry.gen.paneId, taskId);
        writeRecord(entry);
      } else {
        await reviveEntry(entry);
        tasks.set(entry.taskId, entry);
      }
      const source = restoredFrom === 'document'
        ? 'session restored from its settlement document'
        : restoredFrom === 'label'
          ? 'session restored from its core `hresume` report'
          : 'session restored';
      const how = existing
        ? `${source}; reused existing pane with same session, pi still running there`
        : source;
      return {
        content: [{ type: 'text', text: `resumed subagent ${taskRef(entry.gen)} from task ${taskId} (${how}).` }],
        details: { paneId: entry.gen.paneId, taskId },
      };
    } catch (err) {
      if (err instanceof ToolError) throw err;
      return toolError(`Error: failed to resume task "${taskId}": ${(err as Error).message}`);
    }
  }

  /** Re-arm a row for the turn a steer started: keeping the old consume time would read as a worker
   *  with nothing in flight, and the settlement (spec S5) is judged against this request. Rolled back
   *  when no watch takes over — `startPoller` answers that, and a watch that could not arm would
   *  otherwise leave the row re-armed with no reader, so the steer's report would never be delivered. */
  function rearmAfterSteer(entry: TaskEntry): void {
    const prevConsumedAt = entry.gen.consumedAt;
    entry.gen.consumedAt = null;
    writeRecord(entry);
    const rollback = (): void => {
      // Only the value this call cleared: a settlement that landed in between owns `consumedAt` now.
      if (entry.gen.consumedAt !== null) return;
      entry.gen.consumedAt = prevConsumedAt;
      writeRecord(entry);
    };
    void startPoller(entry.gen.paneId, entry.cwd, Date.now(), entry.description)
      .then((armed) => { if (!armed) rollback(); }, rollback);
  }

  /**
   * A follow-up rides the core (spec S15): the master writes `piher.cmd.<address>` and the worker's
   * own extension applies it with `pi.sendUserMessage(text, {deliverAs})`, which is what keeps pi's
   * steering semantics — delivered between tool calls, not behind the whole turn. `terminal.send`
   * would only paste into the TUI, so it is not this channel either.
   *
   * The write is durable, so the result separates two facts instead of blurring them: the core holds
   * the command, and (when the worker read it) the worker applied it.
   */
  async function executeSubagentSend(params: ToolParams, toolCtx: unknown, signal?: AbortSignal) {
    const { entry, foreign } = targetOf(params, toolCtx);
    // A retired worker or a spent one-shot is not a conversation partner any more.
    const spent = spentText(entry);
    if (spent !== null) return toolError(spent);
    // Another session's live task resolves so it can be retired, not steered: steering would
    // write a generation this session does not own (S7).
    if (foreign) return toolError(foreignRefusal(entry.taskId, 'send'));
    if (!client.available) return toolError(`subagent: ${CORE_REQUIRED}`);
    const text = String(params?.message ?? '');
    // The worker's guard refuses a value with no text, so an empty follow-up would sit in the core
    // forever as a command nobody can apply: refuse it where the master can still act on it.
    if (text.trim() === '') {
      return toolError('Error: action send needs a non-empty message — there is nothing to steer the worker with.');
    }
    const command = steerCommand(text, entry.taskId);
    const overflow = commandDocumentOverflow(command);
    if (overflow !== null) {
      // The measured number is the whole serialized document, not just the text: the id, the task id,
      // the type and escaping are inside it too.
      return toolError(`Error: action send refuses a ${overflow}-byte command document (the message `
        + 'plus its envelope: id, task id, type and deliver-as): the core allows '
        + `${MAX_DOCUMENT_BYTES} bytes per document, and a steer cut in half is worse than one not `
        + 'sent. Split it into smaller sends.');
    }
    try {
      // A just-spawned worker is still booting: its first task must land before any follow-up.
      const boot = boots.get(entry.gen.paneId);
      if (boot) await boot;
      // A pane the core no longer lists cannot read a document: revive first (S3) and write to the
      // generation that now exists. `revived` says this call brought the pane up, which is what an
      // unread command then means: a boot.
      const revived = await ensureLive(entry);
      const written = await writeCommandDocument(client, entry.gen.paneId, command);
      if (!written.ok) {
        return toolError(`Error: failed to reach subagent ${entry.gen.paneId}: ${written.reason} — nothing was delivered.`);
      }
      const name = commandDocName(entry.gen.paneId);
      const pickup = name
        ? await awaitCommandPickup(client, name, { id: command.id, version: written.version }, commandPickupMs, { signal: signal ?? undefined })
        : { kind: 'unknown' as const, reason: 'the address cannot name a document (S9)' };
      // A delivery the worker took re-arms the row, and so does one whose fate we could not read: an
      // `unknown` (a cancelled call, a doc.get failure) may still be applied a moment later, and a row
      // left `consumed` would then be reaping evidence against a turn nobody watches, with its report
      // dropped. A command nobody read (`unread`) or that the document moved past (`unsettled`) started
      // no turn of ours: re-arming would claim one and then report silence for work never received.
      if (pickup.kind === 'applied' || pickup.kind === 'unknown') rearmAfterSteer(entry);
      if (pickup.kind === 'unread') {
        const document = name ?? `piher.cmd.${entry.gen.paneId}`;
        // PIHER_COMMAND_PICKUP_MS=0 is the documented "report the write alone" mode: the operator asked
        // for no ack, so an unread command is not a failure, it is the answer.
        return commandPickupMs <= 0
          ? {
            content: [{ type: 'text', text: writtenOnlyText(taskRef(entry.gen), entry.gen.paneId, command.id) }],
            details: { paneId: entry.gen.paneId },
          }
          : toolError(unreadCommandText(entry.gen.paneId, entry.taskId, document, commandPickupMs, revived));
      }
      return {
        content: [{ type: 'text', text: steerResultText(taskRef(entry.gen), entry.gen.paneId, command.id, pickup) }],
        details: { paneId: entry.gen.paneId },
      };
    } catch (err) {
      if (err instanceof ToolError) throw err;
      return toolError(`Error: failed to reach subagent ${entry.gen.paneId}: ${(err as Error).message}`);
    }
  }

  /** Spawn from a stored brief: the recovery for a spawn that never got going. The master wrote the
   *  prompt once; an upstream failure (a provider outage that left the worker silent) says nothing about
   *  the task, so re-typing the brief would cost real tokens for no new information. Everything the new
   *  task needs is on the record: brief, agent, checkout. */
  function reuseBrief(params: ToolParams | undefined, toolCtx: unknown): Record<string, unknown> {
    const { entry, foreign } = targetOf(params, toolCtx);
    if (typeof params?.prompt === 'string' && params.prompt.trim() !== '') {
      throw new ToolError(
        'Error: spawn takes either prompt or taskId, not both — taskId reuses the stored brief of that '
        + 'task, and a prompt would contradict it.',
      );
    }
    // A finished row (retired, or a spent one-shot) has no work in flight to duplicate, whatever a
    // stale observation still says about its pane.
    const finished = entry.retiredAt !== null || spentText(entry) !== null;
    // A worker in a turn is doing the task: a second one on the same brief would duplicate it. Only an
    // observation counts — a task with none is "no evidence yet", which is exactly the shape of a
    // spawn that never got going, and refusing that would refuse the case this call exists for.
    const observed = observations.get(entry.taskId);
    if (!finished && observed?.paneExists && (observed.agentStatus === 'working' || observed.agentStatus === 'blocked')) {
      throw new ToolError(
        `Error: task ${entry.taskId} (${entry.gen.paneId}) is working — spawning again would duplicate `
        + 'it. Use action "send" to correct it, or action "interrupt" and then spawn with this taskId.',
      );
    }
    // Steering another session's live conversation is S7's refusal. A retired or spent foreign row has
    // nothing to steer — the relaunch is this session's own new task, with its own id and record — so
    // it stays allowed, which is what S2 says a retired row does.
    if (foreign && !finished) throw new ToolError(foreignRefusal(entry.taskId, 'spawn'));
    const brief = readTaskPrompt(entry.taskId);
    if (brief === null) {
      throw new ToolError(
        `Error: no stored prompt for task ${entry.taskId} — piher keeps the brief of a spawn it made, and `
        + 'this task has none (a resumed session, or a row from another checkout). Send the prompt '
        + 'explicitly instead.',
      );
    }
    return {
      prompt: brief,
      description: typeof params?.description === 'string' && params.description !== ''
        ? params.description
        : entry.description,
      cwd: entry.cwd,
      ...(entry.kind !== 'task' ? { agent: entry.kind } : {}),
      ...(entry.worktree ? { worktree: entry.worktree.branch } : {}),
      ...(params?.tab === undefined ? {} : { tab: params.tab }),
      ...(params?.allowed_tools === undefined ? {} : { allowed_tools: params.allowed_tools }),
    };
  }

  async function executeSubagentInterrupt(params: ToolParams, toolCtx: unknown) {
    const { entry } = targetOf(params, toolCtx);
    // Interrupt stops the current turn and nothing else. A retired task is final; otherwise the
    // probe decides — a worker with no turn in flight has nothing to stop, and naming `retire`
    // points at the natural next step instead of a wait. A probe that fails never refuses: the core
    // call below is the honest test.
    // No ownership refusal here: `retire` refuses a worker with a turn in flight and points at
    // `interrupt`, so refusing `interrupt` across sessions would make another session's stuck
    // worker impossible to end. Interrupting writes no document and adopts nothing.
    // Nor is `isSpent` consulted (`isSpent` means the master already holds this task's report, not
    // that the worker has no turn): a person may type into a persistent worker's attachable pane
    // after its report was consumed (S21), and that turn is exactly what someone wants stopped. The
    // probe below decides whether there is a turn, and it is the only fact this action needs.
    if (isRetired(entry)) {
      return toolError(
        `Error: subagent ${taskRef(entry.gen)} is retired — its pane and tab are gone, so there is `
        + 'no turn to interrupt. '
        + `Retire is final for task ${entry.taskId} — start a new subagent for further work.`,
      );
    }
    // Nothing left in piher can stop a turn without the core: the interrupt IS a core call now.
    let probe: AliveProbe;
    try {
      probe = await probeAlive(entry.gen.paneId, entry.cwd);
    } catch {
      probe = { paneExists: true, agentStatus: null, lastActivityMs: null };
    }
    noteObservation(entry.taskId, probe);
    const inFlight = probe.paneExists
      && (probe.agentStatus === 'working' || probe.agentStatus === 'blocked');
    // S17: the subtree is reached BEFORE any refusal about the target's own turn, because a level with
    // no turn of its own and running workers below it is exactly the case this action exists for. With
    // no core nothing can be reached, and a row that states a subtree says so instead of staying quiet.
    const subtree = client.available
      ? await interruptBelow(entry)
      : { text: entry.subtree === undefined ? '' : SUBTREE_UNREACHED, interrupted: [] as string[] };
    if (!inFlight) {
      const observed = !probe.paneExists
        ? 'its pane is gone'
        : `its agent reports ${probe.agentStatus ?? 'no turn'}`;
      // The refusal comes AFTER the cascade, and says what it did: a delegating level with no turn
      // of its own but running workers is exactly this action's case, so refusing first would leave
      // that tree running behind a message about there being nothing to stop (S17).
      return toolError(
        `Error: subagent ${taskRef(entry.gen)} has no running turn (${observed}) — interrupt stops `
        + `the current turn only, and there is nothing to stop.${subtree.text} `
        + 'Retire it with action "retire" if its work is accepted, send it a follow-up '
        + 'with action "send" if its pane is still listed, or revive it with action "resume" '
        + `and taskId ${entry.taskId}.`,
      );
    }
    // The target's own turn is the one thing piher cannot stop without the core.
    if (!client.available) return toolError(`subagent: ${CORE_REQUIRED}`);
    // P5 (spec S19): the core's own `terminal.interrupt` is the only place left to stop a turn. It
    // stops it the way a person would: it presses the stop key in that pane — `esc` for a program
    // that reports status, else `ctrl+c` (the vendored core contract, `terminal.interrupt`), and it
    // never escalates. So this action DOES type into the worker's PTY, exactly as the first task
    // does; what stayed with the human is every other keystroke, because no report, steer or control
    // message of piher's is injected as one, and the pane's keyboard is otherwise left alone (D45).
    // The core reports what happened to the turn, so the result states it instead of inferring it
    // (spec S17).
    try {
      const outcome = await control.interrupt(entry.gen.paneId);
      // A core that will not say what happened to the turn is not a failure of the interrupt: the
      // request went out. The result says which of the two it is (spec S17 keeps the core the
      // authority on an ending, so nothing here is inferred).
      const detail = outcome === 'still_working'
        ? ' The core reports the turn still running; it was asked to stop.'
        : outcome === 'exited'
          ? ' Its process had already exited.'
          : outcome === 'stopped' ? ' The core reports the turn stopped.' : '';
      return {
        content: [{
          type: 'text',
          text: `Interrupt accepted for subagent ${taskRef(entry.gen)} (fire-and-return).`
            + `${detail}${subtree.text}`,
        }],
        details: { paneId: entry.gen.paneId, interrupted: subtree.interrupted },
      };
    } catch (err) {
      return toolError(`Error: failed to interrupt subagent ${entry.gen.paneId}: ${(err as Error).message}`);
    }
  }

  /**
   * S17: stop every turn below one task, and say what was reached. Panes and transcripts stay —
   * interrupt is not cancel — and the enumeration is the one `retire` reaps with, so the two actions
   * can never disagree about what "its subtree" means. `text` is the sentence to append, empty when
   * there is nothing below the row.
   */  async function interruptBelow(
    entry: TaskEntry,
  ): Promise<{ text: string; interrupted: string[] }> {
    const below = await interruptSubtree(control, entry.gen.paneId);
    if (below.unverified) {
      return { text: SUBTREE_UNREACHED, interrupted: below.interrupted };
    }
    const workers = below.interrupted.length;
    return {
      text: workers > 0
        ? ` Interrupted ${workers} worker${workers === 1 ? '' : 's'} below it as well.`
        : '',
      interrupted: below.interrupted,
    };
  }

  /** Park an idle persistent task: close only its pane/process (freeing its RAM) while keeping the
   *  task open and its session on disk. `resume` or `send` brings it back. Refuses anything that
   *  could take live work down or strand a report: a turn in flight, an unconsumed report, a live
   *  descendant, a one-shot, a foreign task, or a pending steering command. */
  async function executeSubagentSuspend(params: ToolParams, toolCtx: unknown) {
    const { entry, foreign } = targetOf(params, toolCtx);
    if (foreign) return toolError(foreignRefusal(entry.taskId, 'suspend'));
    if (isRetired(entry)) {
      return toolError(
        `Error: subagent ${taskRef(entry.gen)} is retired — retire is final, so there is nothing to suspend. `
        + 'Start a new subagent for further work.',
      );
    }
    if (entry.lifecycle !== 'persistent') {
      return toolError(
        `Error: subagent ${taskRef(entry.gen)} is a one-shot — it reclaims its own pane when its verdict `
        + 'is consumed, so suspend is only for persistent workers.',
      );
    }
    if (entry.gen.consumedAt === null) {
      return toolError(
        `Error: subagent ${taskRef(entry.gen)} has not settled its current turn — suspend only parks an `
        + 'idle persistent worker. Wait for its settlement, or use action "interrupt" first.',
      );
    }
    if (!client.available) return toolError(`subagent: ${CORE_REQUIRED}`);
    if (boots.has(entry.gen.paneId)) {
      return toolError(`Error: subagent ${taskRef(entry.gen)} is still booting — wait for it before suspending.`);
    }
    let probe: AliveProbe;
    try {
      probe = await probeAlive(entry.gen.paneId, entry.cwd);
    } catch (err) {
      return toolError(
        `Error: could not verify subagent ${taskRef(entry.gen)} — suspend refused rather than kill an `
        + `unverified pane (${(err as Error).message}).`,
      );
    }
    noteObservation(entry.taskId, probe);
    if (!probe.paneExists) {
      return {
        content: [{
          type: 'text',
          text: `Subagent ${taskRef(entry.gen)} already has no pane — task ${entry.taskId} stays open. `
            + `Use action "resume" (taskId ${entry.taskId}) or action "send" to bring it back.`,
        }],
        details: { paneId: entry.gen.paneId, taskId: entry.taskId, suspended: true, alreadySuspended: true },
      };
    }
    if (probe.agentStatus === 'working' || probe.agentStatus === 'blocked') {
      return toolError(
        `Error: subagent ${taskRef(entry.gen)} is still running (${probe.agentStatus}) — suspend only parks `
        + 'an idle persistent worker. Wait for its settlement, or interrupt it first.',
      );
    }
    const pendingCommand = commandDocName(entry.gen.paneId);
    if (pendingCommand) {
      try {
        const doc = await client.docGet(pendingCommand);
        if (doc && doc.value !== null) {
          return toolError(
            `Error: a command is still pending for subagent ${taskRef(entry.gen)} — let it be picked up `
            + 'before suspending.',
          );
        }
      } catch { /* a document read that fails proves nothing; the status probe already refused work */ }
    }
    let below: TerminalInfo[];
    try {
      below = await control.descendants(entry.gen.paneId);
    } catch (err) {
      return toolError(
        `Error: could not read the subtree of subagent ${taskRef(entry.gen)} — suspend refused rather `
        + `than risk taking live workers down (${(err as Error).message}).`,
      );
    }
    if (below.length > 0) {
      return toolError(
        `Error: subagent ${taskRef(entry.gen)} has ${below.length} live descendant`
        + `${below.length === 1 ? '' : 's'} (${below.map((t) => t.id).join(', ')}) — suspending its pane `
        + 'would take them down with it. Wait for them to settle or retire them first.',
      );
    }
    const paneId = entry.gen.paneId;
    suspendedPanes.add(paneId);
    try {
      await control.kill(paneId);
    } catch (err) {
      suspendedPanes.delete(paneId);
      return toolError(`Error: failed to suspend subagent ${taskRef(entry.gen)}: ${(err as Error).message}`);
    }
    try { await control.remove(paneId); } catch { /* the pane is already finished; suspend freed the process */ }
    noteObservation(entry.taskId, { paneExists: false, agentStatus: null, lastActivityMs: null });
    return {
      content: [{
        type: 'text',
        text: `Subagent ${taskRef(entry.gen)} suspended — pane and process gone, ~200 MB freed; `
          + `task ${entry.taskId} stays open and keeps its session. `
          + `Use action "resume" (taskId ${entry.taskId}) or action "send" to bring it back.`,
      }],
      details: { paneId, taskId: entry.taskId, suspended: true },
    };
  }

  /** S53: reclaim a worker that already finished. `retire` is not `cancel`: a worker that is still
   *  running is refused with a pointer at `interrupt`, because a task must not vanish without a report. */
  async function executeSubagentRetire(params: ToolParams, toolCtx: unknown) {
    const { entry } = targetOf(params, toolCtx);
    if (isRetired(entry)) {
      // Memory can be retired while the record still holds no such decision (a retire that happened
      // elsewhere, or a sweep). Record the decision here too, so the record says who ended it
      // instead of trailing off at `consumed`.
      const latest = readTaskRecord(entry.cwd, entry.taskId);
      if (!latest || !isRetired(latest)) writeRetireRecord(entry.cwd, entry);
      const finality = `Error: task ${entry.taskId} was retired by the master; retire is final, `
        + 'so there is nothing to resume or send to. Start a new subagent for further work.';
      return {
        content: [{ type: 'text', text: finality }],
        details: { paneId: entry.gen.paneId, taskId: entry.taskId, alreadyRetired: true },
      };
    }
    // S14: a task must not disappear while someone could still report it. The probe decides for
    // every row now that no stored status says otherwise: only a pane with a turn in flight is
    // protected, and an unknown status is treated as in flight because core has not said otherwise.
    // A failed probe must not authorise the removal of a task.
    let live = true;
    let finished = false;
    try {
      const probe = await probeAlive(entry.gen.paneId, entry.cwd);
      noteObservation(entry.taskId, probe);
      live = probe.paneExists;
      finished = probe.agentStatus === 'idle'
        || probe.agentStatus === 'done'
        || probe.agentStatus === 'error';
    } catch {
      live = true;
    }
    if (live && !finished) {
      return toolError(
        `Error: subagent ${taskRef(entry.gen)} is still running — retire only reclaims `
        + 'a worker that already finished, and a task must not disappear without a report. '
        + 'Use action "interrupt" to stop its current turn (the pane and its session stay), '
        + 'then retire it once it has finished.',
      );
    }
    // Nothing to reclaim: fall through and record the decision, so `list` stops offering it.
    if (!client.available) return toolError(`subagent: ${CORE_REQUIRED}`);
    // S71: retire is terminal for what piher created. The checkout goes first, because a dirty one is
    // a refusal that must leave the worker reachable. The record is resolved through the repository
    // root before the release, since the checkout it records is about to disappear.
    const toolCwd = (toolCtx as { cwd?: string })?.cwd ?? process.cwd();
    // The checkout a job/worker named can be gone (a removed worktree), and `mainWorktreeRoot` cannot
    // resolve a repository from a path that no longer exists: the decision would be written nowhere.
    const recordCwd = mainWorktreeRoot(entry.cwd) ?? mainWorktreeRoot(toolCwd) ?? toolCwd;
    let checkoutLine = '';
    if (entry.worktree) {
      const released = await releaseCheckout(checkout, entry.worktree, checkoutSpace);
      if (!released.ok) return toolError(released.text);
      checkoutLine = ` ${releasedCheckoutLine(entry.worktree, released.removed)};`;
    }
    // S17: `retire` reaches the whole subtree — the target's pane and everything below it,
    // enumerated and killed bottom-up by piher and confirmed with a fresh snapshot, because the
    // core's cascade returns only the target's terminal and its completion is not observable (the
    // plan's U1). A worker has no descendants, so its retire reads exactly as before.
    const reap = await reapSubtree(control, entry.gen.paneId);
    // The record survives the pane so the decision is durable: `list` and the refusals answer from it.
    writeRetireRecord(recordCwd, entry);
    // S17: the answer states what the reaping READ, not what it hoped. A cascade's completion is
    // not observable from the call that causes it (the plan's U1), so the only basis for "its
    // subtree went with it" is a read of the subtree that came back empty — and when no read did,
    // the sentence says so instead of reporting a count as if it were a clean tree.
    const subtreeLine = reap.unverified
      ? ' Its subtree could not be enumerated, so what it had below it is unaccounted.'
      : reap.stillRunning.length > 0
        ? ` ${reap.stillRunning.length} worker${reap.stillRunning.length === 1 ? '' : 's'} still`
          + ` listed below it after the retire (${reap.stillRunning.join(', ')}): the retire did not`
          + ' reach them.'
        : reap.emptiedInRead !== null
          ? reap.killed.length > 0
            ? ` Its subtree went with it: ${reap.killed.length} `
              + `worker${reap.killed.length === 1 ? '' : 's'} retired, and read `
              + `${reap.emptiedInRead} of its subtree found nothing below it.`
            : ''
          : ` Its subtree is not confirmed gone: ${reap.reads} read${reap.reads === 1 ? '' : 's'}`
            + ` of it still found workers, ${reap.killed.length} were retired, and anything below it`
            + ' now is outside what this retire could see.';
    const doneText = `Subagent ${taskRef(entry.gen)} retired — pane and tab gone;${checkoutLine} `
      + `retire is final — start a new subagent for further work.${subtreeLine}`;
    return {
      content: [{ type: 'text', text: doneText }],
      details: { paneId: entry.gen.paneId, taskId: entry.taskId, subtreeRetired: reap.killed },
    };
  }

  /** The session's actionable tasks first, then another session's live ones, marked (S13/S23).
   *  A retired or spent row is never printed, and a foreign record whose pane is gone is not
   *  printed at all. Every row shown is probed — the probe feeds the state text (S26).
   *
   *  S9: one directory holds every session's records, so a row outside this session's view is one
   *  of three things (`classifyForeignRow`): this session's own child whose view entry is missing, its
   *  subtree — listed by its own parent, never here — or another session's live work, which stays
   *  visible and marked as it always was. */
  async function executeSubagentList(toolCtx?: unknown) {
    const rows = [...tasks.values()];
    // Every own row is re-read before it is shown: another session may have retired it since the
    // restore, and `list` must drop it on sight, not on the next reload (S24).
    for (const row of rows) refreshFromRecord(row);
    const visible = rows.filter(isActionable);
    const cwd = (toolCtx as { cwd?: string } | undefined)?.cwd ?? process.cwd();
    noteOwnSession();
    const outside = listTaskRecords(cwd)
      .filter((row) => isActionable(row) && !viewIds.includes(row.taskId) && !tasks.has(row.taskId))
      .map((row) => ({ row, kind: classifyForeignRow(row, ownSessions) }))
      // A descendant of mine that another session spawned is that session's to show: hiding it is
      // the whole point of S9 (the root never reads below its child).
      .filter((entry) => entry.kind !== 'subtree')
      .sort((a, b) => a.row.createdAt - b.row.createdAt || (a.row.taskId < b.row.taskId ? -1 : 1));
    const foreign = outside.map((entry) => entry.row);
    const isMine = new Set(
      outside.filter((entry) => entry.kind === 'mine').map((entry) => entry.row.taskId),
    );
    const probes = new Map<string, AliveProbe>();
    const probeRow = async (row: TaskRow, note: boolean): Promise<void> => {
      try {
        const probe = await probeAlive(row.gen.paneId, row.cwd);
        probes.set(row.taskId, probe);
        if (note) noteObservation(row.taskId, probe);
      } catch { /* best effort: the cache below covers a failed probe */ }
    };
    await Promise.all([
      ...visible.map((row) => probeRow(row, true)),
      ...foreign.map((row) => probeRow(row, false)),
    ]);
    const lines: string[] = [];
    const now = Date.now();
    const stateText = (row: TaskRow, obs: Pick<TaskObservation, 'paneExists' | 'agentStatus'> | null): string => {
      const state = describeTaskState(row, obs);
      const span = stateSpanFor(row, state, now);
      return `${state} ${formatAge(Math.max(0, now - span.since))}`;
    };
    for (const row of visible) {
      const cached = probes.get(row.taskId) ?? observations.get(row.taskId) ?? null;
      const head = `${taskRef(row.gen)} [${stateText(row, cached)}]`;
      lines.push(`${head} (${row.kind} · ${row.lifecycle}) ${row.description}`);
    }
    for (const row of foreign) {
      const probe = probes.get(row.taskId);
      if (!probe?.paneExists) continue;
      const head = `${taskRef(row.gen)} [${stateText(row, probe)}]`;
      const mark = isMine.has(row.taskId) ? '' : '[otra sesión] ';
      lines.push(`${mark}${head} (${row.kind} · ${row.lifecycle}) ${row.description}`);
    }
    if (lines.length === 0) {
      // An empty board hereafter a restart is not proof nothing was spawned: the spawn index names
      // this workspace's earlier children even when their records did not restore. Say so, so an
      // empty list is never read as \"the pane closed\" and answered with a duplicate spawn.
      const indexedLive = readSpawns(cwd).filter((ref) => {
        const row = readTaskRecord(ref.cwd, ref.taskId);
        if (row === null || !isActionable(row)) return false;
        // A pane already probed gone is not may-still-be-live; an unprobed one is the warning case.
        return probes.get(row.taskId)?.paneExists !== false;
      });
      const text = indexedLive.length === 0
        ? 'No subagents started (from this session view).'
        : `No subagents in this session view, but the spawn index names ${indexedLive.length} earlier spawn(s) from this workspace whose panes may still be live \u2014 check the agents view before spawning a replacement.`;
      return { content: [{ type: 'text', text }], details: {} };
    }
    return { content: [{ type: 'text', text: lines.join('\n') }], details: {} };
  }

  const spawnAction = createSpawnAction({
    client,
    terminal: control,
    env,
    subSemaphore,
    tasks,
    panes,
    writeRecord,
    appendView,
    dropTask,
    boots,
    notifySpawnFailed: injectNotice,
    git,
    checkout,
    checkoutSpace,
    session,
    spawn,
    poller,
    getSessionId: d.getSessionId,
    getAgentBase: selfAgentBase,
    getSelfManifest: selfManifest,
    getLevelCeiling: spawnCeiling,
  });

  /** The starts are spaced, not serialized (see `spawn-queue.ts`): a burst of delegations is six boots
   *  spread over a few seconds instead of six provider sessions bootstrapping in the same one. A spawn
   *  never waits out another spawn's readiness budget — admission says it must not. */  const serializeSpawn = createSpawnSerializer(spawnIntervalMs);

  const executeSubagentSpawn = (
    params: Record<string, unknown> | undefined,
    toolCtx: unknown,
  ): Promise<unknown> => serializeSpawn.run(() => spawnAction(params, toolCtx));

  const outputActionDeps = {
    client,
    terminal: control,
    resolveEntry: (rawId: string, cwd?: string) => {
      const resolved = resolveSubEntry(rawId, cwd);
      if (!('error' in resolved) && !resolved.foreign) refreshFromRecord(resolved.entry);
      return resolved;
    },
    outputCursors,
    nextRevision: (paneId: string): number => {
      const next = (outputRevisions.get(paneId) ?? 0) + 1;
      outputRevisions.set(paneId, next);
      return next;
    },
    // Transcript fallback: small worker panes show only the opaque status overlay, so the pane delta can never
    // carry the final report. The resolver tries the terminal's live `hresume` report first (S18) and the
    // session this row already carries second; the report only counts when the terminal carries this task's
    // `piher.task` label, so a reused address contributes no candidate at all.
    readFinalReport: async (paneId: string, entryCwd: string, preferred: string | null) =>
      (await session.readTurnClosing(paneId, entryCwd, 0, preferred)).text,
    writeRecord,
  };

  const ACTIONS: Record<string, (params: ToolParams, toolCtx: unknown, onUpdate?: (u: unknown) => void, signal?: AbortSignal) => Promise<unknown>> = {
    spawn: (params, toolCtx) => executeSubagentSpawn(
      params?.taskId === undefined ? params : reuseBrief(params, toolCtx),
      toolCtx,
    ),
    resume: (params, toolCtx) => executeSubagentResume(params, toolCtx),
    list: (_params, toolCtx) => executeSubagentList(toolCtx),
    send: (params, toolCtx, _onUpdate, signal) => executeSubagentSend(params, toolCtx, signal),
    interrupt: (params, toolCtx) => executeSubagentInterrupt(params, toolCtx),
    output: (params, toolCtx) => executeSubagentOutput(params, toolCtx, outputActionDeps),
    suspend: (params, toolCtx) => executeSubagentSuspend(params, toolCtx),
    retire: (params, toolCtx) => executeSubagentRetire(params, toolCtx),
    help: async (_params, toolCtx) => {
      void toolCtx;
      return {
        content: [{ type: 'text' as const, text: `${SUBAGENT_MANUAL}\n\n${agentCatalog(selfAgentBase())}` }],
        details: {},
      };
    },
  };

  scoped.registerTool({
    name: 'subagent',
    label: 'Subagent',
    // B4: the model picks tools from the system prompt's snippet/guideline surface; delegation
    // decisions are made here, so state them rather than hoping for recall.
    promptSnippet: 'subagent: delegate a self-contained task to a pi worker pane (spawn/send/output/list/interrupt/resume/suspend/retire/help).',
    promptGuidelines: [
      'Use subagent for self-contained work whose result is what matters: output that would flood this context, long builds/test runs, or independent parts of a bigger change that can run in parallel.',
      'The worker does not see this conversation: put paths, acceptance criteria, the test command and what to report back into the prompt.',
      'Pass agentId, taskId, message and max_chars as top-level arguments, not inside a parameters object.',
    ],
    description: SUBAGENT_DESCRIPTION,
    parameters: Type.Object({
      action: Type.Optional(Type.Union([
        Type.Literal('spawn'),
        Type.Literal('resume'),
        Type.Literal('list'),
        Type.Literal('send'),
        Type.Literal('interrupt'),
        Type.Literal('output'),
        Type.Literal('suspend'),
        Type.Literal('retire'),
        Type.Literal('help'),
      ], { description: 'Default spawn' })),
      description: Type.Optional(Type.String({ description: '[spawn] Pane label' })),
      prompt: Type.Optional(Type.String({ description: '[spawn] The complete self-contained task; omit it and pass taskId to reuse that task stored brief' })),
      cwd: Type.Optional(Type.String({ description: '[spawn] Existing directory or worktree to run in (absolute or workspace-relative)' })),
      worktree: Type.Optional(Type.String({ description: '[spawn] Name of a checkout piher creates for the worker (branch of the same name); mutually exclusive with cwd' })),
      agent: Type.Optional(Type.String({ description: '[spawn] Agent manifest name; action help lists the manifests available here (description, tools, lifecycle). Unknown names are display labels only' })),
      tab: Type.Optional(Type.String({ description: '[spawn] Task tab to join or create (default: grouped by worktree)' })),
      blocking: Type.Optional(Type.Boolean({ description: '[spawn] Whether you need this reply to advance (default true). false = background work: its settlement is stored silently without waking you, and joins your next turn; you are woken only if it blocks or fails, or when it is the last thing still running' })),
      allowed_tools: Type.Optional(Type.Array(Type.String(), { description: '[spawn] Extra tools on top of the agent baseline' })),
      taskId: Type.Optional(Type.String({ description: '[spawn|resume] Task id as printed by list: on spawn it reuses that task stored brief, agent and checkout (the recovery for a spawn that failed to get going); on resume it revives the task' })),
      agentId: Type.Optional(Type.String({ description: '[send|interrupt|output|suspend|retire] Slug, pane id, or slug@paneId as printed by spawn/list' })),
      message: Type.Optional(Type.String({ description: '[send] Follow-up message' })),
      max_chars: Type.Optional(Type.Integer({ description: '[output] Output cap (default 6000, 100-16000)' })),
      full: Type.Optional(Type.Boolean({ description: '[output] Return the whole pane buffer instead of the latest lines (default false)' })),
    }),
    outputSchema: SUBAGENT_OUTPUT_SCHEMA,
    // B2: `action` is optional in the schema; normalize it so the validated arguments and the
    // code path never disagree and `spawn` is explicit in logs.
    prepareArguments: (args: unknown) => {
      const rec = flattenToolParams(args && typeof args === 'object' ? args as Record<string, unknown> : {}) ?? {};
      const hasAction = typeof rec.action === 'string' && rec.action.trim() !== '';
      return hasAction ? rec : { ...rec, action: 'spawn' };
    },
    async execute(toolCallId: string, params: ToolParams, signal: AbortSignal | undefined, onUpdate: ((update: unknown) => void) | undefined, toolCtx: unknown) {
      void toolCallId;
      const flat = flattenToolParams(params);
      const action = typeof flat?.action === 'string' && flat.action.trim() ? flat.action.trim() : 'spawn';
      const handler = ACTIONS[action];
      if (!handler) {
        return toolError(`Error: unknown action "${action}" (valid: ${Object.keys(ACTIONS).join(', ')})`);
      }
      return attachSubagentStructuredContent(action, await handler(flat, toolCtx, onUpdate, signal));
    },
  });
}
