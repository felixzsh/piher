# Delegation is a graph the agents declare: depth is what the catalog says

purpose: **delegation is a declaration in an agent's manifest**, and the agents it may spawn are
written there too — including agents that themselves delegate. So depth is whatever the operator's
catalog declares, never a constant in the code, and a two-level setup and a five-level one are the
same mechanism with different files.

done when: with the suite green, a three-level chain declared **only in agent files** runs live — a
worker settles into the agent that spawned it, that agent's settlement reaches the root stating its
own subtree, and the root's `list` and ledger show nothing below its child; an agent file naming a
agent no catalog resolves, or a cycle across agent files, is refused when agents load, naming the file
and the entry; an agent declaring `delegate` while denying `subagent`, while omitting it from `tools`,
or with a one-shot lifetime is refused naming both keys; a resumed delegating agent still delegates
and a resumed worker still cannot; the shipped root agent declares `delegate`, so a fresh install
spawns workers exactly as it does today; and the same catalogs with a two-level chain need no
configuration at all.

Ground: three sources, in the order they bind.

**1. The research (2026-11-14).** Two schools disagree only about the gate. **openclaw** gates
spawning by a target allowlist (`subagents.allowAgents`) plus the requester's operator agent, strips
orchestration tools from agents that reach the depth cap, and says why: "Limits exist to prevent
runaway fan-out from a single orchestrator". **Claude Code** has no agent allowlist at all — only a
spawn-depth environment cap — and the failure it documents is exactly the one a gate prevents: "an
auth module refactor became an eleven-agent tree with an unexpected bill", under its own rule
"flat by default, deep on purpose". This spec takes **both**: the allowlist as the model, the
numeric cap as a second belt.

**2. The spike, measured (2026-11-14).** The expensive question was whether a process can be a
child and a master at once. It can, and cheaply: the split is **additive**, not a redistribution of
the eight `isSubagent` sites. `index-runtime.ts:16` keeps meaning *I am a child* — settlement,
delegation marker, prompt section, command watch, one-shot exit all stay exactly as they are — and
the mount decision (`index-runtime.ts:21`) gains one axis. Measured by making that change and
running the whole suite: **625 of 625 tests stayed green**, the only failures being the two
contract drifts a new spawn-carried key owes on purpose (the env catalog, and four `IndexMode`
literals in a test). Three of the eight sites are master-side and follow the new axis:
`index.ts:134`, `index.ts:487`, `index.ts:531`. N levels need no further mechanism: settlements are
named per pane (`report-documents.ts:253`) and ledgers and reaping are per session, so levels
cannot collide. The mechanism does not get more expensive with depth; accounting and reaping do,
and they are one formula applied recursively.

**3. The user's words, verbatim.**

> "me interesria un scenario de profunidad 2 ... yo hablo con un agente orquestador de proyectos
> relacionados y cada subagente de este orquestador o master tiene como responsabilidad un
> proyecto y el dependiendo lo que le pida el master root, podria lanzar subagente para implementar
> cosas, hacer reviews, etc"

> "tal vez lead no sea un tipo de agente si no una especie de flag en el manifest del agente o bool ...
> para que asi quien use piher pueda definir agentes de tipo lead con sus propios nombres"

> "que tanto yo con mis scenarios de 2 depth piher me permita eso a travez de la config de piher y
> otras personas digamos con un monton de recursos en su pc o modelos super inteligentes y capaces
> pudieran definir su config para depths mas profundos"

> "podemos evitar que se cuelte y que la unica razon de colgarse sea por limitaciones de recursos
> de la propia pc donde corran lso pcs o capacidades de inteligencia de los modelos?"

The third and fourth are what this spec is for: depth is a configuration, and the ceilings that
remain are the operator's, the machine's and the model's — named in S5, S6 and the non-goals
rather than implied.

What already survives unchanged, and is not restated here: the settlement transport, the
per-session ledger, the rows and the batch pointer (`docs/spec/hc-native/spec.md`), and the
`subagent` surface (`docs/spec/contracts.md`). This spec adds one manifest key, the graph rules
that key forms, and the second axis the mount needs.

## Domain

Terms, used precisely from here on. An agent's **height** is the tallest chain of spawns the catalog
permits below it, a leaf being 1. A process's **level** is how far it sits from the beginning: the
root is 1. A **subtree** is everything below an agent, without the agent itself. A **chain** is the
ancestors from the root down to an agent, with the agent itself. "Depth" is prose for the idea; when a
number is meant, it is `height` or `level`.

- **S1.** Delegation is a **manifest declaration, not an agent name.** An agent whose manifest carries
  `delegate` is a *delegating agent*; the word "lead" is prose for one, never an identifier piher
  requires. `project-owner`, `tech-lead`, `coordinator` are all valid. The shipped root agent
  declares `delegate` like any other: the process that begins a chain holds no privileged name and
  no exemption for the first spawn.
- **S2.** A *worker* is any agent without `delegate`. Workers are unchanged in every respect: no
  `subagent` tool, no master tree, same brief, same settlement.
- **S3.** `delegate.spawn` **narrows** the agents this agent may spawn. With no `spawn` list —
  `"delegate": {}` — every agent the catalog resolves is a legal target, delegating or not. Flat by
  default is kept by a different rule: nothing delegates unless an agent file says `delegate`, so the
  graph grows only where a human wrote the capability down, and S6's belt bounds what it grows into.
- **S4.** The edge is authorized **by the caller's own file, at spawn**. The refusal names the
  caller agent, the target agent and the entry that was read. Nothing else authorizes: `rules`
  grants tools, `delegate` grants the right to spawn, and an agent with `rules: {"*": "allow"}` and
  no `delegate` spawns nothing.
- **S5.** Two graph faults are refused **when agents load**, naming the file and the entry that
  caused it: a **cycle over written edges** (naming its path) and an edge naming an agent no catalog
  layer resolves. Both are answered by the same walk, and that walk covers the closure reachable
  from the agent being resolved: a broken file stops the branch that names it and nothing else, so no
  builtin file may name an agent only a user catalog could provide. An **open** declaration
  (`"delegate": {}`) contributes no edge to that walk — it would send the walk into catalogs that
  need not exist — so an agent's **height** is the height of the written graph, and an agent declaring
  `{}` reports height 1 with its chain decided at spawn. **No number in the code decides height.**
- **S5b.** The cycle that walk cannot see is refused **at spawn**: a target whose agent already
  appears in the chain it would join is refused, naming the chain. That is a rule with no number in
  it, and it is what stops an open declaration from looping forever.
- **S6.** The **belt**: a **level** ceiling the operator may set. It defaults to the height of the
  written graph from the root; when any declaration on the chain is open, no derived bound exists,
  so the default is no ceiling and the operator's number is the only one. A spawn is refused when
  the child's level would exceed the ceiling, naming the ceiling, the chain so far and the target.
- **S7.** Three contradictions are refused at load, each naming both keys: `delegate` while a rule
  denies `subagent`; `delegate` while `subagent` is absent from `tools` (an agent that mounts the tree
  and cannot use it is a mistake, not a configuration); and `delegate` with a `one-shot` lifetime (a
  agent that exits while its subtree runs is a leak, not a choice). One switch per fact, and no
  silent precedence.
- **S8.** **One catalog.** Agent resolution at every level uses the same base the root passed, so a
  agent name means the same thing at every depth. The spike found the spawner resolving agents from
  the spawning process's own working directory while the spawn resolves against the passed base; the phase
  that touches spawn makes them agree, and this promise says which wins.
- **S9.** **Levels do not leak.** A process lists and accounts for its own children only: the root's
  `list` never shows a grandchild, the root's ledger holds no row for one, and a grandchild's
  settlement is never delivered upwards past its own parent. Every delegation record lives in one
  directory per repository, so a listing must tell three cases apart — my children, my subtree
  (shown by its own parent, never by me), and another session's live work, which stays visible as it
  is today — and the delegation record therefore carries the chain S14 defines, its agents and the
  sessions they belong to, because an agent name alone cannot tell my child from another session's
  child. A record written before chains existed stays visible rather than being hidden.

## One process, two facts

- **S10.** Two **independent** facts travel with a spawn and are never folded into one flag: *I am
  a child* (I owe a settlement and carry delegation identity) and *I may delegate* (I mount the
  master tree). Both can be true at once, and that is the whole mechanism of depth.
- **S11.** A delegating child keeps **every** child meaning it has today — settlement document,
  delegation marker, `piher-delegation` prompt section, command watch, one-shot exit — and gains
  the master tree. There is no third mode and no new process kind: an agent that delegates is a
  master and a worker at the same time.
- **S12.** An agent that may delegate has the complete master surface at any depth: `spawn`, `send`,
  `resume`, `output`, `reports`, `inbox`, `list`, `interrupt`, `retire`, `bg_job`, and the agent
  catalog it picks from. The mount is a property of the **process**, fixed when it starts: the agent
  manifest cannot change mid-session, and no switch command exists.
- **S13.** A child whose own agent declares no `delegate` has **no `subagent` tool at all** —
  absent, not a tool that refuses. The capability is missing, so it cannot be argued into trying.
- **S14.** The two facts are carried to the child at spawn, alongside the chain that produced it
  (the root's session, the pane that delegated it, the agents from the root down). They belong to the
  **agent, not to the launch**: a revived process re-derives them from the stored agent's file, so a
  resumed delegating agent keeps its subtree and a resumed worker stays one. The keys are declared in
  the environment catalog in the same phase that gives them a reader; until then no document may
  name them, and the docs guard enforces that.

## Accounting

- **S15.** Every level's settlement states **its own subtree**: children spawned, settled, failed.
  The parent's row for that agent carries those numbers, so a root's accounting stays honest at any
  depth without reading below its child. The same formula, applied once per level — a number never
  claims what it did not verify.
- **S16.** The ledger stays per session. Every delegating level writes its own settlement file
  beside the same `.piher/tasks/`, which resolves to the **main checkout** for every worktree of
  the repository (`task-store.ts:29`), so two masters at any depth share the directory and never a
  cursor.

## Lifecycle

- **S17.** `retire` and `interrupt` on a delegating agent reach its **whole subtree**: after
  `retire`, no pane below it is running. Whether that cascades one level at a time or enumerates
  the descendants is an implementation choice, not a promise; the scarce resource is memory, and
  piher owns the enumeration.
- **S18.** A level that ends without settling leaves its subtree accounted for: its parent's row
  states the subtree as failed or unknown rather than dropping it.

## The shape this asks of an agent file

The only new key is `delegate`, and a three-level chain is three files, not a configuration:

```json
{
  "agent": "project-owner",
  "manifest": {
    "tools": ["read", "bash", "edit", "write", "ffgrep", "subagent", "bg_job"],
    "rules": { "subagent": "allow", "terminal": "deny" },
    "delegate": { "spawn": ["tech-lead", "reviewer", "recon"] }
  }
}
```

```json
{
  "agent": "tech-lead",
  "manifest": {
    "tools": ["read", "bash", "edit", "write", "subagent"],
    "rules": { "subagent": "allow" },
    "delegate": { "spawn": ["worker-default", "reviewer"] }
  }
}
```

`project-owner` reaches `worker-default` only through `tech-lead`, so the depth of this catalog is
three, and it says so in two lines that a reviewer can read. An agent with `"delegate": {}` may spawn
any agent the catalog resolves, so what it stops at is what its catalog declares; an agent with no
`delegate` key at all is a worker, whether it says so or not.

## Words this spec keeps

- "solo ese podria llamar a otros agentes agents que no sean leads" → S3, S4: an edge is authorized
  by a written declaration, and the default writes none of its own.
- "cadan agente ... sigue siendo master" → S10, S11: the root is unchanged and needs no new mode.
- "otras personas ... pudieran definir su config para depths mas profundos" → S3, S5, S6: depth
  is the catalog's, the belt is the operator's, and the code holds no number.
- "la unica razon de colgarse sea por limitaciones de recursos ... o capacidades de inteligencia" →
  the non-goals: what a deep chain still costs is latency and rolled-up numbers, not mechanism.

## Non-goals

- **N1.** No level constant in the code. Depth three or more is not a non-goal any more: it is one
  written edge per level, and height is derived from those edges.
- **N2.** No direct root↔grandchild channel: no messaging shortcut, no shared ledger, no exception
  to S9 for "urgent" cases. Latency of the chain is accepted, not optimized: a settlement climbs
  one level per process.
- **N3.** No new transport. Settlements, rows, batch pointers and `inbox` are reused as they stand.
- **N4.** No change to checks and worktrees: a worktree still never runs the suite, and the
  artifact slot rule is untouched by nesting.
- **N5.** No per-level agent catalogs: one base, inherited (S8).
- **N6.** No breadth budget in this spec. Depth does not bound fan-out — 5 levels of 8 children is
  a width question, and it already exists at depth two. A descendant budget is added only if P4's
  measurement says the level belt is not the number that protects a machine.
- **N7.** No sandbox or tool-policy inheritance beyond the manifest the child already receives.

## Assumptions

- **A1.** A delegating agent both coordinates and does its own work. The research's warning is
  about cost and context, not correctness: each level spends a fresh context window. Recorded,
  measured at P4, not designed around.
- **A2.** Two masters in one repository are safe because every ledger is keyed by session; P1
  proves it at one level and S16 states it for all of them.
- **A3.** No user's catalog changes shape by upgrading: every agent file that exists today declares
  no `delegate` and stays a worker, and the one file that gains the key is the builtin root's, which
  selects exactly the behaviour it has today (it may spawn any agent it can resolve).

## Seams these promises are tested at

Fewer is better; these are the highest available.

1. **The agent graph** (new, pure): S3–S6 — edges, cycles with their path, derived height, all
   three contradictions of S7.
2. **The mount decision** (pure, exists as a plan function): S10–S13, which facts a process gets
   by declaration and by level.
3. **Settlement content** (pure, exists): S15 — a level's subtree counts ride today's row builder.
4. **Reaping** (fake core, exists): S17, S18 — `retire` on a delegating agent produces the
   descendant retires in order.
5. **Live chain** (manual, P4): three levels, then a 5 × 3 run, numbers into the plan's log.

## Open questions

- **U1.** Is the core's child enumeration transitive, and does `retire` on a parent return before or
  after its children die? Decides nothing about ownership — S17 says it is ours either way — only
  how many calls it takes. → spike, before the reaping phase.
- **U2.** Cascade one level at a time, or enumerate the subtree from the closing level? The answer
  to U1 decides the cheaper one; either satisfies S17.
- **U3.** What does a three-level chain cost in RSS and in the root's attention, and a 5 × 3 run?
  And does that measurement say the level belt alone protects a machine, or that a breadth budget
  earns its own knob (N6)? → measured at P4, never assumed. Attention is recorded as an observation
  ("the root acted on N of 5 rows"), not as a pass or a fail.
