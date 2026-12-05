# t3-bridge

**Plugins for [T3 Code](https://github.com/pingdotgg/t3code).** Give every agent T3 runs new skills, commands and
reactions to events, without changing T3 and without tying yourself to one agent vendor.

> **Unofficial.** t3-bridge is an independent project. It is not affiliated with, endorsed by, or maintained by
> T3 Tools, Inc. "T3 Code" is their trademark.

```sh
npm install -g github:pogorelov17/t3-bridge
t3-bridge install            # creates ~/.t3-bridge, changes nothing else
t3-bridge plugin new hello   # your first plugin, ready to edit
```

```mermaid
flowchart LR
  you([You]) --> T3[T3 Code]
  T3 --> A1[Agent] & A2[Agent]
  B[t3-bridge] -- "skills + instructions" --> A1 & A2
  A1 & A2 -- "t3-bridge call …" --> B
  T3 -- "events: run finished, input needed" --> B
  B -- "JSON in / JSON out" --> P1[Plugin] & P2[Plugin] & P3[Plugin]
```

Installing t3-bridge changes nothing: with no plugin enabled, T3 works exactly as before. Each plugin you enable then
works in every chat of every T3 project, with any agent you have connected to T3.

## What a plugin is

A folder with a `plugin.json` and any of these parts. Code can be in any language.

| Part | What it does | Example |
|---|---|---|
| **Skills** (`SKILL.md`, the open Agent Skills format) | Teach agents something. Installed into each agent's skill folder. | "When asked about recent runs, run `t3-bridge call journal.show`." |
| **Commands** | Programs an agent (or you) runs with `t3-bridge call <name>`. | Create a VM, query a service, print a report. |
| **Hooks** | Programs t3-bridge runs on a moment: a T3 run finished, input is needed, a schedule, a custom event. | Send a notification, write a log, clean up. |

Skills are installed with an **activation** you choose: `always` (in every chat), `auto` (the agent loads the skill
when your request matches it) or `manual` (only in threads started with `t3-bridge run --plugin <id>`).

## Example: `journal`

[`examples/journal`](examples/journal) keeps a journal of every finished T3 run, and teaches the agent to read it.
It needs no account or key.

```sh
t3-bridge enable journal     # bundled example
t3-bridge connect            # once: approve t3-bridge in T3 so it receives T3 events
t3-bridge serve              # keep running: delivers events and schedules to hooks
```

Then ask any agent in T3: *"What happened in recent runs?"* It runs `t3-bridge call journal.show` and answers from it.
`t3-bridge disable journal` removes exactly what was added.

## Write your own

- **[Write your first plugin](docs/write-a-plugin.md)** — ten minutes, step by step, runs locally.
- **[Plugin reference](docs/reference.md)** — manifest, skills and activation, commands, hooks and moments, config.
- **[Testing plugins](docs/testing.md)** — `t3-bridge plugin check`, running executables by hand, automated tests.

## Commands

| Command | What it does |
|---|---|
| `t3-bridge install` / `uninstall` | Create t3-bridge's folder / disable everything and remove all it added. |
| `t3-bridge enable <path-or-id> [--activation …] [--project DIR]… [--config K=V]…` | Enable a plugin everywhere, or only in some projects. |
| `t3-bridge disable <id>` | Disable a plugin; everything it added is removed. |
| `t3-bridge list` | Plugins, their state, and whether T3 events are connected. |
| `t3-bridge call <command> [JSON]` | Run a plugin command. |
| `t3-bridge emit <event> [JSON]` | Send a custom event to the plugins that handle it. |
| `t3-bridge run --plugin <id> "<task>"` | Start a T3 thread whose first message carries the plugin's entry skill. |
| `t3-bridge connect` / `disconnect` | Sign in to T3 once (you approve it in T3) / forget it. |
| `t3-bridge serve` | Run schedules and hooks on T3 events. |
| `t3-bridge plugin new <id>` / `plugin check <dir>` | Scaffold a plugin / validate it and run each executable once. |

## How it works with T3

- t3-bridge uses only T3's documented surfaces: the `t3` CLI and the outside MCP endpoint with its events.
  It never reads T3's database and never edits T3's settings.
- Skills go into the agents' user-level skill folders, and `always` adds a short marked block to their instruction
  files. Which folders and files those are is data in [`config/targets.default.json`](config/targets.default.json);
  override any key in `~/.t3-bridge/targets.json`. The code names no agent vendor.
- Every change is recorded in `~/.t3-bridge/ledger.json`, so `disable` and `uninstall` remove exactly what was added
  and never touch content you wrote.
- Needs Node.js 24 and T3 Code 0.1.13 or later (T3 events arrived in 0.1.12). Linux; macOS likely works, untested.

## Develop

```sh
npm install
npm test            # builds, then runs every test with node:test
npm run lint:names  # src/ and examples/ must not name an agent vendor
```

MIT License.
