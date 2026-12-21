# Design record — terminal layer

Companion to `spec.md` (the contract) and `plan.md` (the split). It records the shape chosen, the
alternatives rejected and why, so the plan cites it and nothing restates it.

## Problem and constraints

piher registers `subagent` and `bg_job` today; the `hc` skill carries terminal control (run, send,
keys, read, wait, interrupt, kill, rm, exec, file, put, machines, background, readiness) as prompt
discipline over the CLI. The user's goal: "piher sea lo que hoy es la hc skill pero perfectamente bien
integrada para pi dentro de herdr app", pre-1.0, with total freedom: "no importa nada legacy … no no
simporta romper nada ni migrar nada". Two tools at most: `terminal` and `subagent`.

Constraints found in the repository and the live core:

- `core-client` already speaks to the core's RPC for run, send, keys, read, waitForOutput, interrupt,
  kill, remove, list, labels, documents and events, but does not expose `on` (machines), `file.*`,
  `machine.exec`, `terminal.put`, `terminal.keep`, the full `terminal.wait` (`output`, `children`), or
  `terminal.run`'s `timeout`/`keep`/`outlive_parent`/`rm`. The core RPC has all of them (`hc schema`).
- `bg_job` already proves the pi-native background shape: argv/`bash -o pipefail`, permanent log, one
  exit notice, check-in, adoption by label after reload, no polling.
- `subagent` already owns tasks, manifests, delegation graph, settlement ledger, report documents,
  worktrees, placement, write locks and the notice buffer.
- `locked-run` is an external workspace script (`~/.pi/agent/bin/locked-run`), not part of `hc` or piher.

## Usage examples (caller-facing)

1. Background build:
   `terminal { action: "run", command: "npm test", name: "tests", cwd: "/repo" }`
   → returns `tests@t42` and a log path at once; later one notice carries exit code and last lines;
   `terminal { action: "read", terminal: "tests", mode: "tail", lines: 80, grep: "fail" }` reads more.
2. Interactive server with readiness:
   `terminal { action: "run", argv: ["bun", "dev"], name: "web", cwd: "/repo" }`
   → `terminal { action: "wait", terminal: "web", until: "output", output: "ready" }`
   → `terminal { action: "keys", terminal: "web", keys: ["enter"] }` for a dialog;
   `terminal { action: "kill", terminal: "web" }`.
3. Delegation (unchanged surface):
   `subagent { action: "spawn", agent: "worker", prompt: "…", cwd: "/repo" }`
   → internally the terminal service creates the pane and delivers the brief; the worker's settlement
   arrives through the same notice service as example 1's exit notice.

## Chosen boundaries and ownership

| Piece | Owns | Does not own |
|---|---|---|
| core (herdr) | terminal identity, liveness, status, exit code, labels, PTY, log capture by tee, documents, machines | what a notice means to pi |
| `core-client` (transport) | one typed call per RPC method, decoding, core errors | terminal policy, ownership, notice planning |
| `terminal-core` (pure) | labels/identity encoding, adoption plan, placement resolution, read bounds, check-in plan, machine address parsing, log path plan | I/O, timers, pi surface |
| `terminal-runtime` (service) | creating/observing/controlling/reclaiming terminals, label writing, event watch, check-in, handoff to notice service | tool schema, subagent task semantics |
| `notice-service` | append-only session ledger + cursor, buffer while busy, wake policy, body budget, delivery rows | producing the facts it delivers |
| `subagent-core` | tasks, generations, briefs, manifests, delegation graph, settlement documents, worktrees | creating or driving panes (uses terminal-runtime) |
| plugins (`terminal`, `subagent`) | tool schemas, action dispatch, `help` manuals, rendering | domain rules (live in the cores) |

Invariants:

- Only `core-client` speaks RPC; only `terminal-runtime` calls its terminal methods. A boundary test
  enforces it.
- No separate terminal record document: core labels carry identity/owner/name/log path/start/check-in
  budget; the log file is the output; the session ledger carries delivery facts. One source of truth
  per fact.
- `terminal send` is raw PTY input; `subagent send` is a document-based steer. Same terminal, two
  channels, no competition.
- Placement (`herdr.space`/`herdr.tab`) is resolved once by the terminal service for every pane;
  `subagent`'s visibility policy (leaf no pane, one-shot no pane, checkout space) stays subagent's
  input to it.

## Alternatives rejected

| Alternative | Why rejected |
|---|---|
| `terminal` as a wrapper over the `hc` CLI (`hc --json`) | version coupling, quoting/JSON parsing, and pi-native notices/wake still need in-process state; the RPC already has every method |
| One tool only (`terminal` with an `agent` mode) | two audiences and schemas; subagent's manifest/task/settlement protocol would leak into every terminal call |
| Three tools (`terminal`, `subagent`, `bg_job`) | `bg_job` is a mode of `terminal`; two verbs for one capability confuse the model |
| Terminal records under `<agentDir>/…/terminals/` | duplicates core's authoritative state (split ownership); labels + log + ledger suffice |
| Local `exec`/`file` in `terminal` | duplicates pi's `bash`/`read`/`write`/`edit` (competing pathways); the new capability is the machine target |
| `slot` parameter in `terminal run` | `locked-run` is a workspace convention with its own lock directory; reimplementing it splits ownership; agents keep invoking it through `bash`/`terminal` |
| Listing other sessions' terminals by default | bg_job already ignores other masters' jobs; the default is this session's terminals, and an opt-in `all` shows foreign live ones marked and read-only |
| Separate notice mechanism for terminals | two ledgers, two wake policies, two budgets; one notice service serves both |

## Tradeoffs and risks

- The tool surface has many actions; the skill carries the judgement and `help` carries the reference.
- A program that reports `blocked` can only be answered with `send`/`keys`; a TUI dialog may still
  need a person (`hc attach`), and the tool says so.
- Machine support depends on `core-client` growing the `on`/`file`/`machine` methods; no core change is
  expected.
- Unifying the settlement ledger with terminal facts touches the most delicate code in the repo
  (delivery cursor, owed bodies); P5 is gated on P4 and the existing settlement tests stay unchanged.

## First safe slice and verification

P1: `terminal` with `run`/`read`/`status`/`list`/`kill`/`help` replacing `bg_job`, tool set
`{terminal, subagent}`, verified at the plugin seam (exit notice with code, bounded read, placement)
and by the tool-scope test. Seams: unit planners; plugin seam (`mountTerminal`/`runTerminal`,
`mountSubagent`/`runSubagent`); real-core integration for run/read/wait/interrupt and a subagent
spawn/settle.
