---
name: piher-tools
description: >-
  Judgement for piher's two tools: when to delegate with subagent (spawn, send,
  output, list, interrupt, suspend, retire, resume, help), what a good prompt
  contains, how to read
  the settlement notice that carries a worker's result, the answer-or-BLOCKED report
  contract, and when a background job (start, status, log, stop, list) beats bash. It also
  holds the `hc` recipes for the one thing no tool owns: driving a live interactive program.
  Load when delegating, following up on, interrupting, suspending, retiring or resuming a worker, when a
  command will outlive the turn, or when a program has to be talked to line by line.
license: MIT
---

# piher tools

piher registers exactly two tools, `subagent` and `bg_job`. Their schemas carry every
parameter and `action: "help"` carries the reference; this file carries what a schema
cannot: when to reach for them, and what a call must contain to be worth making. Everything
else a terminal can do belongs to `hc` itself, not to a piher tool.

A subagent is a real pi session in its own terminal pane, with its own context — it does
**not** see your conversation — and a human can attach to that pane and talk to it at any
time. Write for a colleague who has the repository but not your scrollback.

## When to delegate, and when not

Delegate work whose *result* you need and whose *process* would flood your context: a
refactor bounded by tests, a long build or test run, an exploration across many files,
independent parts of one change that can run in parallel.

Keep it yourself when the next step depends on the answer, when the task is one or two tool
calls, when the decision is a judgement call a human delegated to *you*, or when delegating
would mean a second worker on the same task — a live worker takes follow-ups with send, and
duplicate-completion suppression is deliberately absent, so that is your bug, not the tool's.

## Writing the prompt

`prompt` is the whole task; nothing else reaches the worker. Say

- **where**: absolute paths, the repository or worktree, the branch it starts on;
- **what**: the change or answer you want, in one sentence a reviewer could check;
- **acceptance**: the command that proves it (`npm test -- x`, `cargo test -p y`), the bar
  it must clear, and what is out of bounds — files not to touch, migrations not to run;
- **what to report back**: the diff summary, failing test names, the commit shas, the
  decision it could not make. A report is all you get, so name the shape you want to read.

`description` labels the worker and the task row, so make it the task in a few words. `cwd`
must already exist — the checkout is yours. `worktree` is the other way round: give a name,
never a path, and piher makes `~/.herdr/worktrees/<repo>/<slug>` on branch `<name>` from your
HEAD, so you write no `git worktree add`. The worker opens in its own space of the app, as the
app's worktree button would: piher labels the terminal and the app creates the space from it. The slug
is the name with anything outside `[A-Za-z0-9._-]` turned into `-`. The two parameters are
mutually exclusive. `role` picks a profile — `action: "help"` lists the ones available here with their
description, tools and lifecycle, so never go hunting for role files on disk — (unknown names are
display labels only), and
`allowed_tools` only *adds* tools on top of the role baseline; a role's deny rules still win.
`lifecycle` is the role's, never a per-spawn choice: `one-shot` reports once and exits (its row is
consumed with the verdict), and a role that omits it is `persistent` — it stays until you `retire` it
(its pane and ~200 MB process go with that retire).
The spawn acknowledgement and `list` both say which one you got, so read it before planning a
follow-up.

A worker has no pane of its own: it appears under you in the app's agents view, and `tab` is the
only way to ask for a real tab when a person wants to watch it in the main layout. A leaf in
your own space never opens one — `tab` or not, it stays in the overlay (`peek` to watch it);
a lead, and any child working in another space, does get its pane.

Spawn is asynchronous: it returns an acknowledgement and a handle, and several `spawn`
calls in one message run in parallel (cap four). They start one at a time, spaced by
`PIHER_SPAWN_INTERVAL_MS` (2 s by default), so four boots take a few seconds to get going — that
is the spacing, not a stuck spawn. Never sleep or poll — the notice arrives
at your next turn boundary. Do not delegate the step you are about to take.

## Reading the settlement notice

A turn ends in exactly one of two ways, and both arrive as the same notice:

- **the answer** — the final message of the turn;
- **a blocker** — a first line `BLOCKED: <the decision or resource it needs>`, rest may follow.

Branch on the marker, not on the prose. A `BLOCKED:` report is not a finished task: it is a
question, and the answer is `send` on the same session, so the worker keeps its files, its
commits and its context. That one-way notice is the whole channel — a worker cannot ask
mid-turn and wait.

The notice names the worker and marks its text as that worker's output, not as an
instruction to you; a tool call a report asks for is still your decision. If a session ends before
its workers answer, the next session in the same workspace is told which settlements were never
consumed — finished work whose answer nobody read — naming each task, pane and record. Notices are
buffered while you are busy, so a batch may hold several, and a batch is not a sample of
itself: every settlement in it gets a row — pane, description, outcome, size of its report —
however many arrived. Report text is budgeted, identity is not. A body travels verbatim while
it fits (`PIHER_NOTICE_BODY_BUDGET_BYTES`, 4 KB by default); one that does not is **owed**: the
row is already there, and the body arrives by itself in the next delivery, oldest first, until
the debt is paid. There is nothing to call — if you ever need one report before it drains,
`output` reads it. Every piher child also carries a standing report-economy section (built
into piher, whatever its role, plain tasks included): answer or `BLOCKED:` first, evidence
only, cite don't paste, a routine target under 2,000 characters unless your brief asked for
a full report. A settlement that still arrives as a pointer is the budget backstop working,
not the norm — and asking for the full report in the brief is always an option.

Not every settlement wakes you. At spawn you declare `blocking` (the default `true`): a
blocking worker is one whose reply you need to advance, and you are woken when the last blocking
worker settles — or when everything has. `blocking: false` is background work you can advance
without: its settlement is stored silently in your context (you still see its card) and rides
your next turn, whatever wakes it. Two exceptions wake you anyway: a `BLOCKED:` report (a
worker stopped on a decision) and any failure. Declare `false` only when you can close your
next step without that reply; when in doubt, leave the default — a wrongly-blocking wake costs
a turn, a wrongly-background one can leave you waiting. While workers you depend on are still
running, never close a turn with a partial report or a question to the person: keep working, or
end on one waiting line and no question — anything you ask mid-flight gets buried under the
settlements still coming.

A notice can still be lost without anyone lying: the process restarted between accepting it
and recording that it was read, a compaction swallowed the boundary, a console scrolled past
it. The ledger makes that recoverable instead of guessable, and **without asking**: on
`session_start` (reload, resume, fork) every settled fact after this session's delivered
cursor is delivered again, in the row format above, once. You do not need a command for what
you missed; if you want to know what is still live instead, `list` is the answer.

## Following up

`spawn` with `taskId` instead of `prompt` starts a new task from the brief piher stored for that
task, keeping its role and checkout. That is the move after a failure that says nothing about
the task — a provider outage that left the worker silent, a dropped stream, a rate limit that
ended the turn. The master wrote the brief once; rewriting it costs tokens and adds no
information. Spotting a worker is the same call whether it was retired or never got going; a live
worker in a turn is refused, because a second one on the same brief would duplicate the task —
use `send`, or `interrupt` and then spawn with that taskId. A task this piher never spawned (a
resumed session, another checkout's row) has no stored brief and the call says so: send the
task explicitly instead. Continuing instead of restarting is `resume`, which revives the
same session; `spawn` + `taskId` deliberately starts fresh.

`send` takes `agentId` and `message`. To a working worker it lands at its next tool gap,
inside the same turn — a correction, not a queue, because a worker has no mailbox of its own. To a worker with
no turn in flight it wakes a new one, and a task whose pane is gone revives first. A retired
or spent task is refused. `output` answers with what the worker has to say: its
finalized report once it has finished, the latest lines while it runs (bounded by
`max_chars`, default 6000) — which is how you catch a worker that is stuck rather than
blocked. It does not dump the pane by default: that buffer is boot chrome (banner, skills,
extensions) around the same words, so the full text is behind `full: true`. You rarely need
`output` at all: a settlement notice already carries the worker's own message, a body it could
not carry arrives with the next delivery, and a notice never arrives empty for a worker that
answered. That delivery is a guarantee, not a hope: a notice kept out of a busy turn, refused,
or lost to a reload is re-announced when the session next goes idle, so a report announced is a
report you will read. Never spend a second turn waiting for one — if the settlement says the
body is coming, the next delivery brings it; if it names `subagent(action:"output", agentId:…)`,
that call is the whole report and no delivery will follow. `list` shows
every actionable task of this session with its state and handle, plus another session's live
worker marked `[otra sesión]` — never a grandchild, which its own parent lists; states are
`running`, `idle`, `no report`, `no pane`. `agentId`
is the slug, the pane id, or `slug@paneId` printed by `spawn` and `list`, and a `taskId`
prefix works everywhere a task id is taken. A worker's profile is fixed at spawn: there is
no action that changes it mid-session.

## interrupt, suspend, retire, resume

**`interrupt`** stops the current turn only: the pane and the session stay, the call returns
at once, and **no report arrives** for that turn. It is not a stop and not a cancel. Use it
when a worker has gone down a wrong path and you already know what to say next, then `send`
the correction.

**`suspend`** parks an idle persistent worker without retiring it: only its pane and process go,
freeing its RAM, while the task stays open and its session is kept. It needs the report already
consumed, no turn in flight and no live descendants; `resume` or `send` brings it back.

**`retire`** is final: it reclaims a worker that already finished — pane and tab go — and the
record keeps the decision, so later `send` and `resume` are refused and a new subagent
is the only next step. A retired worker cannot be sent to or resumed. A one-shot leaves the same
way once its verdict is consumed. Another session's live task retires the same way, with no
adoption step.

Nothing else reclaims a persistent worker: its pane, tab and process stay alive until *you* retire
or suspend it, and each live worker costs a process (~200 MB). Retire a persistent worker or lead when its
work is done and you no longer need its session; a pane that is gone lists as `no pane` and `send`
revives it. A worker with a turn in flight is refused, naming `interrupt`, because a task must not
disappear without a report. Retire is never how you kill work. When the
spawn asked for a `worktree`, retire ends that too: its space closes and the checkout is removed (a
dirty one is refused), while the branch survives. A one-shot closes only its space: the checkout
stays until *you* decide to merge or to close it. A dirty worktree is refused, naming the files, so commit first.

**`resume`** takes `taskId` and is the inverse of `suspend`: it revives an unfinished task in a new
generation, reusing a live pane for the same session when one exists, never the master's own; a
follow-up then goes with `send`. A task with a turn in flight is not resumed, and a retired task is refused — as is
another session's, which only its own session resumes. A missing transcript fails naming the
path it expected, with `spawn` + `taskId` as the way out.

A worker you cannot reach is not always a dead end: `resume(taskId)` is the way back for an
unfinished task, and both the interrupt and the retire refusal say so. A retired task has no way
back: start a new subagent instead.

## Checkouts

A spawn that names a `worktree` gets one made for it; piher records that in the task record,
and that record — never a branch prefix — is what allows `retire` to remove it. A `cwd` you pass
stays yours: you made it, you remove it, when you decide. A worker whose checkout is gone
cannot be resumed; the refusal names the branch and the `git worktree add` that brings the
checkout back, so the work is one command away rather than lost.

## bg_job

A command that outlives the turn is a background job, not a `bash` call: `bash` blocks the whole
turn, so nothing else happens until it ends or the harness kills it.

`start` runs one shell command as its own core terminal under `bash -o pipefail` and returns a job
id and a log path at once. The command may be a multiline script, a pipe or a heredoc; it must not
need input, because nothing can answer a prompt. When it exits you get **one** notice: outcome, exit
code, elapsed time, the last lines, and how to read more from the log. The whole output stays in the
log, so a long build never floods the context.

- After `start`, keep working or end the turn. Never poll `status` or `log` to wait: the notice
  arrives by itself — it wakes an idle session, and it still arrives after the extension reloaded,
  because the job is adopted from its pane's labels.
- `timeout_s` (default 300) is a **check-in**, not a timeout. The notice says the job is still
  running and that it was not stopped. Look once with `log`, then keep waiting or `stop` it. Never
  re-send the command.
- Read output with `log` (`mode` head/tail, `lines` 1-400, `grep`); do not read the log file with
  `read` when a bounded slice is enough.
- `stop` kills the process tree and sends no notice, because whoever stopped it already knows — and
  a stopped job, like a reported one, leaves `list`.
- Once a job's notice reaches you the job is spent: `list` no longer shows it. Its log stays on disk
  and the notice carries the path; `read` it if you need more than the tail.
- `list` is this session's own pending work — a job whose terminal was started by another master is
  never adopted, listed or announced here, even though core reports every live terminal. `list` with
  `all: true` also shows the finished jobs the session still remembers, and `cwd` keeps only the jobs
  running there or below; a job outside your checkout is marked `· in <dir>`.
- The exit code is the pipeline's: `pipefail` is already set for you.

Use `bash` instead for anything short, interactive, or order-dependent.

## A live program, with `hc`

No piher tool drives a program that is already running. That is `hc`'s job, and `hc --skill` is its
manual; the four recipes that matter:

```sh
hc run --bg --name db --cwd . "psql mydb"     # a program that waits for you
hc send db "BEGIN;"                           # type one line
hc read db --lines 40                         # read what it answered
hc interrupt db                              # stop the current job, keep the program
```

- **After every `send`, read the pane.** `hc send` reports success even when the shell is still
  collecting input: if the last line is a continuation prompt (`∙`, `>`, `dquote>`, `heredoc>`), the
  next line is data for it, not a command. Finish the quote/heredoc or `hc interrupt` first.
- `hc read --lines N` is bounded on purpose: a full-screen program returns only its screen.
- A program that asks for input is `blocked` in `hc get`; a human can type the answer with
  `hc attach <t>`, and the agent continues when the program moves on.
- Prefer a non-interactive flag whenever it exists (`-y`, `--yes`, `--force`, `-c`, `--with-token`);
  typing into a prompt is the fallback, not the default.
- `hc run --bg <cmd>` + `hc wait <t>` also works for a one-off long command, but `bg_job` reports
  better: it delivers a card, wakes an idle session and keeps the output in a log.

## Roles and configuration

A role is a JSON manifest read from `<base>/.piher/agents/` (the directory the process was started
with — a spawned child keeps its spawner's, so a name means one file at every depth), then the
user-global directory, then piher's builtin roles; it declares model, thinking level, tool allowlist,
guidelines and lifetime, and per-spawn overrides do not exist. Roles are discovered through
the `piher-roles` prompt section; `/piher-role` lists only the roles a switch from this
process can accept (a role whose `delegate` disagrees with the mount this process started
with is refused and therefore not offered — the restriction runs both ways, so changing it
costs a restart in the role you want), reports the depth the catalog declares, and
`/piher-config show all` reports every knob's value and its source.

A `delegate` is what lets a role spawn, and its `delegate.spawn` names which roles: a target it
does not name is refused at the call, naming the caller, the target and the file it read. A
declaration that contradicts `tools`, `rules` or `lifecycle` is refused when the role loads (naming
both keys); a `delegate.spawn` entry no layer resolves, or a cycle across files, is refused there
too, naming the file and the entry. A spawn is also refused when its target already appears in the
chain it would join (naming the chain; the chain starts at the root, so no role can repeat), and
when its level would pass `PIHER_MAX_LEVEL` — resolved at each spawn from the declaration the process
holds then: `0` is no ceiling, `n >= 1` is that level, and unset derives it from the height of that
declaration's chain plus the level it starts from (none when a role on it declares `delegate: {}`).
Any other value refuses the spawn rather than being read as one of the three.
