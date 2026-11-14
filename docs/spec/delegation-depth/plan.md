# Plan — depth two: a lead that delegates, children that cannot

spec: `docs/spec/delegation-depth/spec.md` · unchanged contracts: `docs/spec/contracts.md`,
`docs/spec/hc-native/spec.md`

base: `master` @ `df0aacd` · push: **no** · parallel: **no** (one checkout, phases sequential) ·
red-at-end: **not allowed** (a phase that leaves the suite red is not accepted)

Delivery policy is the one already agreed for this repository's work: base `master`, no push, no
parallel phases, every boundary green. Nothing here is provisional; `spec-loop` starts from this file
alone.

checks (once, run at every phase boundary):

```sh
cd packages/ext && npm test          # tsc --noEmit + the whole suite (timeout 240 inside the script)
```

P4 adds one manual run, cited by name: **live 5×3** — 5 delegating roles in one batch, each spawning 3 trivial
workers, numbers recorded in this log.

## Non-goals

Inherited from the spec (N1–N5) and not repeated as phases: no depth three, no root↔grandchild channel,
no new transport, no change to checks and worktrees, no sandbox inheritance design.

## Unknowns

| U | Question | Resolved by | Before |
| --- | --- | --- | --- |
| U1 | ~~`.piher/tasks/` from a worktree~~ | resolved by code: `mainWorktreeRoot` (`task-store.ts:29`) | — |
| U2 | Is `children_of` transitive, and when does `close` return relative to its children? | spike | P3 |
| U3 | Is `plugins/subagent.ts` mountable without the master tree? | recon | P1 |
| U4 | RSS and root attention at 5 × 3 | live 5×3 | P4 |

## Phases

| Phase | Outcome (one line) | Acceptance (can fail) | blocked_by |
| --- | --- | --- | --- |
| P1 | A delegating role runs and its child answers it | the role is named `project-owner` (nothing called `lead`): root spawns it, it spawns one worker and receives that worker's settlement in its own turn; the root's `list` never shows the worker; the root's ledger has no row for it; a test shows the ledger resolves to the main checkout from a worktree | none |
| P2 | The graph cannot grow a third level | a role file whose `delegate.spawn` names another delegating role is refused at load, naming file and entry; a file declaring `delegate` while denying `subagent` is refused as contradictory; a role with `rules: {"*": "allow"}` and no `delegate` spawns nothing; a live worker of depth 2 asked for the tool has it **absent**, not refused | P1 |
| P3 | The subtree is counted and reaped | a delegating role with 2 children reports "2 spawned, 2 settled"; `close` on it leaves no descendant pane running; one killed mid-flight yields a row stating its subtree as failed/unknown | P1 |
| P4 | 5 × 3, measured | live 5 × 3 with 0 false failures; RSS and delivery numbers in the log; every delegating role's row carries its subtree count; the root's attention recorded as an observation | P2, P3 |

P1 is the seed and is the only phase that must reach reality early: it is the smallest slice where a
second level exists at all, and everything after it either constrains that level (P2), governs it (P3)
or measures it (P4). The role it spawns is deliberately **not** called `lead`: the mechanism is the
manifest, and a phase that needs a privileged name would have failed to prove it.

## Log
