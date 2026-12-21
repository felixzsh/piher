# Configuration

Two planes, and nothing else: **agents** (per file) and **env** (`PIHER_*`).

## Start here

```text
/piher-config            # plane index; hands a guided change to the agent
/piher-config show all   # effective value + where it came from, per key
/piher-config show agents # the agent plane only
/piher-config show env   # the env plane only
/piher-config check      # validation across both planes
/piher-config doc        # write the current state to a report file
```

The command is **read-only**: it writes no configuration file. A change is made by the agent with
ordinary `edit`/`write` after it explains the effect, shows the diff and gets a confirmation — and
write locks apply as usual.

## The two planes

| Plane | Where it lives | Applies |
|---|---|---|
| `agents` | `<base>/.piher/agents/<name>.json`, then `~/.pi/agent/piher/agents/<name>.json`, then the bundled `src/agents/` | at the next spawn that names the agent |
| `env` | the process environment | to new processes only |

Precedence inside the agents plane is the order above: the first layer that has the file wins, and a
malformed file is an error at the layer that holds it — piher never falls through to a lower layer
silently. `<base>` is the directory the process was **started with** (`PIHER_AGENT_BASE`, else its cwd),
and a spawned child inherits its spawner's base — so an agent name resolves to the same file at every
depth, and a worker placed with `cwd:`/`worktree:` still reads its agents from the base it was given
rather than from the checkout it works in. `master` and `worker-default` are reserved: they are read
from the bundle only, so a stray file cannot hijack them.

The env plane is one registry (`packages/ext/src/options.ts`): a knob has one name, one default, and
one set of bounds, shared by the runtime and by this catalog. `PIHER_SUBAGENT`, `PIHER_DELEGATE`,
`PIHER_DELEGATION`, `PIHER_AGENT_MANIFEST` and `PIHER_AGENT_BASE` are not options: they are contracts
handed to a child at spawn. `PIHER_SUBAGENT` is *I am a child* and `PIHER_DELEGATE` is *I may
delegate*: the second is written only when the spawned agent declares `manifest.delegate`, so a child
can hold a master tree and owe its own settlement at the same time. `PIHER_MAX_LEVEL` is both: the one
knob a spawn resolves and hands down, because a level means the same thing at every depth. It has three
values — unset derives the ceiling from the chain the caller's declaration names plus the level it
starts from (and none when an agent on that chain declares `delegate: {}`), `0` says no ceiling, `n ≥ 1`
is that level — and anything else refuses the spawn (and `check` names it) instead of being read as one
of the three.

## Which plane do I edit?

| I want to… | Plane | How | When it applies |
|---|---|---|---|
| Add a constrained worker agent manifest | `agents` | Write `<repo>/.piher/agents/<name>.json` (schema: `packages/ext/schemas/agent-manifest.schema.json`) | the next spawn that names it |
| Pin a model or thinking level to an agent | `agents` | `model: "provider/model"`, `thinking: "low"` in the manifest | the next spawn |
| Let an agent spawn its own workers | `agents` | `manifest.delegate: {}` (any agent the catalog resolves) or `manifest.delegate: { "spawn": ["<agent>", …] }` (narrowed) | the next spawn of that agent |
| Bound how deep the chain may go | `env` | `PIHER_MAX_LEVEL`: `0` for no ceiling, `n ≥ 1` for that level (the root is level 1), unset to derive it from the chain the caller's declaration names (none when an agent on it declares `delegate: {}`) | new pi processes, then the whole tree they spawn |
| Make an agent clean itself up | `agents` | `lifecycle: "one-shot"` | at that worker's settlement |
| Keep an agent out of the model-facing list | `agents` | `modelInvocable: false` (still launchable by name) | immediately |
| Change a timeout or window | `env` | Export the `PIHER_*` variable | new pi processes |
| Change the notice body budget (reports and terminal tails) | `env` | `PIHER_NOTICE_BODY_BUDGET_BYTES` (default `4096`) | new pi processes |
| Choose where terminal logs are written | `env` | `PIHER_TERMINALS_DIR` (default: system temp `piher-terminals`) | new pi processes |
| Make a write conflict block instead of warn | `env` | `PIHER_WRITE_LOCK=1` | new pi processes |
| Change pi's own compaction | — | pi's `/settings`; piher neither reads nor proxies it | new session |

Every knob with its default is listed in the repository README's configuration table.

## Let the agent drive a change (recommended)

`/piher-config` with no arguments prints the plane index and injects a fixed procedure for the model:
read the effective value and its source, point at the documentation for that plane, explain the
effect and its cost, offer candidate values, ask what the person wants to achieve, show the diff and
how it takes effect, wait for confirmation, apply it with `edit`/`write`, then re-read with
`/piher-config check`.

Configuration touches cost (tokens), safety (keys leaving the machine) and lifecycle (hot reload vs a
new process), so a guided, constrained path is less error-prone than raw JSON — while the command
itself stays read-only and the actual write still goes through the normal tools and locks.

## Safety and troubleshooting

- **The command never dumps `process.env`**: it reads only the keys the catalog registers, and
  secret-shaped keys render as `***`.
- **"I changed it and nothing happened"** — `check` first: an out-of-bounds value is reported and the
  runtime falls back to the default. Then confirm whether a new process is needed; env is read once at
  start.
- **"The agent is not applied"** — `show agents` prints every layer it looked at; `check` lists broken
  JSON and ignored built-in homonyms.
- **"A write was blocked"** — `/piher-locks` names every holder; the same table is in the
  `piher.lock.<hash>` labels (`hc get <terminal> --json`).

## Related

| Document | Content |
|---|---|
| [decisions.md](decisions.md) | The design decision index, each row anchored to the code |
| [agent-manifest.schema.json](../packages/ext/schemas/agent-manifest.schema.json) | The agent contract: keys and types |
| [INSTALL.md](INSTALL.md) | Install, use, compatibility matrix |
