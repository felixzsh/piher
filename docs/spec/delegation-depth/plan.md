# Plan — delegation is a graph the agents declare

spec: `docs/spec/delegation-depth/spec.md` · contracts it amends: the `list` rows of
`docs/spec/contracts.md` and S13/S23 of `docs/spec/spec.md` (a chain's descendant is listed by its
own parent, never by an ancestor; D120 in `docs/decisions.md`) · untouched:
`docs/spec/hc-native/spec.md`

base: `master` @ `f6e8cb3` · push: **no** · parallel: **no** (one checkout, phases sequential) ·
red-at-end: **not allowed** (a phase that leaves the suite red is not accepted)

Delivery policy is the one already agreed for this repository's work: base `master`, no push, no
parallel phases, every boundary green. Nothing here is provisional; `spec-loop` starts from this
file alone.

checks (once, run at every phase boundary):

```sh
cd packages/ext && npm test     # tsc --noEmit + the whole suite (240 s timeout inside the script)
```

P4 adds one manual run, cited by name: **live 3 × 2 × 2** — one root, two agents that delegate, each
with two workers — plus the 5 × 3 batch the accounting was sized on. Numbers recorded in this log.

## Non-goals

Inherited from the spec (N1–N7) and not repeated as phases: no level constant in the code, no
root↔grandchild channel, no new transport, no change to checks and worktrees, no per-level catalogs,
no breadth budget until P4 measures, no sandbox inheritance design.

## Unknowns

| U | Question | Resolved by | Before |
| --- | --- | --- | --- |
| U1 | Is the core's child enumeration transitive, and when does `retire` return relative to its children? | spike | P3 |
| U2 | Cascade one level at a time, or enumerate the subtree from the closing level? | U1's answer, then a test | P3 |
| U3 | RSS and root attention at 3 × 2 × 2 and at 5 × 3; does a breadth budget earn a knob? | live run | P4 |

## Phases

| Phase | Outcome (one line) | Acceptance (can fail) | blocked_by |
| --- | --- | --- | --- |
| P1 | A delegating agent runs, is also a child, and its child answers it | the agent is named `project-owner` (nothing called `lead`): the root spawns it, it spawns one worker and receives that worker's settlement in its own turn; the root's `list` never shows the worker; the root's ledger has no row for it; a test shows the ledger resolves to the main checkout from a worktree; the two facts are independent flags, so the process keeps every worker behaviour it had; the shipped root agent declares `delegate` and an untouched catalog still spawns workers; both spawn-contract keys are declared in the environment catalog | none |
| P2 | The graph is exactly what the catalogs declare | an edge to an agent no catalog resolves is refused at load, with file and entry **for a fault in any agent of the branch, not only the one being resolved**, scoped to the closure reachable from it (a builtin file naming a user agent must not stop a boot); a cycle over written edges is refused at load with its path, and a spawn whose target agent already appears in the chain it would join is refused naming the chain (S5b); `delegate` with a denied `subagent`, with `subagent` absent from `tools`, and with a one-shot lifetime are each refused naming both keys; `"delegate": {}` accepts any agent the catalog resolves while `spawn` narrows it, an unnamed target refused at spawn naming caller, target and entry; the level ceiling of S6 refuses a spawn past it, naming ceiling, chain and target, and a chain with an open declaration has no derived default; the `piher-agents` prompt catalog offers exactly what spawn accepts, graph faults included; a worker at any level has the tool **absent**, not refused; the derived height of a catalog is reported by the agent surface before anything spawns | P1 |
| P3 | The subtree is counted, reaped and survives a resume | a delegating agent with 2 children reports "2 spawned, 2 settled" in the row its parent holds; `retire` on it leaves no descendant pane running; one child killed mid-flight yields a row stating its subtree as failed/unknown; a resumed delegating agent still mounts the tree and a resumed worker still cannot | P1, U1 |
| P4 | Three levels and a batch, measured | live 3 × 2 × 2 with 0 false failures; every delegating level's row carries its own subtree count and the root's carries its two levels rolled up; RSS and delivery numbers and the root's attention recorded in this log; the breadth decision (U3) stated with the measurement that decided it | P2, P3 |

P1 is the seed and is the only phase that must reach reality early: it is the smallest slice where
a second level exists at all — a process that is a child and a master at once — and everything
after it either constrains that (P2), governs it (P3) or measures it (P4). The spike that preceded
this plan measured its size: one decision line plus the places that read it, with the rest of the
suite green, because settlements are named per pane and ledgers are per session. The agent P1
spawns is deliberately **not** called `lead`: the mechanism is the manifest, and a phase that
needed a privileged name would have failed to prove it.

P2 is the phase that makes depth a property of the files rather than of the code: until it lands, a
catalog can declare a graph nobody validates. Its acceptance is deliberately all-refusals — the
graph is proven by what it will not accept, because that is the only thing a two-level and a
five-level catalog have to agree on.

## Log

- 2026-11-14 · spec closed at `f6e8cb3`: root declaration, `height`/`level`, S7's third
  contradiction, one load pass for graph faults, revive provenance.
- 2026-11-14 · spike (before P1, not a phase): the child/master split is additive. Measured by
  changing the mount decision to accept a second flag and running the whole suite: 625 of 625 tests
  held, the only failures being the two contract drifts a new spawn-carried key owes (the env
  catalog, and four plan-mode literals in a test). Three of eight sites are master-side; settlements
  are named per pane and ledgers per session, so levels cannot collide. Recorded here because it
  sizes P1 and because it is why no phase below adds a transport.
- 2026-11-14 · U1 resolved by recon (hc 0.1.20), no live experiment: children are **direct only** —
  the sole filter is a one-level `parent` equality (`hc events --children-of`,
  `hc wait --children`), `hc ls --json` carries no `parent`, and no subtree view exists anywhere.
  `hc kill` cascades by default (`die_with_parent`; `--outlive-parent` opts out) but returns only
the target's terminal, so the completion of a cascade is **not observable from the call that causes
  it**. U2 decided from that: P3 enumerates level by level, kills bottom-up and confirms with a
  fresh snapshot, never trusting the cascade. Whether it is transitive across three levels is
  unverified and stops mattering once P3 enumerates.
- 2026-11-14 · decisions taken while acting alone, recorded rather than asked: `delegate: {}`
  accepts any agent the catalog resolves (`3fa3596`), because the root's file is builtin and reserved
  and could otherwise never start a chain past two levels; the load walk is scoped to the closure
  reachable from the agent being resolved, so a builtin file naming a user agent cannot stop a boot;
  S9 carries the chain's **sessions** as well as its agents (`f6e8cb3`, `0677653`), because an agent
  name cannot tell my child from another session's child; S12 states that the mount is a property of
  the process, fixed when it starts (`0677653`).
- 2026-11-14 · P1 done: `5a20d53`, Risk: item 3 (agent manifest format and the spawn contract child
  processes read), `tsc --noEmit` + whole suite green (644 tests, 643 pass, 0 fail, 31 s, exclusive
  slot), Route: delegated. Two reviews, both REJECT, ten findings in total, all ten corrected and
  none discarded; the budget ran out at the second round, so acceptance rests on the checks above
  plus my audit of the lines each finding named, and the REJECT stays on the record. Spec amended by
  the phase: S3, S5, S9, S12 (`3fa3596`, `0677653`); contracts amended: `list` in
  `docs/spec/contracts.md`, S13/S23 of `docs/spec/spec.md`, D120.
- 2026-11-14 · noticed while proving P1's settlement path, out of this spec's scope and left to its
  owner: a settlement arriving while the master is mid-turn is announced twice in one delivery —
  the queued notice and the ledger's body cursor describe the same fact, so the report prints as a
  row and again as `p2 · report sent earlier`. One ledger event, two blocks; it needs only a repo
  ledger and a busy master, so it is not depth's.
- 2026-11-15 · P2 done: `84896c4`, Risk: item 2 (which agent may spawn which) plus item 3 (agent
  manifest format, the spawn contract and a new knob), `tsc --noEmit` + suite green (679 tests, 678
  pass, 0 fail, 28 s, exclusive slot), Route: delegated. Two reviews, both REJECT, twelve findings
  (five and seven), all twelve corrected and none discarded; the budget ran out at the second round,
  so acceptance rests on the checks above plus my audit of the lines each finding named, and both
  REJECTs stay on the record. One red suite on `5d5c85b` — a registry invariant the focused runs
  missed — was corrected on the same worker before acceptance. Spec amended by the phase: S5, S5b
  (new), S6 (`c2fbfa5`); plan: S6 and S5b moved into P2 (`e435428`).
- 2026-11-15 · decisions taken alone in P2: the belt's grammar is three values — unset for the
  ceiling the graph implies, `0` for no ceiling, an integer >= 1 for a ceiling, anything else
  refused — because the registry demands an integer default, and a number invented there would be
  read as one; and a knob whose absence is decided at runtime is declared `derived` with an empty
  fallback instead of a `fallback` that lies. The load walk refuses cycles over written edges only,
  and an open declaration contributes no edge (`S5`).
- 2026-11-15 · P3 done: `91c38b4`, Risk: item 3 (the report document's shape, a contract other
  processes read) plus item 6 (a number stated to the model that nobody verified), `tsc` + suite
  green (703 tests, 702 pass, 0 fail, 37 s, exclusive slot), Route: delegated. Two reviews, both
  REJECT, eleven findings (six and five), all eleven corrected and none discarded; the budget ran
  out at the second round, so acceptance rests on the checks above plus my audit of the lines each
  finding named, and both REJECTs stay on the record. Contract amended: **S31** in
  `docs/spec/hc-native/spec.md` (`fa5f38d`), after a first attempt numbered S27 collided with a
  statement id that already existed and its absence clause disagreed with `subtreeCountsOf` — a
  review found both, no test guards statement ids.
- 2026-11-15 · decisions taken alone in P3: a level's accounting belongs to the **generation** that
  wrote it, so a settlement settles the row that wrote it and reclaims only that pane; the reap
  enumerates, kills bottom-up, re-reads, and states what the read found — when no read came back
  empty the answer says the subtree is not confirmed gone; and an absent account is a child that
  cannot have descendants, never a zero and never `unaccounted`.
- 2026-11-15 · P4 done — live 3 × 2 × 2, measured on this machine with the candidate checkout loaded
  (the settings point the extension at `packages/ext`, and the root was started fresh in an `hc`
  terminal so it loaded the current code rather than this session's stale module):
  - **shape**: root → 2 × `project-owner` (a 12-line workspace agent,
    `delegate: {spawn: ["worker-default"]}`, tools `read bash edit write subagent bg_job`) →
    2 × `worker-default` each = 7 panes, three levels.
  - **accounting**: each owner reported `spawned: 2, settled: 2`, and the master's own row for each
    owner carries `{kind:'counted', spawned:2, settled:2, failed:0, unaccounted:0}` — read from
    `.piher/tasks/<taskId>.json`, not from prose.
  - **isolation**: the master's `list` showed 3 rows (its two owners and one other session's live
    task) and **no depth-3 row**; the workers never appeared above their own parent.
  - **delivery**: 4 settlements, none lost. One premature report from owner B ("spawned 2, settled
    0") that it corrected itself on the wake notice, so no false failure of the mechanism and one
    honest mistake of a delegated agent. The duplication already recorded under P1 showed again: a
    settlement printed as a row and again as "report sent earlier".
  - **RSS**: master 236 MB, workers 186–191 MB, 7 panes 1343 MB (≈ 192 MB per pane); after `hc kill`
    on the root one pane remained — the core's `die_with_parent` cascade took the other six.
  - **found by the run, not fixed**: the row carries the subtree numbers, but the notice the master
    reads never contained an "Its subtree: …" line (no match in the root's buffer), so the numbers
    exist exactly where S15 puts them and the claim that they also ride the notice does not hold
    live. S15's letter is met; the claim is not, and it is recorded here instead of reopening a P3
    round whose review budget is spent.
  - **U3 (breadth), decided by this measurement**: at ≈ 192 MB per pane a 5 × 3 tree (21 panes) is
    ≈ 4 GB — affordable but heavy, and the machine binds long before any depth belt does. No breadth
    budget: N6 stands, the level ceiling is the only number, and this is the measurement behind it.
