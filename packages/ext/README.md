# piher

The pi extension behind **piher**: it registers the `subagent` and `terminal` tools and runs what they
start as [herdr-core](https://herdr.dev/) (`hc`) terminals, which the optional **Herdr app** shows as
spaces, tabs and panes.

A subagent is a separate pi session in its own terminal — its own context, visible in the app, and
attachable by a human at any time. Inside a core terminal (`HC_TERMINAL_ID` / `HC_TERMINAL_SOCKET`)
both tools are live; outside one they are not registered, and the extension only replays what a
transcript already recorded.

## Install

```sh
curl -fsSL https://releases.herdr.dev/core/install.sh | sh   # herdr-core, required for the tools
pi install npm:piher                                        # this package
```

`pi update --extensions` updates it, `pi remove npm:piher` removes it. Without `hc` the package still
loads and both tools answer with that install command instead of running anything.

## What it registers

| Surface | Names |
|---|---|
| Tools | `subagent` (`spawn`, `send`, `retry`, `output`, `reports`, `inbox`, `list`, `interrupt`, `resume`, `suspend`, `retire`, `help`), `terminal` (`run`, `send`, `keys`, `read`, `wait`, `interrupt`, `exec`, `file`, `put`, `status`, `list`, `kill`, `rm`, `help`) |
| Commands | `/piher-config`, `/piher-locks` |
| Skill | `piher-tools` — judgement for both tools: delegation, the answer-or-`BLOCKED:` report contract, and the terminal recipes (background, readiness, bounded reads, interrupt/cleanup, machines) |
| Session entries | `piher.delegation`, `piher.settlement`, `piher.terminal-exit`, `piher.config-guide` — settlement and terminal notices share one session ledger, buffer, wake policy and body budget |
| Terminal labels | `piher.lock.<hash>`, `piher.terminal` / `piher.terminal.meta` (piher's own; the metadata names the owner session for reload adoption); `hresume` is the worker's, written by its Herdr extension |

## Package contents

```
src/          # the extension
src/agents/   # bundled agent manifests (master, worker-default)
schemas/      # agent-manifest JSON schema
skills/       # the shipped skill
test/         # node --test suites
```

## Requirements

- Node ≥ 22
- pi ≥ 1.4.0 (`@earendil-works/pi-coding-agent`) — its native OSC 7501 reporter is the only status source
- herdr-core `hc` ≥ 0.1.16 — required for both tools
- Herdr app (optional) — display only

## Development

```sh
npm install --ignore-scripts      # from the repository root
npm test                          # typecheck + node --test
```

The repository README covers the architecture, agents, the task documents, configuration and the
plugin-conflict rules.

## License

MIT
