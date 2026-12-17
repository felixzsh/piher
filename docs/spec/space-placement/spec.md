# A child's pane belongs to its repo's space, not to its parent's

purpose: **placement is a property of where the child runs**, not of who spawned it. The space
comes from the child's `cwd`, the tab comes from the caller's `tab` argument resolved inside that
space — so a lead sits in the space of the repo it owns and its workers sit beside it, instead of
every pane piling into one tab of whoever delegated.

done when: with the suite green, a live run of seven leads (one per repo of the workspace) shows
each lead's pane inside its own repo's space, no space created for a lead, and no pane at all in the
root's space; a worker spawned by a lead lands in that same space, in the tab its lead named; an
explorer leaves no pane; a second spawn naming the same tab joins the one that exists instead of
making another; and with the app closed every spawn still succeeds with no pane and no error.

## Domain

- A **space of a directory** is the herdr space whose live terminal runs in that directory. The app
  is the only authority on it: piher asks, it never guesses from a folder name. Where a terminal
  runs is its foreground program's folder (`foreground.cwd`), not the folder it was launched in
  (`cwd`): a person walks a shell into a repo, and the space they named on the way there lives where
  the shell is now.
- A **placement** is the pair (space, tab) a spawned terminal's pane appears in, written as the
  `herdr.space` and `herdr.tab` labels at spawn.
- A **checkout** is a working tree piher created under its worktree root; its space is the id
  `checkoutSpaceId(path)` returns (D100), unchanged by this spec.

## S1 — one rule, derived from the spawn

The space comes from the child's `cwd`; the tab comes from the caller's `tab` argument, resolved
**inside** that space. Nothing about the caller's own pane enters the decision: not its space, not
its tab, not whether it has a pane at all.

## S2 — the space of a `cwd`

A spawn whose `cwd` is inside a directory that is the live cwd of a space's terminal gets exactly
that space id as `herdr.space`. The lookup is the app's space list joined to the core's terminal
cwds; the match is on the directory, not on the space's name, because names repeat and ids do not.
Inside a **checkout** the space is the checkout's own (D100 keeps its behaviour): the rule is one,
the source of the id differs.

When two spaces both hold a terminal in that directory, the caller's own space wins if it is one of
them; otherwise a space of the caller's own workspace; otherwise the lowest space id, so a repeated
spawn never alternates between tabs. The same repo opened in two workspaces is the case that needs
the middle step, and without it the pane lands in a workspace the person is not looking at.

The caller's own space is its placement label, or — when it carries none, as a person's terminal
does — the space the app says holds its terminal. Its workspace is read from the app's own `desks`
groups in `shared.json`: piher reads the file through the app boundary and never its meaning, and no
group at all (an unreadable file, a shape it does not know, a space no workspace keeps) leaves the
old lowest-id answer in place.

## S3 — one tab per name, in that space

`tab` names a tab **of the resolved space**. The first pane with a given name creates that tab
there; every later pane with the same name joins it. A spawn with no `tab` joins the tab the space
already has, which is what a checkout does today.

*(Amended during P2: a `cwd:` spawn does not mint a tab id from the name. The first pane takes
the tab the space already has, and a later spawn joins the tab a sibling sits in, read back from
the core. Minting one id per (space, name) is P4's, proven live with two repos.)*

## S4 — lifecycle gates the pane, not the agent name

A **persistent** agent (`lead`, `worker`, and anything whose manifest does not say `one-shot`)
opens a pane in its resolved space. A **one-shot** agent (`reviewer`, `explorer`, `researcher`)
opens none unless the caller passes `tab` explicitly: a process that exits right after its report
leaves a pane that blinked for nothing.

*(Amended during P1: the gate scopes the `cwd:` path. A `worktree:` spawn already places its pane in
the checkout's own space — the checkout's, not the caller's — and a one-shot's settlement closes
that space, so that path keeps its behaviour.)*

## S5 — no space, no pane, never a fallback

A spawn whose `cwd` resolves to no space — the directory is in none, or the app does not answer —
proceeds with no placement, exactly as today. It never falls back to the caller's space, and the app
being closed is never an error: the spawn succeeds, the child runs, no pane exists.

## S6 — piher still speaks to the app in one place

The lookup lives behind the existing app boundary (`worktree-io.ts`), reaches it best effort, and
never fails a spawn. It only **reads**: `adopt()` in the app makes an unknown space or tab under the
label's id, so a placement is written with labels and needs no app call at all.

*(Superseded by the spike on U1: this statement first said creating a tab was the one write this
spec added. It is not a write, and that clause is gone.)*

## S7 — placement is a fact of the task record

The resolved space id and tab id are written when the task is created and reused by `resume` and by
a revive, so a relaunched task lands where it was. A space that no longer exists means no placement,
never a different space.

## S8 — what this replaces

The old gate was `visible: tab != null`, with the pane landing in a tab of the caller's space and no
pane otherwise. A caller that wants panes beside itself now names its own `cwd`, or the tab of the
space it is in; `tab` alone no longer pulls a child into the caller's space.

## Non-goals

- Arranging spaces: moving, nesting, renaming or closing what the person made. The app's workspace
  mod keeps doing that, and this spec only feeds it a space id.
- Closing a tab piher created once its last pane dies. It stays until the person closes it.
- A pane for every agent, or a pane configuration knob. The lifecycle rule is the whole policy.
- Spaces on a remote machine: the lookup is local, and a remote repo keeps today's behaviour.

## Assumptions

- The app's `ls` reports each space's terminals, and the core's `ls` reports each terminal's cwd.
  Both are already read elsewhere in piher, so the join needs no new source. **Amended:** the core
  also reports the launch folder as `cwd` and the current one as `foreground.cwd`; the join reads the
  current one, so a `cd` inside a space moves it and a stale launch folder never decides a placement.
- **Added by the two-workspace tiebreak (S2):** the app's workspaces are the `desks` groups of its
  `shared.json`, at the app's home (`HERDR_APP_HOME`, else `XDG_CONFIG_HOME/herdr-app`, else
  `~/.config/herdr-app`). They belong to the app's spaces mod, so only the ids in each `keep` are
  read. Reading a file is not a write, and a missing one is no answer, never an error.
- **Resolved (U1):** the app adopts an unknown space or tab under the label's id, unnamed
  (`window.rs:2304`, `adopt`), and splits into one it already has. Placement is therefore
  label-only: no app call creates a tab, and the tab piher names stays unnamed until someone renames
  it. Naming it is out of scope.

## Seams these promises are tested at

Fewer is better; these are the highest available.

1. **Placement resolution** (pure, new): S1, S2, S5 — a `cwd` plus a fixture of spaces and terminals
   answers a space id or nothing, including the tiebreak of S2.
2. **Lifecycle gate** (pure, beside the existing placement planner): S4 — a persistent and a
   one-shot agent, with and without `tab`.
3. **Record round-trip** (fake core, exists): S7 — `resume` after a restart lands in the recorded
   space and tab; a missing space means no placement.
4. **App boundary** (fake app, exists): S3, S5, S6 — the second spawn joins the first's tab, and an
   unreachable app leaves the spawn successful and pane-less.
5. **Live run** (manual): S1–S4 together, on the seven repos of one workspace.

## Open questions

- **U1.** Does the app adopt a label naming an unknown **tab** id by creating it, the way it does
  for an unknown space? **Resolved by the spike at P1: yes.** `adopt()` makes a space or tab it does
  not know under the label's id, unnamed, and splits into an existing one
  (`herdr-app/src/window.rs:2304`). S3's creation is label-only, and P2 keeps no `tab new` call.
