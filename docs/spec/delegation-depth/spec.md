# Depth two: a role that may delegate, children that cannot

purpose: **delegation is a declaration in a role's manifest**, not a role called `lead`: any role the
user names may carry it, and a role that carries it may only spawn roles that do not — so the
delegation graph has two levels and can never grow a third.

done when: with the suite green, a live session spawns a delegating role **named by the user** (not
`lead`), that role spawns two workers and the root receives one settlement per delegating role stating
its subtree (children spawned, settled, failed); `close` on it leaves no descendant pane alive; a role
file whose `delegate.spawn` names another delegating role is refused by name when roles load; and a
5 × 3 run finishes with 0 false failures and the RSS and delivery numbers recorded in the plan's log.

Ground: best-practice research on nested delegation, 2026-11-14. Two schools exist and they disagree
only about the gate. **openclaw** gates spawning by a target allowlist (`subagents.allowAgents`) plus
the requester's operator role, strips orchestration tools from agents that reach the depth cap, and
says why: "Limits exist to prevent runaway fan-out from a single orchestrator". **Claude Code** has no
role allowlist at all — only `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` — and the failure it documents is
exactly the one a gate prevents: "an auth module refactor became an eleven-agent tree with an
unexpected bill", under its own rule "flat by default, deep on purpose". This spec takes the gate, and
makes it a property of the role file rather than of a privileged name.

The user's words, verbatim:

> "me interesria un scenario de profunidad 2 ... yo hablo con un agente orquestador de proyectos
> relacionados y cada subagente de este orquestador o master tiene como responsabilidad un proyecto y
> el dependiendo lo que le pida el master root, podria lanzar subagente para implementar cosas, hacer
> reviews, etc"

> "tal vez lead no sea un rol si no una especie de flag en el manifest del rol o bool ... para que asi
> quien use piher pueda definir roles de tipo leed con sus propios nombres"

What already survives unchanged, and is not restated here: the settlement transport, the per-session
ledger, the rows and the batch pointer (`docs/spec/hc-native/spec.md`), and the `subagent` surface
(`docs/spec/contracts.md`). This spec adds one manifest declaration and the rules of the graph it
forms.

## Domain

- **S1.** Delegation is a **manifest declaration, not a role name.** A role whose manifest carries
  `delegate` is a *delegating role*; the word "lead" is prose for one, never an identifier piher
  requires. `project-owner`, `tech-lead`, `coordinator` are all valid.
- **S2.** A *worker* is any role without `delegate`. Workers are unchanged in every respect: no
  `subagent` tool, no cordis tree, same brief, same settlement.
- **S3.** The gate is the **role graph**, not a number: a delegating role may spawn **only roles that do
  not delegate**. `delegate.spawn`, when present, narrows that set further, and a file naming a
  delegating role there is refused when roles load, with a message naming the file and the entry.
  Consequence, and the reason to prefer it: depth three is *unrepresentable*, not merely refused.
- **S4.** Delegation cannot be smuggled in through tool permissions. `rules` grants tools; `delegate`
  grants the right to spawn. A role file with `rules: {"*": "allow"}` and no `delegate` cannot spawn
  anything, and a file that declares `delegate` while denying `subagent` is refused as contradictory,
  naming both keys. One switch, and no silent precedence.
- **S5.** A counter is the second belt, never the only one: every spawned process carries its depth in
  the environment (root `0`, delegating role `1`, child `2`), and a spawn that would exceed `2` is
  refused whatever the role files say. Editing a role file must not be enough to grow a third level;
  the variable itself is declared when P1 gives it a reader.
- **S6.** Role resolution is inherited: a delegating role resolves its children's role files from the
  same `roleBase` the root passed at spawn, so a role name means the same thing at both levels. Two
  catalogs in one graph would let the same name be a worker upstairs and a delegator downstairs.

The shape this asks of a role file — the only new key is `delegate`:

```json
{
  "role": "project-owner",
  "manifest": {
    "tools": ["read", "bash", "edit", "write", "ffgrep", "fffind", "subagent", "bg_job"],
    "rules": { "subagent": "allow", "terminal": "deny" },
    "delegate": { "spawn": ["worker", "reviewer", "recon"] }
  }
}
```

`"delegate": {}` is enough — with no `spawn` list, any non-delegating role is allowed. A role with
no `delegate` key is a worker, whether it says so or not.

## Spawning

- **S7.** From the root, spawning a delegating role behaves like any other role: model and manifest come
  from the role file, the pane is a real visible hc terminal, the brief is queued exactly as today.
- **S8.** A delegating role's `subagent` surface is the master's, complete: `spawn`, `send`, `retry`,
  `resume`, `output`, `reports`, `inbox`, `list`, `interrupt`, `close`, and `bg_job`.
- **S9.** A child of a delegating role is a plain worker: it has **no `subagent` tool at all**, not a
  tool that refuses. The capability is absent, so a child cannot be talked into trying.
- **S10.** Levels do not leak. The root's `list` shows only its own children; a delegating role's
  children never appear there, and a grandchild's settlement is never delivered to the root.

## Accounting

- **S11.** A delegating role's settlement states its subtree: how many children it spawned, how many
  settled, how many failed. The root's row for that role carries those numbers, so the root's
  accounting stays honest without reading grandchildren — the same principle the ledger settled for
  delivery: a number must not claim what was not verified.
- **S12.** The ledger stays per session. Each delegating role writes its own
  `settlement-<sessionId>.jsonl` beside the same `.piher/tasks/`, which resolves to the **main
  checkout** for every worktree of the repository (`task-store.ts:29`), so two masters in one
  repository share the directory and never a cursor.

## Lifecycle

- **S13.** `close` and `interrupt` on a delegating role reach its descendants: after `close`, no pane of
  its subtree is still running. Orphan panes are what this prevents, and the scarce resource is
  memory — 212 MB per `pi` process, measured on this machine. piher owns this enumeration; the core's
  own reaping, if it happens, is a harmless idempotent second pass.
- **S14.** A delegating role that ends without settling leaves its subtree accounted for: the root's row
  states the subtree as failed or unknown rather than dropping it silently (the rule E11 already holds
  one level down).

## Words this spec keeps

- "solo ese podria llamar a otros agentes roles que no sean leads" → S3, as a graph rule rather than a
  role name.
- "cada agente ... sigue siendo master" → S1: the root is unchanged; it gains roles it can pick, not a
  new mode.

## Non-goals

- **N1.** Depth three or more. 40 workers is a *shape* question (5 × 8), not a depth question.
- **N2.** No direct root↔grandchild channel: no messaging shortcut, no shared ledger, no exception to
  S10 for "urgent" cases.
- **N3.** No new transport. Settlements, rows, batch pointers and `inbox` are reused as they stand.
- **N4.** No change to checks and worktrees: a worktree still never runs the suite, and the artifact
  slot rule is untouched by nesting.
- **N5.** No per-level role catalogs: one `roleBase`, inherited (S6).
- **N6.** No sandbox or tool-policy inheritance design beyond the manifest the child already receives.

## Assumptions

- **A1.** A delegating role both coordinates and does its own project work. The research's warning is
  about cost and context, not correctness: each level spends a fresh context window, so a coordinator
  that also implements is a master with a loaded head. Recorded, measured at P4, not designed around.
- **A2.** Two masters in one repository are safe because every ledger is keyed by session. P1 proves
  it.

## Seams these promises are tested at

Fewer is better; these are the highest available.

1. **Role manifest loading** (pure, exists: `role-manifest.ts`): S1–S4, the refusals and their messages.
2. **Mount decision** (pure, exists as a plan function): which tools a process gets, by declaration and
   depth (S5, S7–S9).
3. **Settlement content** (pure, exists): a delegating role's subtree counts ride today's row builder
   (S11).
4. **Reaping** (fake core, exists): `close` on a delegating role produces the descendant closes (S13).
5. **Live run** (manual, P4): 5 × 3, numbers into the plan's log.

## Open questions

- **U1.** *Resolved by reading the code*, not a spike: `repoTasksDir` uses `mainWorktreeRoot`, so every
  worktree shares the main checkout's `.piher/tasks/` (`task-store.ts:29`). P1 only needs a test
  confirming the ledger uses that same resolver.
- **U2.** Narrowed to two one-line questions against a live core: is `children_of` transitive or direct
  children only, and does `close` on a parent return before or after its children die? Decides nothing
  about ownership — S13 says it is ours either way — only how many calls S13 takes. → spike, before P3.
- **U3.** Is `plugins/subagent.ts` mountable outside the master tree, or does it depend on
  `mountMasterPlugins`? Decides P1's size, and the answer must not be "mount the whole tree" (see P1).
  → recon, before P1.
- **U4.** What does a 5 × 3 run cost in RSS and in the root's attention? → measured at P4, never
  assumed. Attention is recorded as an observation ("the root acted on N of 5 rows"), not as a pass or
  a fail.
