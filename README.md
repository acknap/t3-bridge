# t3-bridge

Extend T3 Code with plugins made of Agent Skills, shell commands and event hooks. A plugin is a folder with a JSON manifest and executables in any language.

Unofficial. Not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

**Requirements** — Linux, Node.js 24+ and T3 Code 0.1.13+ for live threads and events.

From this checkout:

```sh
npm ci
npm pack
npm install --global ./t3-bridge-0.1.0.tgz
t3-bridge install
```

```mermaid
flowchart LR
  T3[T3 Code] --> Agents[Configured agents]
  T3 -->|MCP events| Bridge[t3-bridge]
  Bridge -->|Thread CLI| T3
  Bridge -->|Installs skills| Agents
  Agents -->|Calls plugin commands| Bridge
  Bridge -->|JSON over stdin and stdout| Plugins[Plugin folders]
```

## Example

Run these commands from the checkout. Use the same T3 URL for authorization and serving events.

```sh
t3-bridge plugin check examples/journal
t3-bridge enable examples/journal
t3-bridge auth --t3-url http://127.0.0.1:3773
t3-bridge serve --t3-url http://127.0.0.1:3773
```

Approve the OAuth request in your browser when `auth` prints its URL. Keep `serve` running, finish a turn in T3, then ask in a fresh chat, “What happened in recent runs?” The journal skill tells the agent to read the recent results through `t3-bridge call journal.show`. Run that command directly to see the last 20 entries.

`t3-bridge disable journal` removes the installed skill and stops new journal entries. Stop the service and run `t3-bridge uninstall` to remove bridge state and installed plugin contributions. Use `npm uninstall --global t3-bridge` to remove the command.

## Build a plugin

- [Write your first plugin](docs/write-a-plugin.md)
- [Manifest, activation and protocol reference](docs/reference.md)
- [Testing plugins](docs/testing.md)
