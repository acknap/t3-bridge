# t3-bridge

**Plugins for [T3 Code](https://github.com/pingdotgg/t3code), in any language.**

A plugin is a folder of [Agent Skills](https://agentskills.io), commands and hooks. Enable it once and it works in
every chat of every T3 project, with whichever agent you picked in T3. Write your own in minutes.

> **Unofficial.** t3-bridge is an independent project. It is not affiliated with, endorsed by, or maintained by
> T3 Tools, Inc. "T3 Code" is used only to say what this works with.

```sh
npm install -g github:pogorelov17/t3-bridge
t3-bridge install            # creates ~/.t3-bridge — changes nothing else
t3-bridge enable journal     # try the bundled example
t3-bridge serve              # deliver T3 events to plugin hooks (keep it running)
```

Installing t3-bridge changes nothing in T3. With no plugin enabled, T3 behaves exactly as before.

## How it fits

```
          you
           │
   ┌───────▼────────┐  events (turn finished, input needed)   ┌──────────────────────┐
   │    T3 Code     │ ───────────────────────────────────────▶│      t3-bridge       │
   │  (unchanged)   │◀─────────────── t3 thread start ─────────│  serve · call · run  │
   └───────┬────────┘                                          └──────────┬───────────┘
           │ starts                                                       │ JSON on stdin/stdout
   ┌───────▼────────┐   reads skills from its   ┌──────────────┐  ┌──────▼───────────────┐
   │  any agent     │◀── user-level folders ────│  skills/     │  │ plugin executables   │
   │  (in a chat)   │── runs `t3-bridge call` ─▶│  (copied in) │  │ any language         │
   └────────────────┘                           └──────────────┘  └──────────────────────┘
```

- **Skills** are copied into the folders agents already read (`~/.agents/skills`, `~/.claude/skills`, …), so the
  agent knows what your plugin offers. The list of folders is data in
  [`config/targets.default.json`](config/targets.default.json), not code.
- **Commands** are small programs the agent (or you) runs with `t3-bridge call <name>`.
- **Hooks** are programs t3-bridge runs when something happens: a T3 turn finishes, an agent waits for input,
  a schedule fires, a plugin is enabled, or another plugin emits an event.

## Write your own plugin

```sh
t3-bridge plugin new my-plugin     # a working plugin: one skill, one command, one hook
t3-bridge plugin check my-plugin   # validates it and runs every executable once
t3-bridge enable ./my-plugin
```

Start here: **[Write your first plugin](docs/write-a-plugin.md)** — ten minutes, step by step.
Then: [Plugin reference](docs/reference.md) · [Testing plugins](docs/testing.md).

## Example

| Plugin | What it shows |
|---|---|
| [`journal`](examples/journal) | A hook that records every finished T3 turn, a command that prints the journal, and a skill that makes the agent use it when you ask "what happened in recent runs?" No credentials needed. |

## Commands

| Command | What it does |
|---|---|
| `install` / `uninstall` | Create t3-bridge's folder / disable every plugin and remove everything t3-bridge added |
| `enable <path\|example> [--activation always\|auto\|manual] [--project <dir>]` | Enable a plugin everywhere, or for listed projects only |
| `disable <id>` / `list` | Disable a plugin and undo exactly what it added / show enabled plugins |
| `call <command> [json]` / `commands` | Run a plugin command / list commands of enabled plugins |
| `emit <event> [json]` | Send a custom event to every plugin with a hook for it |
| `run --plugin <id> "<task>"` | Start a T3 thread whose first message carries the plugin's entry skill |
| `serve` | Deliver T3 events and schedules to hooks until stopped |
| `events` | Check the connection to T3 and list the events it offers |
| `plugin new <id>` / `plugin check <dir>` | Scaffold a plugin / validate one |

## Requirements

- Node.js 24 or later, on Linux.
- T3 Code 0.1.13 or later for `serve` (events) and `run`. t3-bridge talks to T3 only through its documented
  `t3` CLI and MCP events; it never reads T3's database or edits T3's settings.

## License

MIT
