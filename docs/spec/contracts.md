# Tool contracts

What each `subagent` action promises, what it writes, and the refusals that must survive the refactor.
Existing user-facing strings are kept where they already say the right thing; a string that mentions a
removed concept (`settled`, the ledger, `/piher-tree`) is rewritten.

## Refusals (kept verbatim where they already hold)

- Retire on a worker with a turn in flight:
  `Error: subagent <ref> is still running — retire only reclaims a worker that already finished, and a task must not disappear without a report. Use action "interrupt" to stop its current turn (the pane and its session stay), then retire it once it settles.`
  → the trailing sentence loses "once it settles" with S12; it becomes `…then retire it once it has finished.`
- Retire on an already retired task:
  `Subagent <ref> is already retired (pane and tab gone); action resume with taskId <taskId> revives its session.`
  → **changes**, because S9 makes `retire` final: `Error: task <taskId> was retired by the master; retire is final, so there is nothing to resume or send to. Start a new subagent for further work.`
- Resume or send on a retired task: the message above.
- Resume on a spent one-shot:
  `Error: task <taskId> was a one-shot and already delivered its verdict; there is nothing to resume. Spawn a new one-shot for new work.`
- Resume whose transcript is gone: names the task, the path it expected, and offers `spawn` with that `taskId` as the way out.
- Resume with no session anywhere (P5). Three shapes, each asserting only what its read established:
  `Error: task <taskId> cannot be checked for a session right now: the core did not answer for its
  terminal <paneId> or its settlement document, so no session could be read. Try action "resume" again
  once the core answers.` · `Error: task <taskId> has no session to resume: <what the terminal read
  established>, <what the document read established>, and its record carries none — reviving it would
  start a fresh conversation. Use action "spawn" for new work, or spawn with taskId <taskId> to start a
  new task from the same brief.` (the terminal clause is one of `it has no terminal left`, `its core terminal is gone`, `its
  core terminal <paneId> is not its own (<why>)`, `its core terminal reports no session`; the document
  clause is one of `its settlement document reported no session`, `the settlement document at its address
  belongs to another task`, `the document at its address is not a report piher can read`, `it has no
  settlement document`) · `Error: task <taskId> cannot be resumed: its transcript <path> is gone, and
  reviving it would start a fresh conversation that knows nothing of the task. Spawn with taskId <taskId>
  to start a new task from the same brief, or action "spawn" for new work.`
- Ownership of a terminal is a fact piher wrote there: the `piher.task` label set at spawn must name the
  task. An address, and a missing `parent`, are never evidence of ownership (`S18`, `S26`).
- Unknown id: `Error: unknown subagent id "<raw>" (see action list)` — printed only after the view, the
  records of this repository, and the id forms of S17 have all missed.

## spawn

Input: `prompt` (complete brief) **or** `taskId` (the stored brief of that task), `description`, `agent`,
`cwd` | `worktree`, `tab`. Writes one record and appends its id to the view, then answers with
`started subagent <slug>@<paneId> (task <taskId>, …)` and returns. The prompt is stored beside the user's
agent directory, so a relaunch after a failure carries the brief without the master writing it again.

## list

One line per row, `<slug>@<paneId> [<state>] (<kind> · <lifecycle>) <description>`, where the state text
derives from the three predicates plus the observed status:

| situation | state text |
|---|---|
| turn in flight (core says working/blocked) | `running` |
| no turn in flight, report consumed | `idle` |
| no turn in flight, no report consumed | `no report` |
| pane gone, task unresolved | `no pane` |
| another session's task, pane alive (**S13/S23**) | the same line, prefixed `[otra sesión] ` |

Three cases decide what a row outside the session view is, by the delegation chain the record carries
(`piher` delegation-depth S9): **mine** — a child of this process whose view entry was lost, listed as
one of my own; **my subtree** — a descendant of a child, listed by its own parent and never by an
ancestor; **another session's** — a row whose chain never touches a session this process has run
under, listed on the line above. A row written before chains existed has no chain and stays visible
rather than being hidden; a restarted process has no subtree view, so rows of its previous run read
as another session's, which is what it can honestly claim.

A retired or spent row is never printed. Empty answer: `No subagents started (from this session view).`

## send

`agentId` + `message`. Live pane: steered at its next tool gap (`Message sent to subagent <ref>.`). Pane
gone and the task is unresolved: a new generation is revived first, then the text is delivered. Retired or
spent: refused.

## output

`agentId`, `max_chars` (100-16000), `full`. Reads the transcript; a finished turn yields its final report,
a live one the latest lines. Never writes a document.

## interrupt

`agentId`. Stops the current turn only; the pane, the transcript and the record stay. A task with no turn
in flight is refused, naming `retire` (the natural next step) rather than a wait.

## retry

`agentId` or `taskId`, no message. Same task: resend the stored brief. Retired task or spent one-shot: a new
task with the same brief, agent and checkout. No stored brief: refused, naming `send`.

## retire

`agentId`. Refuses a turn in flight (above), otherwise retires the pane and tab, releases the checkout when
the spawn created one, and writes `retiredAt`. The record survives, so the answer of a later `retire` is the
finality message above.

A task that belongs to another session is retired the same way, with no adoption step: the record write **is**
the decision, and the owning session drops the row on its next read (**S24**).

## resume

`taskId` (prefix accepted). Requires an unresolved task whose transcript still exists. Revives a new
generation in the checkout the record names and answers with the new ref. Three answers, not two: the
session was restored from the document's own report, the session was restored from the core's `hresume`
label, or there was no session and the refusal above was printed. The label's `agent` must be `pi` and the
terminal must still be the task's own — an address alone never identifies a conversation (**S18**,
**S26**).

## help

One inline result: the actions, the parameters, and the placement/agent notes. It names the two documents and
the fact that `retire` is final; it no longer mentions a ledger.

## The three texts

The tool `description`, the manual returned by `help`, and the shipped skill in `packages/ext/skills/` are
one document in three places: the existing coverage test extracts actions and parameters from all three and
fails on divergence. This refactor changes vocabulary, not shape, so all three move in the same commit.
