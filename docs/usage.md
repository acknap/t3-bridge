# Use plugins

## Enable, list and disable

Run these from the t3-bridge clone. A plugin is enabled by its path, so keep the clone where it is while a plugin from it is enabled.

    t3-bridge plugin check ./examples/mini-coding-team
    t3-bridge enable ./examples/mini-coding-team
    t3-bridge list
    t3-bridge disable mini-coding-team

Plugins apply across all projects. A plugin's README says whether it needs more than `enable`: the [mini-coding-team](../examples/mini-coding-team) plugin needs nothing more, and a plugin with T3 event hooks needs T3 events, below.

## T3 events: auth and serve

Plugins with T3 hooks, such as the `run.finished` hook of a [new plugin's scaffold](write-a-plugin.md), need the bridge to read T3 events. Authorize once, then keep `serve` running:

    t3-bridge auth --t3-url http://127.0.0.1:3773
    t3-bridge serve --t3-url http://127.0.0.1:3773

Approve read-only access in the browser when `auth` prints its link. On T3 0.1.13, that credential expires after 30 days and cannot be refreshed. Run `t3-bridge auth` again to renew access. Use your T3 server's address, then keep `serve` running and start a turn in T3. When the turn settles, the bridge runs the `run.finished` hooks of the enabled plugins.

~~~mermaid
flowchart LR
  T3[T3 Code] -->|Outside MCP events| Bridge[t3-bridge]
  Bridge -->|JSON on stdin and stdout| Plugins[Plugin commands and hooks]
  Bridge -->|Installs skills| Agents[Agents]
  Agents -->|Calls plugin commands| Bridge
  Bridge -->|Starts threads via the T3 CLI| T3
~~~

## Install and uninstall

`install` creates bridge state under `~/.t3-bridge`. With no enabled plugins, it adds no skills or instructions. Stop `serve` before `t3-bridge uninstall` to disable all plugins and remove bridge-managed state and activations. Plugin data, logs and other user files in the bridge home are kept.
