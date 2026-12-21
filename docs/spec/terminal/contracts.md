# Tool contracts — `terminal`, and `subagent` after the move

What each action promises, what it refuses, and the strings that must survive. `subagent` keeps
`docs/spec/contracts.md` as its contract; this file states only what the terminal layer adds or changes.

## `terminal` actions

Default action is `run`. Unknown action refuses with the valid list, as `subagent` does. A missing or
foreign handle refuses with `unknown terminal "<raw>" (see action list)`; a terminal that belongs to
another session appears only under `all` and is never acted on (S11).

| Action | Input | Promise |
|---|---|---|
| `run` | `command` (shell line, `bash -o pipefail`) or `argv` (no shell); `name`, `cwd`, `machine`, `env`, `labels`, `timeout_s` (check-in, default 300), `blocking` (default true), `keep`, `rm`, `notify` (default true; `false` writes no ledger fact and no notice) | Starts its own core terminal and returns at once with `<name>@<id>`, the log path and how to read it. Both `command` and `argv`, or neither, is refused. Placement follows `space-placement` S1–S6; a cwd in no space opens no pane and still runs. `keep` recovers the terminal in place after a core crash/restart (labels survive, adoption finds it); `rm` removes the pane on exit while the log path stays permanent; `outlive` is not exposed (N8) |
| `send` | `terminal`, `text`, optional `enter` (default true), optional `if` (`idle`\|`working`), optional `force` (answer a blocked program) | Pastes and submits; reports whether a turn began (`started`), never claims delivery from a bare paste; `enter: false` cannot combine with `if`. Empty text is refused |
| `keys` | `terminal`, `keys` (e.g. `enter`, `esc`, `up`, `ctrl+c`) | Presses raw keys; for dialogs and TUIs |
| `read` | `terminal`, `mode` (`screen`\|`tail`\|`head`), `lines` (1-400, default 100), optional `grep` | Bounded screen/history or log slice; says when it is incomplete; never the whole log by default |
| `wait` | `terminal` or `children` (`any`\|`all`); `until` (`exit`\|`idle`\|`output`); optional `output` pattern, `timeout_s` | Blocks until the condition, or reports a check-in (`timeout`) and leaves the terminal running. One wait per call |
| `interrupt` | `terminal` | Presses the stop key, reports `stopped`\|`exited`\|`still_working`; the terminal stays |
| `kill` | `terminal` | Ends the process tree; sends no notice; stopped terminals leave `list` |
| `rm` | `terminal` | Removes a finished terminal; its log path stays permanent |
| `exec` | `argv` (no shell), `machine`, `cwd`, `env`, `timeout_s` | Runs one program with no terminal on a machine; returns exactly what it wrote and its exit code. A local target is refused naming `bash` |
| `file` | `op` (`read`\|`write`\|`edit`), `path`, `machine`, `cwd`, `offset`/`limit` or `data` or `edits` | Reads, writes or replaces exact text on a machine; an `edit` whose old text is not found once is refused and nothing is written. A local target is refused naming `read`/`write`/`edit` |
| `put` | `terminal` (on a machine), `path` | Sends a local file to that terminal's machine and prints where it landed. A local terminal is refused |
| `list` | optional `all`, `cwd` | This session's terminals by default, with state, handle and name, adopted by label after a reload; `all` adds other sessions' live terminals prefixed `[otra sesión]`, read-only (never adopted, notified or acted on); a subagent worker is never listed (S11) |
| `status` | `terminal` | State, exit code, elapsed, pane, log path, last lines |
| `help` | — | The full manual, plus the agent catalog where the caller may delegate |

### Notices (one service, shared with settlements)

- **Exit**: one row per terminal — handle, name, exit code, elapsed, last lines, log path. Wake follows
  `blocking`: `true` wakes, `false` stores silently and rides the next turn; any failure wakes anyway.
- **Check-in**: the run outlived `timeout_s`; it is a glance, not a failure: look once with `read`, then
  keep waiting or `kill`. Never re-send the command.
- **Blocked**: the program reported it waits for input; answer with `send` (`force: true`) / `keys`, or a
  person attaches with `hc attach`. Wakes even under `blocking: false`; a distinct kind/msg notifies again.
- A `rm` terminal never notifies; a stopped one never notifies; an interrupted turn of a worker reports
  nothing (existing S52).
- A notice already delivered is never delivered twice; an unread one is re-delivered once after a reload,
  a compaction or a crash, from the session ledger (S13).

### `bg_job` parity (the tool is gone, the capability stays)

| `bg_job` | `terminal` |
|---|---|
| `start` | `run` (`command` or `argv`, `name`, `cwd`, `timeout_s`) |
| `status` | `status` |
| `log` | `read` (`mode` head/tail, `lines`, `grep`) |
| `stop` | `kill` |
| `list` | `list` |

The exit notice, the check-in wording, the permanent log path and adoption by labels after a reload
survive as behaviour; the `bg_job` name, id prefix (`job-N`), labels and card type do not (N1).

## `subagent` after the move

- Actions, parameters, refusals and the settlement contract are `docs/spec/contracts.md`, unchanged.
- `spawn`, `resume`, `send`, `interrupt`, `suspend` and `retire` create and control their panes through the
  terminal service; no second launch or observe path exists (S2, S17).
- `terminal send` is raw PTY input; `subagent send` is the document-based steer (`piher.cmd.<address>`).
  Both reach the same terminal through different, non-competing channels.
- A worker terminal carries `piher.task` and is never listed or acted on by `terminal` (S11); `subagent
  list` stays its one listing surface.
- A worker's agent manifest still decides its tools (S19): `worker-default` and the user's `worker` allow
  `terminal` and deny `subagent`; `master` and `lead` allow both. A denied `terminal` call terminates the
  batch, as any denied tool does.

## Prompt surface

- The shipped `piher-tools` skill is rewritten to cover both tools: the `terminal` recipes that used to
  live in `hc-shells` (background, readiness by `wait` on output, bounded reads, interrupt then clean up,
  machines) and the `subagent` judgement it already carries.
- `terminal help` and `subagent help` are the manuals; tool descriptions stay one short paragraph each.
- `piher-agents` keeps listing the agents; no shipped text names `bg_job` as a tool.
