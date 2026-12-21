<div align="center">

# piher

**pi** × h**er**dr — subagents and terminals for [pi](https://pi.dev/), on [herdr-core](https://herdr.dev/).

</div>

`piher` is one pi extension. It gives a pi session two tools — `subagent` and `terminal` — and runs
what they start as real terminals through [herdr-core](https://herdr.dev/) (`hc`), which the optional
**Herdr app** displays as spaces, tabs and panes. A subagent is a separate pi session in its own
terminal: its own context, visible to the person watching, and attachable at any time.

There is no app-side mod. piher writes terminals and labels through core; the app displays them by
its own rules.

## What it is

| Piece | Package | Agent |
|---|---|---|
| **pi extension** | `packages/ext` (npm: [`piher`](https://www.npmjs.com/package/piher)) | Registers `subagent` and `terminal`; starts, reads and reclaims their terminals through core; carries the agent manifests and the task records |
| **herdr-core** | `hc` ≥ 0.1.16 | Terminal server: `terminal.run/read/wait/send/keys/interrupt/label/kill/rm/put`, `file.read/write/edit`, `machine.exec`, `doc.get`/`doc.set` and `events.subscribe`, over its own socket (`HC_TERMINAL_SOCKET`) |
| **Herdr app** | `herdr-app` (optional) | Displays core terminals as spaces, tabs and panes; its built-in sidebar shows agents and raises blocked notifications |

## Architecture

- **One terminal service and one notice service**: the terminal service owns creating, observing,
  controlling and reclaiming every terminal, and both tools are thin surfaces over it; the notice
  service owns the session ledger, the buffer, the wake policy and the body budget for every
  settlement and terminal notice alike. No other module launches or drives a core terminal.
- **One transport, and it is the core's own**: piher dials the `HC_TERMINAL_SOCKET` it inherits —
  core's JSON-RPC 2.0 endpoint — and `HC_TERMINAL_ID` is its own address. Both are injected by core
  and read-only for piher. One connection per request, plus one long-lived `events.subscribe` per
  worker. piher opens **no listener** and owns **no socket, pipe or channel of its own**; nothing
  survives from the private pipe this extension used to run.
- A worker is one `terminal.run {argv, cwd, env, labels: {herdr.space, herdr.tab}, noNotify: true}`
  call. Core starts the program; the app adopts that terminal as an unfocused pane of the caller's
  tab. A **new** `herdr.tab` id makes the app create a new tab — piher never does placement math. A
  spawn that asks for a `worktree` is the one exception on the app side: piher creates the checkout,
  and gives it no pane to live in: the app lists a pane-less worker under its parent in the agents
  view, where a person can peek at it, so a spawn no longer opens a pane beside the master. A worker
  in its own checkout is the exception — it carries a `herdr.space` label and the app creates that
  space from it (the app's worktree button), with the checkout as folder and no focus steal.
- A worker's process ends with its parent; piher closes terminals through `terminal.kill` +
  `terminal.rm`.
- **Status comes only from pi's native OSC 7501 report**, which core stores and the app renders.
  piher never writes terminal status.
- Metadata lives in **terminal labels**, and only ones with a reader inside piher: `piher.lock.<hash>`
  (write-lock beacons), `piher.task` (the task a worker terminal was made for, written at spawn —
  what tells this task's worker from whatever a reused address holds now; spec S26), and
  `piher.terminal` / `piher.terminal.meta` (owned by the terminal tool for adoption after a reload;
  the metadata carries its owner session). `hc get
  <terminal> --json` shows them. A worker's **session identity** comes from the core's own `hresume`
  label, written by the worker's Herdr extension — piher writes no session label of its own.
- Machine-to-machine messages are **core documents**, not a channel of piher's:
  `piher.rep.<address>` for a worker's report and `piher.cmd.<address>` for a steer or a replacement
  request. The core stores them, so neither a core restart nor a master restart loses a report, and a
  command carries the `taskId` it belongs to — an address alone restarts with the core and cannot
  identify a reader. Two keystrokes are piher's and only two: the worker's first task
  (`terminal.send`, with `enter` when the brief stayed in the composer — delivery proven by
  `started: true` or by a turn that began, never by an `idle` sample alone) and `interrupt`
  (`terminal.interrupt` presses the pane's own stop key, `esc` or `ctrl+c`). Everything else leaves
  the pane's keyboard to the person at it, and core's parent notes are disabled for worker terminals
  (`noNotify: true`).
- State arrives through core's `events.subscribe` (`status` / `turn` / `finished` / `labels`); a
  snapshot is pulled only when an event fires or a `missed` event says to resync. Nothing polls a
  worker's state.
- **A settlement is `turn` plus the report document** — never a timer, pane text or a parsed
  transcript. The only timer left in settlement is the silence budget, and what it produces is a
  notice that the worker never reported, not a verdict about what it did.

## The two tools

### `subagent`

One worker = one pi session in one core terminal. `spawn` returns an acknowledgement at once — the
worker's result arrives later, as a settlement notice at the caller's next turn boundary.

| Action | What it does |
|---|---|
| `spawn` (default) | Start a worker from `prompt` (the whole task), `description`, `cwd` **or** `worktree`, `agent`, `allowed_tools`, `tab`. Pass `taskId` instead of `prompt` to start a new task from the brief piher stored for it — the recovery when a spawn never got going, with no brief to retype. Several spawns in one message run in parallel (cap four) |
| `send` | Follow-up steered between tool calls; a task with no pane revives first, a retired or spent one is refused |
| `output` | What the worker printed since the previous `output` call, plus the final report once it has one — the one read for a single report |
| `list` | Every actionable task this session holds, with state, handle, agent and last activity — plus another session's live ones marked `[otra sesión]`. A grandchild is never here: the level that spawned it lists it, so a master reads only its own children |
| `interrupt` | Abort the current turn only — the pane and its session stay, and no report arrives for that turn |
| `resume` | Revive an unfinished task (`taskId`) in a new generation, reusing a live pane when one exists — it continues the session; `spawn` + `taskId` restarts from the brief |
| `suspend` | Park an idle persistent worker: only its pane and process go, freeing its RAM; the task stays open and its session is kept. It needs the report consumed, no turn in flight and no live descendants; `resume` or `send` brings it back |
| `retire` | Reclaim a finished worker: pane and tab go, the record keeps the decision — final for every session. A turn in flight is refused (interrupt first) |
| `help` | The full manual: placement, agent manifests, the two documents, every parameter |

A task is addressed by `agentId`: the slug printed by `spawn`/`list`, the bare pane id, or the
combined `slug@paneId`.

`worktree: "<name>"` makes piher create `~/.herdr/worktrees/<repo>/<slug>` on branch `<name>` from
the caller's HEAD and record the checkout in the task record; repeating it reuses the checkout that
already sits on that branch. The worker then opens in its own app space, the same window the app's
worktree button makes. `retire` ends it: the space closes and the checkout is removed, the branch
survives, and a dirty checkout is refused naming the files. A **one-shot closes only its space** —
the checkout stays, because merging is the master's decision. Closing a space is the one thing that
needs `herdr-app`, and it is best effort: an unreachable window leaves an empty space, never lost work. `cwd` is the other way round: a checkout the caller already has stays the caller's
to remove.

An agent's `lifecycle` decides how long its worker lives — `one-shot` reports once and exits,
`persistent` (the default) stays until the master closes it — and the spawn acknowledgement says
which one was launched. An agent that declares `lifecycle: "one-shot"` is reclaimed once its verdict is consumed,
and leaves `list` with it: a one-shot is spent when its result arrives. `retire` is the same decision
for a persistent worker — after it, the worker, its pane and its process are gone, it leaves `list`
and cannot be resumed. Persistent workers are the master's to retire when their work is done.

### `terminal`

One herdr-core terminal as a background program, reported once when it exits. `run` takes either a
shell line (`command`, run under `bash -o pipefail` so any multiline script, pipe or heredoc works
and the exit code is the pipeline's) or a program (`argv`, run verbatim without shell parsing). Both
tee their output into a permanent log.

| Action | What it does |
|---|---|
| `run` | Start `command` or `argv` in the background (`name`, `cwd`, `machine`, `env`, `labels`, `timeout_s`, `blocking`, `keep`, `rm`, `notify`); returns the `<name>@<id>` handle and log path at once |
| `send` | Paste `text` and submit (`enter`, `if` gate, `force` to answer a blocked program); reports delivery proved by the core (`started`) or unproven, never claiming a bare paste |
| `keys` | Press raw key names (`enter`, `esc`, `up`, `ctrl+c`) for dialogs and TUIs |
| `read` | A bounded `mode` (`screen`/`head`/`tail`) slice of the pane or log: `lines` (1-400), `grep`; reports incompleteness for a working full-screen program |
| `wait` | Block on one `terminal` until `exit`/`idle`/`output` (`until`, `output`, `timeout_s`), or on `children` (`any`/`all`); a timeout is a check-in and leaves it running |
| `interrupt` | Press the stop key and report `stopped`/`exited`/`still_working`; the terminal stays alive |
| `exec` | Run one `argv` program with no terminal on a target `machine` (`cwd`, `env`, `timeout_s`); returns its stdout, stderr and exit code |
| `file` | Read, write or edit a file on a target `machine` (`op`, `path`, `cwd`, `offset`/`limit`, `data`, `edits`); an absent old text refuses and writes nothing |
| `put` | Send a local `path` beside a terminal on a machine and report where it landed |
| `status` | One terminal's state, exit code, elapsed time, pane and log, with the last lines |
| `list` | This session's terminals by default, with state, handle, name, elapsed time and log path; `all` adds other sessions' live terminals prefixed `[otra sesión]`, read-only |
| `kill` | Kill the terminal's process tree; a killed terminal never notifies and leaves `list` |
| `rm` | Remove a finished terminal (a running one is stopped first); a removed terminal never notifies and its log path stays permanent |
| `help` | The terminal manual |

Placement follows the shared space rule: a terminal whose `cwd` lives inside a space carries that
space's `herdr.space`/`herdr.tab` labels, while a `cwd` in no space opens no pane and still runs. A
background terminal survives a reload of the extension: every terminal pane carries its log, start
time, check-in budget and owner session in labels (`piher.terminal`, `piher.terminal.meta`), so the
next mount asks core what is still running, re-arms the watch and reports a terminal that exited
while nobody was listening. Another session's terminal is never adopted, notified or acted on; `list
all` shows its live ones marked `[otra sesión]`, and a subagent worker terminal is never listed by
`terminal`. The session's append-only notice ledger records delivery only after pi accepted the
notice — settlement and terminal facts share that ledger, buffer, wake policy and budget — so an
unread notice is delivered once after a reload, compaction or crash. The notice is
the only thing the model receives: outcome, exit code, elapsed time, the last lines and how to read
more. `blocking` (default true) controls whether an exit notice wakes an idle session; `blocking:
false` stores it silently for the next turn, while a blocked program or a failed run still wakes.
`keep` has core recover the terminal in place after a crash or restart (labels survive, so adoption
finds it); `rm` has core remove the pane on exit while the log path stays permanent; `notify: false`
writes no ledger fact and no notice or wake (exit, check-in or blocked), while still appearing in
`list`, `status` and `read` while it exists — unlike `blocking: false`, which records a silent notice.
`timeout_s` (default 300) produces a **check-in**, not a failure — the terminal keeps running, the
notice says so first, and a check-in never wakes. A program that reports `blocked` produces a
notice that wakes the session even under `blocking: false`, so it can be answered with `send` (`force: true`)
or `keys`, or left to a person with `hc attach`.

## Commands

| Command | Purpose |
|---|---|
| `/piher-config` | Read-only configuration guide: the plane index, `show [agents\|env\|all]` with effective value and source, `check`, `doc` |
| `/piher-locks` | Write locks held by this pane and by live panes — the human view of the `piher.lock.<hash>` labels |

## Agents

An agent is a JSON manifest that decides what a worker is: `model`, `thinking`, `lifecycle`
(`persistent` or `one-shot`), `instructions`, `modelInvocable`, `guidelines`, and a `manifest` of
tool rules (`tools`, `rules`, `unknownTools`) and one delegation key, `delegate`.

An agent whose `manifest` carries `delegate` is a **delegating agent** — no name is reserved for it, so
`project-owner`, `tech-lead` or `coordinator` are all the same mechanism. It mounts the master tree
(`subagent`, `terminal`, its own task list) *and* stays a child of the process that spawned it: it
owes its own settlement to its spawner, which is why depth is what the catalog declares and not a
constant. `"delegate": {}` accepts any agent the catalog resolves; `"delegate": { "spawn": ["reviewer"] }`
narrows that to the agents it names. An agent with no `delegate` key is a worker, unchanged: no
`subagent` tool at all, no tree, same brief, same settlement.

The caller's own file authorizes the edge: a `spawn` whose `agent` the caller's `delegate` does not
name is refused, and the refusal names the caller, the target and the file it read. `rules` grants
tools, never an edge. An agent name also has to be one the chain does not already carry: a spawn whose
target already appears in the chain it would join is refused, naming the chain — that is the loop an
open declaration permits and the files cannot forbid.

The **level ceiling** is the second belt: `PIHER_MAX_LEVEL` bounds how deep a spawn may create a level
(the root is level 1), and it takes three values. Unset means the ceiling is derived at each spawn: the
height of the chain the caller's own declaration names, plus the level it starts from — and when an agent
on that chain declares `delegate: {}` there is no derived bound, so the value is none (the open key's
reported height of 1 is never read as a ceiling). `0` means no ceiling, said out loud. `n ≥ 1` is that
level. Anything else is refused at the spawn, naming the grammar, rather than being read as one of the
three. The number is resolved at every spawn and every revive from the declaration the process holds
then, so an agent file edited between spawns moves it, and the resolved value — a level, or `0` — travels to
the child instead of an absent key a child could derive differently. A spawn past the ceiling is refused
naming the ceiling, the chain so far and the target.

An agent that cannot be used is refused when it **loads**, but the two kinds of refusal say different
things. A **graph fault** names the file and the entry that caused it: a `delegate.spawn` entry naming a
agent no layer resolves, and a cycle across agent files (its path, and the files it read, are printed). A
**contradiction inside one file** names both keys instead, inside the loader's own `agent "X" (<layer>)
failed validation`: `delegate` with a rule that denies `subagent` (naming `rules.subagent`, or
`rules["*"]` when the wildcard is the one denying it), `delegate` while `subagent` is absent from
`tools`, and `delegate` on a `one-shot` lifetime. Only the branch being resolved is walked, so a broken
file nobody names still stops nothing, and the shipped root declares `"delegate": {}` — it names
nothing, so it never walks into a user catalog at boot.

Layers, in order, below one base: `<base>/.piher/agents/<name>.json` → `~/.pi/agent/piher/agents/<name>.json`
→ the bundled `src/agents/`. `<base>` is the directory the process was started with (`PIHER_AGENT_BASE`,
else its cwd) and a spawned child inherits its spawner's base, so an agent name resolves to the same file
at every depth — including a worker placed with `cwd:` or `worktree:`, whose own directory is not where
its agents are read. `master` and `worker-default` are reserved and read only from the bundle. Names are
`[a-z0-9-]+`; a malformed manifest is an error at the layer that holds it instead of silently falling
through.

The caller's model learns which agents exist from a derived `piher-agents` prompt section, not from a
skill file, so an agent added to a directory appears without editing any text. Deny rules are not
bypassable: a denied tool call returns `terminate`, so a batch whose results are all terminating ends
without another model round trip.

### `hc` templates come from the manifests

An agent is declared once, in its manifest. `hc run <agent> "task"` needs the same agent as a Markdown
template in `~/.config/herdr-core/templates/<agent>.md`, so those files are **generated**: the
frontmatter (`name`, `description`, `command`) is the manifest's model, thinking level and tool set,
and the body is the standing brief. Regenerating rewrites only the frontmatter and keeps a
hand-written body, and an integration test fails when the two disagree — the drift that once had
`subagent spawn {agent:"reviewer"}` and `hc run reviewer` launching different models.

## The task documents

One spawned worker is one task, and a task is three things: one record per task under the
agent dir at `<agentDir>/piher/repos/<repo>/tasks/<taskId>.json`, keyed by the repository's
**main** checkout — a worker in a linked worktree records into the repository, never into the
worktree, and the repository itself never gains a `.piher/` directory from delegation — this
session's notice ledger beside it (one append-only file holding both settlement and terminal
notice facts), and this session's view. Liveness is observed, never
stored: `list` shows `running`, `idle`, `no report` or `no pane` from live probes, not from a
saved status. `retire` is final for every session, so further work always starts a new
subagent. Outside a git repository each directory keeps its own keyed directory under the
agent dir, so delegation stays durable there too. (`PIHER_TASKS_DIR` overrides the directory.)

The session notice ledger (`settlement-<sessionId>.jsonl`, kept for the existing task-document
layout) is append-only, one line per fact, and its cursor is written **only after pi accepted the
message**: a crash, a `/reload` or a compaction re-delivers what was never read instead of losing
it. Every fact carries its source and dedupe key — a settlement by (`taskId`, `at`), a terminal
notice by its notice key — so a repeat is recognisable rather than silent. A report outlives its
pane, its record and a core restart, and `output` reads one on request.

On the parent side, a finished worker's result arrives as a notice that names the worker and marks
its text as that worker's output; while the parent is busy, notices are buffered and a batch holding
settlements and terminal notices prints one row per notice. Report and terminal-tail text is
budgeted per delivery — 4 KiB inline — and identity, including the log path, is never budgeted;
past that budget a body is **owed, not lost**: the row always arrives, and the body follows in the
next delivery, in arrival order, until the debt is paid; a body bigger than one delivery travels
whole and alone instead. There is no session-lifetime ceiling. A compaction pauses the
buffer, so a settlement that lands mid-cut is delivered after it, with a roster of running,
settled-unread and failed tasks riding the same message.

A worker is a real pi process, measured here at a median 212 MB RSS: about twenty fit this machine
and forty do not. The extension states that limit instead of hiding it.

## Install

### Requirements

- Node ≥ 22
- pi ≥ 1.4.0 (`@earendil-works/pi-coding-agent`) — its native OSC 7501 program-status reporter is the
  only status source
- herdr-core ≥ 0.1.16 (`hc`) — `curl -fsSL https://releases.herdr.dev/core/install.sh | sh`
- Herdr app (optional) — without it pi still runs and piher still spawns workers; you just cannot
  watch them in a window

### Install

piher is one pi package — the extension and its skill in one — so pi owns installing, updating and
removing it:

```sh
curl -fsSL https://releases.herdr.dev/core/install.sh | sh   # herdr-core, once
pi install npm:piher                                         # the extension
```

| Task | Command |
|---|---|
| Update | `pi update --extensions` |
| Remove | `pi remove npm:piher` |
| Version, changelog | pi shows it under *Extension Updates* on the next launch |

Dev mode links a clone instead, so code edits are live:

```sh
git clone <this repo> && cd <this repo>
pi install ./packages/ext
```

piher must be registered in pi from exactly one source: two registrations load the same tool names
twice and pi rejects the duplicate provider at launch. `pi remove` the other source first.

## Scope — what the extension changes

After install, piher is live in every pi session, not only inside a core terminal.

| Surface | Bare `pi` | Inside a herdr-core terminal |
|---|---|---|
| `subagent`, `terminal` | **not registered** | live |
| Worker-terminal rules, write locks, core documents | off | live |
| Agent manifest and its visible-tool layer (`setActiveTools`) | off | on |
| Session entries of the extension's own types | replayed from the transcript | live |

Outside core, a session still replays what it recorded before, so a resumed transcript keeps its
delegation cards. Detection is `HC_TERMINAL_ID` + `HC_TERMINAL_SOCKET`.

## Configuration

Runtime policy is one registry (`packages/ext/src/options.ts`); every knob is milliseconds unless
noted. `PIHER_*` is the only namespace.

| Variable | Default | Purpose |
|---|---|---|
| `PIHER_SUBAGENT_TIMEOUT_MS` | `300000` | Silence budget: how long a worker may say nothing before the master is told it never reported |
| `PIHER_READY_TIMEOUT_MS` | `90000` | How long a spawned pane gets to report ready and take its first message (a dead pane fails fast) |
| `PIHER_COMMAND_PICKUP_MS` | `1500` | Read-back budget of a steering command (`0`: no wait) |
| `PIHER_NOTICE_BODY_BUDGET_BYTES` | `4096` | Report or terminal-tail text one notice delivery carries inline; over it the row goes out and the body is owed to the next delivery |
| `PIHER_GIT_TIMEOUT_MS` | `10000` | git command timeout (worktree creation, status probes) |
| `PIHER_TERMINALS_DIR` | system temp `piher-terminals` | Directory receiving one log file per background terminal |
| `PIHER_WRITE_LOCK` | – | `1` makes a conflicting `write`/`edit` block instead of warn |
| `PIHER_HMR` | – | Dev only: enable the cordis HMR boundary (needs `--expose-internals`) |
| `PIHER_MAX_LEVEL` | unset | Deepest level a spawn may create (the root is level 1): `0` for no ceiling, `n ≥ 1` for that level, unset to derive it from the chain the caller's declaration names plus the level it starts from (none when an agent on it declares `delegate: {}`). Anything else refuses the spawn |

`PIHER_SUBAGENT`, `PIHER_DELEGATE`, `PIHER_DELEGATION`, `PIHER_AGENT_MANIFEST` and `PIHER_AGENT_BASE`
are contracts handed to a child at spawn, not knobs to set by hand: *I am a child*, *I may
delegate*, who delegated me, my agent's manifest, and the agent base. Core's own `HC_*` variables are
core's.

The same values are inspectable in-session, read-only:

```text
/piher-config            # plane index; hands a guided change to the agent
/piher-config show all   # effective value + source per key (env > default; agents are per-file)
/piher-config check      # validation across planes   ·   /piher-config doc → written report
```

See [docs/configuration.md](docs/configuration.md) for the plane map and the "which plane do I edit?"
table.

## Plugin conflicts

pi keeps one provider per tool name and refuses to load a second one, so two extensions that register
`subagent` cannot coexist — the second one is a hard load failure. Do not install alongside another
extension that owns `subagent` (for example `@tintinweb/pi-subagents`, `@minhduydev/pi-subagents` or
`pi-herdr-subagents`), and do not add a second OSC 7501 status reporter for the same terminal.

## Design principles

- **The session transcript is the source of truth**: delegation identity and task records replay
  from session branches, so a restart or a branch switch stays correct. A process's agent manifest is
  fixed at startup; there is no mid-session manifest switch.
- **Event-driven, never poll**: core's `events.subscribe` drives state. The one timer that remains,
  the silence budget, produces a notice, never a verdict about whether a worker finished. A task's
  pane lives until its master closes or suspends it (a one-shot reclaims itself at settlement);
  there is no automatic sweep killing live workers.
- **Zero app-side mod**: piher writes terminals and labels through core; the app decides how they look.
- **One owner per terminal**: every launch, observation and control call goes through the terminal
  service; `terminal` and `subagent` never talk to core's terminal methods directly.
- **PTY input belongs to humans**: machine-to-machine messages travel as core documents; core's
  parent notes are off for worker terminals.
- **Best-effort metadata**: a label or notice failure is swallowed and never blocks the session.

## Repository layout

```
packages/
  ext/             # the pi package (npm: piher): tools, core client, agents, skill
docs/              # install guide, configuration overview, decision index, release process
```

## Development

```sh
npm install --ignore-scripts
npm test                  # typecheck + the whole suite (652 tests, ~25 s)
npm run test:mutation
```

`test/integration/` gathers what spawns a process, opens a socket, touches a real git worktree or
boots the composition root; the rest is pure logic. That is directory order, not a separate command —
the same `npm test` runs both, in about half a minute, and nothing is skipped: every invariant in
[docs/spec/hc-native/invariants.md](docs/spec/hc-native/invariants.md) is closed and pinned by a test
that runs.

## License

MIT
