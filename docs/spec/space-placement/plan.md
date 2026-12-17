# Plan — a child's pane belongs to its repo's space

spec: `docs/spec/space-placement/spec.md` · contracts it amends: the `spawn` input row of
`docs/spec/contracts.md` (what `tab` now scopes to) · decision to add at acceptance: D121 in
`docs/decisions.md` (the rule and the reason the old `visible: tab != null` gate died) · untouched:
`docs/spec/hc-native/spec.md`, `docs/spec/delegation-depth/spec.md`

base: `master` @ `9aa4202` · push: **no** · parallel: **no** (one checkout, phases sequential) ·
red-at-end: **not allowed** (a phase that leaves the suite red is not accepted)

Delivery policy is the one already agreed for this repository's work: base `master`, no push, no
parallel phases, every boundary green. Nothing here is provisional; `spec-loop` starts from this
file alone.

checks (once, run at every phase boundary):

```sh
cd packages/ext && npm test     # tsc --noEmit + the whole suite (240 s timeout inside the script)
```

## Non-goals

- Arranging, renaming or closing the person's spaces (see the spec's non-goals).
- A pane policy knob, a config key, or a new tool argument. The lifecycle rule is the policy.
- Touching the workspace mod in `~/.config/herdr-app`: it already files a space into the workspace
  that owns its repo, and this work only feeds it the right space id.

## Unknowns

U1. Does the app adopt an unknown **tab** id by creating the tab, as it does for an unknown space?
    → **resolved before P1** by reading the app's own source (`window.rs:2304`, `adopt`): yes, it
    makes an unknown space or tab under the label's id, unnamed, and splits into an existing tab.
    Placement is label-only, so P2 carries no app call and S6's write clause is superseded.

## Phases

| Phase | Outcome (one line) | Acceptance (can fail) | TDD | blocked_by |
| --- | --- | --- | --- | --- |
| P1 | A spawn with `cwd:` in a repo that has a space names that space, so the pane appears there; one-shot agents still open none | a unit test resolves the space id from a spaces+terminals fixture, the tiebreak included, and a fake-core spawn asserts `herdr.space` on the terminal; a one-shot spawn with no `tab` asserts no placement label | on · `cd packages/ext && npm test` | none |
| P2 | `tab` names a tab of the resolved space and a second spawn joins it, by labels alone; no space or no app means no placement and a successful spawn | two spawned terminals carry the same `herdr.tab` inside the repo's space; with the app refusing, both spawns still succeed and carry no placement label | on · `cd packages/ext && npm test` | P1 |
| P3 | `resume` and revive land in the recorded space and tab; a space that is gone means no placement | a record round-trip asserts the same space and tab after a restart, and a deleted space asserts no placement and no error | on · `cd packages/ext && npm test` | P1 |
| P4 | The matrices from the spec's `done when`, on the seven repos of one workspace | seven leads, seven spaces, zero panes in the root's space, one lead's workers in its tab, one explorer with no pane, the same `tab` name in two spaces makes two tabs, and a closed-app run that still spawns | off · live acceptance, no runnable test | P2, P3 |

## Log

P1 done: `053aab4` (tests `8285936`, RED quoted: `tsc` could not resolve `src/space-placement.ts`),
Risk: item 1 (spawn path + app boundary), suite green:
711 tests, 710 pass, 0 fail, 1 skipped (pre-existing `E10 open`), 21.7 s, tsc clean.
Route: delegated (worker `t1nr`).
Review: `t1nt` interrupted after 30 min without a report;
the parent read the whole src diff instead.
Spec amended during the phase: S4's lifecycle gate scopes the `cwd:` path (a checkout's space keeps
today's behaviour). Open for P4: a `cwd:` shallower than the space's terminal
(a terminal `cd`'d deep) resolves to no space, which is what S2 says but has never been seen live.

P2 done: `e95b91c` (tests `cdfce2d`, RED: 3 failing `cwd`/`tab` spawns), Risk: item 1, suite green:
714 tests, 713 pass, 0 fail, 1 skipped (pre-existing `E10 open`), 17.8 s, tsc clean.
Route: delegated (worker `t1nr`); review: the parent read the src diff (79 changed lines).
Spec amended: S3's name-to-id minting moves to P4; a `cwd:` spawn joins the space's tab.

P3 done: `a33eba9` (tests `470e14d`, RED: 2 failing round-trips), Risk: item 1, suite green:
716 tests, 715 pass, 0 fail, 1 skipped (pre-existing `E10 open`), 19.5 s, tsc clean.
Route: delegated (worker `t1nr`); review: the parent read the src diff (133+/14-).
Open: old rows carry no recorded space and keep P2's placement (no migration);
live adoption is P4's.

P4 BLOCKED, not accepted: this live session loaded the extension before P1, and piher does
not hot-reload it — a `cwd:`+`tab:` probe landed in the caller's space (`tbpiher-probe`), the old
rule. Rerun in a fresh session on this checkout: spawn one worker per repo with `cwd:` and no
`tab`, then read `hc get <pane> --json`: `herdr.space` must be the repo's own space, and the root's
space must hold no new pane. Six leads (panes t1ny,t1p0,t1nz,t1p1,t1p2,t1p3) already orient
themselves; their summaries double as the multi-repo map when they settle.

P4 done: live run after `/reload` at `1b41912`, Risk: none (live acceptance only, no code changed by
the run). Four spawns, each label read with `hc get <pane> --json`:
- worker `cwd:` herdr-core, no tab -> `herdr.space` = herdr-core's own space `sp650ef6…`
- worker `cwd:` gentle-shell, `tab: p4` -> gentle-shell's space `sp6d7ad3…`
- worker `cwd:` pi-herdr-agents, `tab: p4` -> pi-herdr-agents' space `spbd3475…` (same name, other
  space, no collision)
- explorer `cwd:` herdr-app, no tab -> no `herdr.space`, no `herdr.tab` (one-shot opens no pane)
And the root's space kept its 3 tabs: no pane of the run landed in it.
Not exercised: a lead spawning its workers (the tab join is asserted by tests, not seen live), a run
with the app closed, and the S2 corner where a `cwd:` is shallower than the space's terminal.
Deviation: six repos, not seven — `probe-shell` is `/tmp` and carries no lead.
