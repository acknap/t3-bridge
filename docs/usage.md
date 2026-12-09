# Use plugins

## Enable, list and disable

Enable a plugin that ships with t3-bridge by its name, and any other plugin by its folder:

    t3-bridge enable mini-coding-team
    t3-bridge plugin check ./greeter
    t3-bridge enable ./greeter
    t3-bridge list
    t3-bridge disable greeter

`enable` copies the plugin into `$T3_BRIDGE_HOME/plugins` (by default `~/.t3-bridge/plugins`) and runs it from there, so the folder it came from can move or go away, and an update of t3-bridge leaves the copy as it is. It copies the plugin's skills into the agents' skill folders and, for a plugin enabled as `always`, adds a marked block to the agents' instruction files; it creates those files and their folders if they do not exist. `disable` removes all of it again, including the copy, the instruction files and folders that `enable` created, and the block from files that existed; it keeps files you edited since. `t3-bridge enable <id>` enables a disabled plugin again, copied again from the built-in plugin or the folder it was first enabled from.

Plugins enabled by path before t3-bridge copied plugins keep running from the folder they were enabled from, also after an update; `list` shows that folder. Keep it until you disable them.

Plugins apply across all projects. A plugin's README says whether it needs more than `enable`: the [mini-coding-team](../examples/mini-coding-team) plugin needs nothing more, the [boat-vm](../examples/boat-vm) plugin needs the `boat` CLI, a Boat environment and a `providers.json` its README describes ([a ready example](boat-vm-providers.md)), and a plugin with T3 event hooks needs T3 events, below.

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

## Setup, install and uninstall

`setup`, which `install.sh` runs, creates bridge state under `~/.t3-bridge`, then puts the folder of the `t3-bridge` command on the `PATH` of T3's background service and offers to restart it: see [T3 as a background service](background-service.md#setup-does-this-for-you). `install` only creates the bridge state and prints a line that checks whether agents of the service find `t3-bridge`. With no enabled plugins, neither adds skills or instructions. Stop `serve` before `t3-bridge uninstall` to disable all plugins and remove bridge-managed state, plugin copies and activations. Plugin data, logs and other user files in the bridge home are kept.
