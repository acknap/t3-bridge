# t3-bridge

Extend T3 Code with plugins that add Agent Skills, shell commands and reactive hooks. The included [journal plugin](examples/journal) records recent T3 turns and lets an agent summarize them on request.

Unofficial. Not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

**Requirements** — Linux with Node.js 24+, npm and the util-linux `flock` command. The T3 integration uses T3 Code 0.1.13 or later and its `t3` CLI.

Build and install the package from this GitHub repository:

    git clone https://github.com/pogorelov17/t3-bridge.git
    cd t3-bridge
    npm ci --include=dev
    npm pack
    npm install --global --prefix "$HOME/.local" ./t3-bridge-0.1.0.tgz
    export PATH="$HOME/.local/bin:$PATH"
    t3-bridge install

Add the same PATH export to the login startup file for the account running T3 if its agents use login shells. For Bash, use `~/.profile` unless `~/.bash_profile` or `~/.bash_login` takes precedence. Check with `bash -lc 'command -v t3-bridge'`.

From the same checkout, enable the journal example:

    t3-bridge plugin check ./examples/journal
    t3-bridge enable ./examples/journal
    t3-bridge auth --t3-url http://127.0.0.1:3773
    t3-bridge serve --t3-url http://127.0.0.1:3773

Approve read-only access in the browser when `auth` prints its link. On T3 0.1.13, that credential expires after 30 days and cannot be refreshed. Run `t3-bridge auth` again to renew access. Use your T3 server's address, then keep `serve` running and start a turn in T3. Ask the agent “What happened in recent runs?” or run `t3-bridge call journal.show` from your shell.

~~~mermaid
flowchart LR
  T3[T3 Code] -->|Outside MCP events| Bridge[t3-bridge]
  Bridge -->|JSON on stdin and stdout| Plugins[Plugin commands and hooks]
  Bridge -->|Installs skills| Agents[Agents]
  Agents -->|Calls plugin commands| Bridge
  Bridge -->|Starts threads via the T3 CLI| T3
~~~

`install` creates bridge state under `~/.t3-bridge`. With no enabled plugins, it adds no skills or instructions. Plugins apply across all projects. Stop `serve` before `t3-bridge uninstall` to disable all plugins and remove bridge-managed state and activations. Plugin data, logs and other user files in the bridge home are kept.

- [Write your first plugin](docs/write-a-plugin.md)
- [Plugin manifest and protocol](docs/reference.md)
- [Test a plugin](docs/testing.md)

[Mini Coding Team](examples/mini-coding-team) shows how a skill can coordinate implementation and independent review through T3 delegation.
