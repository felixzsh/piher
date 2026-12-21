# One terminal layer: `terminal` as the primitive, `subagent` on top

purpose: piher's tool surface is `terminal` — a first-class pi tool that controls herdr-core terminals
and subsumes both the `hc` skill and `bg_job` — plus `subagent`, the delegation tool, built on the same
terminal layer.

done when: with the suite green, a pi master inside a herdr-core terminal (a) registers exactly `terminal`
and `subagent`; (b) starts an interactive program through `terminal`, sends input, reads bounded output,
waits for an output pattern, and receives one exit notice carrying its exit code; (c) `terminal exec`
returns exact stdout and exit code on a machine, and `terminal file` reads, writes and edits a file on a
machine; (d) after a reload or a compaction an unread terminal notice is delivered once; (e) a spawned
`subagent` worker's terminal is created and controlled through the same terminal layer, with its
settlement contract unchanged; (f) no source file or shipped text names `bg_job` as a tool.

Ground: the design was agreed in the conversation that produced this spec; the shape and the rejected
alternatives are `docs/spec/terminal/design.md`. The decisions it supersedes are D99 (`There is no
terminal tool: an interactive shell is hc's business …`) and S10 (`The registered tool set is exactly
{subagent, bg_job}`) in `docs/decisions.md`; both stay visible there, marked superseded. The existing
specs survive as written except where a requirement below names them: `docs/spec/spec.md` (task domain),
`docs/spec/contracts.md` (the `subagent` tool contract), `docs/spec/hc-native/spec.md` (core-sourced
state), `docs/spec/delegation-depth/spec.md` and `docs/spec/space-placement/spec.md`. The user's words
for the goal: "piher sea lo que hoy es la hc skill pero perfectamente bien integrada para pi dentro de
herdr app"; "reemplazar la herramienta bg_job por una que se llame \"terminal\""; "crear la base terminal
y sobre ella rehacer la lógica de subagent para que actúe sobre una 'terminal' de piher"; "no importa
nada legacy, estamos en una version pre 1.0 por lo qe hay total libertad y no no simporta romper nada ni
migrar nada con tal de dar con el mejor diseno que se acerque a la vision de lo qu quiere ser piher".

## Domain

- **S1.** A *terminal* is one herdr-core terminal: its address (`id`, or `machine/t7` on another
  machine), name, program (`argv` or shell line), `cwd`, target machine, labels, owner session and its
  log. A *background job* is a terminal whose end is reported as a notice; a *subagent worker* is a
  terminal that runs a pi session with an agent manifest and a task record.
- **S2.** One *terminal service* owns creating, observing, controlling and reclaiming terminals; one
  *notice service* owns the session ledger, the buffer, the wake policy and the body budget for every
  notice either tool produces. `terminal` and `subagent` are thin surfaces over them; no other module
  launches or drives a core terminal.
- **S3.** The registered tool set is exactly `{terminal, subagent}`. `bg_job` is not a tool. (Supersedes
  S10 and D99.)
- **S4.** The subagent domain is unchanged: task, generation, session view, the two durable documents,
  the three predicates, the settlement ledger, the report document, the agent graph, the lifecycle and
  the worktree record keep their existing contracts.

## Terminal tool

- **S5.** `terminal run` starts a program (`argv`, no shell) or a shell line (`command`, run under
  `bash -o pipefail` so the exit code is the pipeline's last failing statement) as its own core terminal
  and returns at once with a handle, its name and its log path. Parameters: `name`, `cwd`, `machine`,
  `env`, `labels`, `timeout_s` (check-in), `blocking`, `keep`, `outlive`, `rm`/`notify` (fire-and-forget).
  (User: "serviría para lo que hoy sirve bg_job si así lo decide usar el agente pero iría más allá,
  tratando de lograr todo lo que se puede con hc skill para ese propósito".)
- **S6.** Background parity with `bg_job`: one exit notice with exit code, elapsed time, last lines and
  log path; `read` returns a bounded slice of the log (`mode` head/tail, `lines`, `grep`); `status` shows
  state, exit code, elapsed, pane and log; `list` lists this session's terminals; `kill` kills the process
  tree and sends no notice; a check-in arrives when a run outlives `timeout_s` and is a glance, never a
  failure; a stopped job never notifies.
- **S7.** Interactive control: `send` pastes text and Enter, and delivery is proven by the core's own
  result (`started: true`, or a turn that began) — a bare paste is not delivery; `keys` presses raw keys;
  `read` returns the screen or a bounded history slice and reports incompleteness instead of guessing;
  `wait` blocks until exit, idle, an output pattern, or the next child news; `interrupt` presses the stop
  key and reports the outcome; a program reporting `blocked` yields a notice so the master can answer with
  `send`/`keys` or leave it to a person; the terminal stays a real pane a human can attach to.
- **S8.** `terminal exec` runs one program with no terminal and returns exactly what it wrote and its
  exit code; `terminal file` reads, writes or edits a file (exact-text replace, all or none); `terminal
  put` sends a local file to a terminal's machine and says where it landed. All three require a target
  machine (or a terminal on one); a local target is refused naming the built-in tool that already owns
  it (`bash` for commands, `read`/`write`/`edit` for files) — the tool adds no second local pathway.
- **S9.** `run`, `exec`, `file` and `put` accept a target machine, and a terminal on a machine is addressed
  `machine/t7`; an unknown machine is refused naming `hc machine ls`. Local is the default for `run`.
  (The core RPC already carries `on`, `file.*`, `machine.exec` and `terminal.put`; `core-client` is what
  does not expose them yet.)
- **S10.** Placement is one rule for every pane: a terminal's `herdr.space`/`herdr.tab` labels are
  resolved by the terminal service from its `cwd`, the caller's tab argument and the app's space list,
  exactly as `docs/spec/space-placement/spec.md` S1–S6 state; a directory in no space opens no pane and
  never fails the run. `subagent`'s own visibility policy (leaf no pane, one-shot no pane, checkout
  space) is its input to that resolution, not a second placement rule.
- **S11.** `terminal list` shows this session's terminals by default, including those adopted after a
  reload by their labels; an explicit `all` option also lists other sessions' live terminals, each marked
  `[otra sesión]`, which are never adopted, notified or acted on. A terminal started by another session
  or another master is never adopted or notified without `all`. A subagent worker terminal is owned by the
  subagent surface and is not listed by `terminal list`. (User: "solo muestra los de la session actual
  por defecto pero creo que podria tener una opcion tipo --all o algo por el estilo".)
- **S12.** Notices and wake: every terminal end (and every `blocked` report) produces one notice through
  the notice service — delivered at the turn boundary, buffered while the master is busy, with a
  per-delivery body budget. `blocking` (default `true`) wakes the master; `blocking: false` stores the
  notice silently and it rides the next turn; a blocked program and any failure wake the master
  regardless; check-ins never wake.
- **S13.** One source of truth per fact: core owns a terminal's identity, liveness, status, exit code and
  labels; the log file owns its output and its path is permanent after the pane is removed; the session
  ledger owns which notices were delivered. No separate terminal record document exists. The ledger is
  append-only and its cursor is written only after pi accepted the message, so a reload, a compaction or
  a crash re-delivers what was never read, once.
- **S14.** Observation is event-driven: status, turn, exit, labels and documents come from core events and
  `watchChildren`; no polling loop, no sleep, and no timer decides an outcome. A timer is only a check-in
  budget.
- **S15.** Guards: `terminal` is governed by the same agent-manifest gate as any tool — a denied `terminal`
  call terminates the batch; destructive actions act only on the caller's own terminals.
- **S16.** `terminal` carries a `help` action with its manual, as `subagent` does. The shipped
  `piher-tools` skill carries the judgement a schema cannot: when `bash` (finishes in seconds), when
  `terminal` (outlives the turn, interactive, server, machine), when `subagent` (delegation), and the
  recipes `hc-shells` used to hold — readiness by `wait` on output, never poll, never pipe the long
  command into `tail`, `interrupt` then clean up, remove finished terminals.
- **S23.** `terminal run` exposes the three run flags S5 names that do not disturb ownership: `keep`
  (the core recovers the terminal in place after a crash/restart; its labels survive so adoption still
  finds it), `rm` (the core removes the pane after it exits; the log path stays permanent) and
  `notify: false` (no ledger fact and no notice — true fire-and-forget, unlike `blocking: false`, which
  still records a notice silently). `outlive-parent` is withdrawn from the surface: durable work belongs
  to the parent/master session, and a terminal outliving its owning session would be an unowned orphan
  (N8).

## Subagent and unification

- **S17.** `subagent` keeps its tool contract: `docs/spec/contracts.md` actions (`spawn`, `send`,
  `output`, `list`, `interrupt`, `suspend`, `retire`, `resume`, `help`), refusals, settlement notice,
  report document, brief store, lifecycle, agent graph, worktrees and locks. Its panes are created and
  controlled only through the terminal service (S2). The steering and settlement protocols stay its own:
  `terminal send` is raw PTY input; `subagent send` is a document-based steer.
- **S18.** Notices are one mechanism: a settlement and a terminal notice are facts in the same ledger,
  buffer and wake policy, each carrying its source and dedupe key; a batch holding both prints a row per
  notice and identity is never budgeted; report economy applies to both — a terminal notice carries
  bounded lines and the log path, never the whole log.
- **S19.** `terminal` is an ordinary tool: which agent sees it is decided by that agent's manifest
  (`tools`, `rules`, `unknownTools`), with no special case in the gate. The built-in `master` lists
  `terminal` and `subagent`; the built-in `worker-default` lists `terminal` and keeps `subagent` denied (a
  worker owns no other worker; a terminal is not a worker). A delegating agent (such as the user's `lead`)
  and the user's `worker` enable `terminal` too, and any manifest that names `bg_job` names `terminal`
  instead. Unknown-tool stance and rules are unchanged. (User: "eso dependeria del manifest de definicion
  de los agentes … un worker y lead si deberian tener esta tool terminal habilitada".)
- **S20.** The prompt surface is self-contained: the shipped skill and the `help` manuals describe both
  tools, and the `piher-agents` prompt section lists the agents; a pi agent under piher no longer needs
  the external `hc-shells` skill for terminal control. `hc` stays for humans and external scripts.
- **S21.** Vocabulary and docs move together without manual synchronization: `docs/decisions.md` marks
  D99 and S10 superseded and records the new rules; `README.md`, `packages/ext/README.md`,
  `docs/configuration.md`, the shipped skill, the `help` manuals, the tool descriptions and the package
  description agree with the code; the existing drift checks (tool scope, skill coverage, hc-template
  drift, doc anchors) cover the two-tool surface and the new rules.

## Verification seams

- **S22.** Behaviour is proven at three seams and no others: (a) unit tests for the pure planners
  (terminal identity/adoption, notice/ledger plans, placement, read bounds, machine address); (b) the
  plugin seam (`mountTerminal` + `runTerminal`, `mountSubagent` + `runSubagent`) for every action,
  refusal, adoption, reload and wake; (c) integration tests against a real core for
  `run`/`read`/`wait`/`interrupt`/exit notice and for a subagent spawn and settlement.

## Non-goals

- **N1.** No migration and no compatibility shim: old `bg_job` ids, labels, logs and notices are not read;
  nothing older than this build is migrated. (User: "no importa nada legacy … no no simporta romper nada ni
  migrar nada".)
- **N2.** No `hc` CLI replacement for humans: `hc attach`, `hc server`, `hc machine add/login`, `hc
  update`, `hc templates` and the global `hc ls` view stay with the CLI; `terminal` never manages the
  core or machines.
- **N3.** No model-facing `events` or `label` action: events feed notices, labels are internal ownership
  facts.
- **N4.** No new delegation features: the agent graph, lifecycle, worktrees and placement semantics are
  unchanged.
- **N5.** No new UI surface beyond the terminal notice card and the existing widget; the human-facing
  hierarchy stays the app's.
- **N6.** No raw pane dump as default output; reads stay bounded and name the log path.
- **N7.** No slot/`locked-run` reimplementation: the workspace's external helper keeps that job and agents
  invoke it through `bash` or `terminal`.
- **N8.** No `outlive-parent`: durable or long-lived work is launched by the parent/master session, never
  by a worker that may end first (a terminal outliving its owning session is an unowned orphan).

## Assumptions and open questions

- **A1 → S11, confirmed.** Default is this session's terminals; an opt-in `all` lists other sessions'
  live terminals marked and read-only.
- **A2 → S19, confirmed.** Manifests decide; `master`, `worker-default`, `lead` and `worker` enable
  `terminal`; `worker-default` and `worker` keep `subagent` denied.
- **A3, confirmed.** `terminal` is the only background-command tool and carries a capability very close
  to today's `bg_job`, which is removed completely; `bash` remains for commands that finish in seconds and
  for local one-shot commands and file edits.
- **A4, confirmed.** Machine targeting is part of this work (the core RPC already carries `on`), not
  deferred.
- **U1.** Still open: delivery policy (base branch, push, parallel phases, red-at-end) and the
  verification seams S22.
- No technical unknown is open: the core RPC already exposes `terminal.run` (`on`, `wait`, `timeout`,
  `keep`, `outlive_parent`, `rm`), `terminal.wait` (`output`, `children`), `terminal.send`, `terminal.keys`,
  `terminal.read`, `terminal.interrupt`, `terminal.keep`, `terminal.put`, `file.read/write/edit` and
  `machine.exec/list` (`hc schema`, checked before writing this spec); `core-client` is the only layer
  that must grow to reach them.
