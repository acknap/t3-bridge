# t3-bridge

Extend T3 Code with plugins that add Agent Skills, shell commands and reactive hooks. The included [journal plugin](examples/journal) records recent T3 turns and lets an agent summarize them on request.

Unofficial. Not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

**Requirements** — Linux with Node.js 24+, npm and the util-linux `flock` command. The T3 integration uses T3 Code 0.1.13 or later and its `t3` CLI.

From a checkout of this repository:

    npm ci
    npm pack
    npm install -g ./t3-bridge-0.1.0.tgz
    t3-bridge install

Save the checkout if you want to enable its example directly:

    t3-bridge plugin check ./examples/journal
    t3-bridge enable ./examples/journal
    t3-bridge auth --t3-url http://127.0.0.1:3773
    t3-bridge serve --t3-url http://127.0.0.1:3773

Approve read-only access in the browser when `auth` prints its link. Use your T3 server's address, then keep `serve` running and start a turn in T3. Ask the agent “What happened in recent runs?” or run `t3-bridge call journal.show` from your shell.

~~~mermaid
flowchart LR
  T3[T3 Code] -->|Outside MCP events| Bridge[t3-bridge]
  Bridge -->|JSON on stdin and stdout| Plugins[Plugin commands and hooks]
  Bridge -->|Installs skills| Agents[Agents]
  Agents -->|Calls plugin commands| Bridge
  Bridge -->|Starts threads via the T3 CLI| T3
~~~

`install` creates bridge state under `~/.t3-bridge`. With no enabled plugins, it adds no skills or instructions. Plugins apply across all projects. Stop `serve` before `t3-bridge uninstall` to remove bridge-managed state and activations.

- [Write your first plugin](docs/write-a-plugin.md)
- [Plugin manifest and protocol](docs/reference.md)
- [Test a plugin](docs/testing.md)
