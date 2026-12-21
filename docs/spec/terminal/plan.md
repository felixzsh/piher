# Plan — one terminal layer: `terminal` replaces `bg_job`, `subagent` moves on top

spec: `docs/spec/terminal/spec.md` · contracts: `docs/spec/terminal/contracts.md` · design record:
`docs/spec/terminal/design.md`

base: `master` @ `847f9ff` · push: **no** · parallel: **no** (one checkout, phases sequential) ·
red-at-end: **not allowed** (a phase that leaves the suite red is not accepted)

Delivery policy and verification seams (S22) confirmed by the user before P1, together with the spec and
this split: base `master`, no push, no parallel phases, every phase boundary green; seams are unit
planners, the plugin seam (`mountTerminal`/`runTerminal`, `mountSubagent`/`runSubagent`) and real-core
integration. Nothing here is provisional; `spec-loop` starts from this file alone.

checks (once, run at every phase boundary):

```sh
npm test                                                                       # from the repo root: tsc --noEmit + the whole suite
rg -n "bg_job|bg-job" packages/ext/src packages/ext/skills packages/ext/README.md README.md packages/ext/package.json   # must be empty at the end
```

## Non-goals

- No migration or compatibility shim for old `bg_job` state (spec N1): old ids, labels and logs are not
  read.
- No `hc` CLI replacement, no core or machine management, no model-facing `events`/`label` actions (N2,
  N3).
- No local `exec`/`file` pathway duplicating `bash`/`read`/`write`/`edit` (S8, A3).
- No slot/`locked-run` reimplementation (N7).
- No new delegation features, worktree or placement semantics (N4); no new UI beyond the terminal notice
  card (N5); no raw pane dump as default output (N6).

## Unknowns

None technical: the core RPC already carries `terminal.run` (`on`, `wait`, `timeout`, `keep`,
`outlive_parent`, `rm`), `terminal.wait` (`output`, `children`), `terminal.send`, `terminal.keys`,
`terminal.read`, `terminal.interrupt`, `terminal.keep`, `terminal.put`, `file.read/write/edit` and
`machine.exec/list` (`hc schema`); `core-client` is what must grow to expose them.

A1–A4 are confirmed by the user and written as requirements: `list` defaults to this session's terminals
with an opt-in `all`; manifests decide who sees `terminal` (master, worker-default, lead and worker enable
it; workers keep `subagent` denied); `terminal` is the only background-command tool and carries the
`bg_job` capability, with `bg_job` removed completely; machines are in scope. Still open: the delivery
policy above and the verification seams S22. A rejected item becomes a new `S#` before P1.

## Phases

| Phase | Outcome (one line) | Acceptance (can fail) | TDD | blocked_by |
| --- | --- | --- | --- | --- |
| P1 | `terminal` replaces `bg_job` for background work: a master runs a program or shell line with `terminal run`, reads a bounded log, lists it, stops it, and gets one exit notice with its code; the registered set is `{terminal, subagent}`; a run's pane is placed by the shared space rule | a plugin-seam test boots the composition root, runs a command exiting 3, and asserts one notice carries exit 3 and its last lines, `read` returns the log slice, `list` shows the handle, `kill` notifies nothing, and the registered tool names equal `['subagent','terminal']` with no `bg_job` action; a run whose cwd is inside a space carries that space's placement labels, a cwd in no space opens no pane and still runs; a check-in leaves the run alive | on · `npm test` | none |
| P2 | interactive control: `send` proves delivery by the core's result, `keys` presses raw keys, `read` returns screen/history bounded, `wait` returns on exit/idle/output pattern, `interrupt` stops without killing, and a `blocked` program yields a notice | a scripted program on the plugin seam: a `send` whose paste never starts a turn is reported as unproven, `wait` on an output pattern matches, `interrupt` returns `stopped` with the terminal alive, a `blocked` status produces a notice, and `read` on a working full-screen program reports incompleteness | on · `npm test` | P1 |
| P3 | machines and remote hands: `run`, `exec`, `file`, `put` accept a target machine, a remote terminal is addressed `machine/t7`, an unknown machine is refused naming `hc machine ls`, local `exec`/`file`/`put` are refused naming the built-in tool, and a manifest denying `terminal` terminates the batch | an integration test against a configured machine (or the local machine configured under a name) runs a command and reads a file through `machine/…` returning output and exit code; `exec` returns stdout and code with no terminal created; `file` round-trips read/write/edit and an `edit` whose old text is absent writes nothing; `put` reports the landed path; a local target refusal names `bash`/`read`/`write`/`edit`; a denied `terminal` call terminates | on · `npm test` | P1 |
| P4 | durability, ownership and wake: an unread terminal notice is re-delivered once after a reload or compaction; a reload adopts live terminals by label; `blocking` controls wake; `list` shows this session's terminals by default and other sessions' live ones only under `all`, marked and read-only | plugin tests: run → reload → one notice delivered; a notice left unread across a compaction arrives once; a terminal started by another session is absent from `list` by default, appears marked `[otra sesión]` under `all`, and is refused by `send`/`kill`/`rm`; `blocking:false` stores silently while a blocked or failed run wakes; a killed or removed terminal never notifies | on · `npm test` | P2 |
| P5 | `subagent` runs on the terminal service and the old surface is gone: one module owns terminal launch/control, settlement contract unchanged, notices unified, docs/skill/decisions describe two tools | the suite is green with the existing `subagent` integration tests unchanged; a boundary test asserts only the terminal service calls core launch/control methods; a batch holding a settlement and a terminal notice prints both rows; the final `rg` sweep is empty and `docs/decisions.md` marks D99 and S10 superseded | on · `npm test` | P2, P4 |
| P6 | `terminal run` gains `keep`, `rm` and `notify:false` (S23): a kept terminal is recovered and adopted after reload, an `rm` terminal removes its pane while its log path stays readable, and `notify:false` writes no ledger fact or notice; `outlive` stays out (N8) | plugin tests: a kept terminal with surviving labels is adopted after reload and its exit notifies once; `rm` leaves no live terminal and the log path still reads; `notify:false` creates no ledger fact and sends no notice/wake while `blocking:false` still records silently; `terminal help` and the shipped skill list the three flags and not `outlive` | on · `npm test` | P5 |

## Log

P1 done: `78d5568` (range `c8345b1..78d5568`; correction `30e9364..78d5568` after full review REJECT on adoption `{all:true}` and delivered-record expiry, plus `docs/INSTALL.md` and kill rollback), Review: full initial + light correction APPROVE, TDD: on (red `cc41dc2`), `npm test` 736/736 green (~19 s, parent on `78d5568`), Route: delegated.
P2 done: `f97c0bc` (range `d862850..f97c0bc`; correction `043b3d1..f97c0bc` after full review REJECT on blocked send force, wait outcome mapping, event observation and blocked dedupe), Review: full initial + light correction APPROVE, TDD: on (red `80096f8`, correction red `98cc76e`), `npm test` 749/749 green (~17 s, parent on `f97c0bc`), Route: delegated.
P3 done: `3af7685` (range `f4c92f6..3af7685`; correction `47d94e3..3af7685` after full review REJECT on remote cwd/env/log path, docs and exec argv, plus file offset), Review: full initial + light correction APPROVE, TDD: on (red `903a0ff`, correction red `9564285`), `npm test` 761/761 green (~18 s, parent on `3af7685`), Route: delegated.
P4 done: `a7bf491` (range `0759244..a7bf491`; corrections `7eadf30` after full REJECT on blocked reload dedupe, compaction flush, worker wait leak and kill/rm labels; `a7bf491` after light re-review REJECT on wait-condition filtering, cancel-before-remove and label-clear failures; review budget exhausted, no further review), Review: full initial + light correction REJECT (findings fixed, checks green), TDD: on (red `e9415c2`, `218f663`, `82ddb95`), `npm test` 789/789 green (~17 s, parent on `a7bf491`), Route: delegated.
P5 done: `1425efb` (range `8a972a9..1425efb`; corrections `e66e847` after full REJECT on cancelled owed bodies, duplicate row ids, replay flushing settlement debt and publish/replay dedupe; `1425efb` after light re-review REJECT on scoped flush advancing the body cursor past withheld bodies; review budget exhausted, no further review), Review: full initial + light correction REJECT (findings fixed, checks green), TDD: on (red `f3647e6`, `41d1e05`, `8c71e82`), `npm test` 803/803 green (~31 s, parent on `1425efb`), Route: delegated.
P6 done: `9d63477` (range `887a1be..9d63477`), Review: light APPROVE, TDD: on (red `a3dee04`), `npm test` 808/808 green (~24 s, parent on `9d63477`; first run failed only on the user's regenerated hc template drift), Route: delegated.

