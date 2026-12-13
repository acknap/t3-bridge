# Use plugins

## Enable, list and disable

Enable a plugin that ships with t3-bridge by its name, and any other plugin by its folder:

    t3-bridge enable <plugin>
    t3-bridge plugin check ./greeter
    t3-bridge enable ./greeter
    t3-bridge list
    t3-bridge disable greeter

`enable` copies the plugin into `$T3_BRIDGE_HOME/plugins` (by default `~/.t3-bridge/plugins`) and runs it from there, so the folder it came from can move or go away, and an update of t3-bridge leaves the copy as it is. It copies the plugin's skills into the agents' skill folders and, for a plugin enabled as `always`, adds a marked block to the agents' instruction files. These are the folders and files that [config/targets.default.json](../config/targets.default.json) lists. `enable` creates a listed file and its folders if they do not exist, and writes a conditional entry only when its agent's folder or file is there. `disable` removes all of it again, including the copy, the instruction files and folders that `enable` created, and the block from files that existed; it keeps files you edited since.

`t3-bridge enable <argument>` reads its argument in this order. First, an existing path: a folder of that name in the current folder wins over a built-in plugin of the same name. Next, the name of a built-in plugin. Last, the id of a disabled plugin: `enable` copies that plugin again from the source it was last enabled from, the built-in plugin or a folder.

Plugins enabled by path before t3-bridge copied plugins keep running from the folder they were enabled from, also after an update; `list` shows that folder. Keep it until you disable them.

Plugins apply across all projects. A plugin's README says whether it needs more than `enable`: some plugins need nothing more, others need a command-line tool or an account set up first, as their README describes, and a plugin with T3 event hooks needs T3 events, below.

## T3 events: auth and serve

Plugins with T3 hooks, such as the `run.finished` hook of a [new plugin's scaffold](write-a-plugin.md), need the bridge to read T3 events. Authorize once, then keep `serve` running:

    t3-bridge auth --t3-url http://127.0.0.1:3773
    t3-bridge serve --t3-url http://127.0.0.1:3773

Approve read-only access in the browser when `auth` prints its link. On T3 0.1.14, that credential expires after 30 days and cannot be refreshed. Run `t3-bridge auth` again to renew access. Use your T3 server's address, then keep `serve` running and start a turn in T3. When the turn settles, the bridge runs the `run.finished` hooks of the enabled plugins.

~~~mermaid
flowchart LR
  T3[T3 Code] -->|Outside MCP events| Bridge[t3-bridge]
  Bridge -->|JSON on stdin and stdout| Plugins[Plugin commands and hooks]
  Bridge -->|Installs skills| Agents[Agents]
  Agents -->|Calls plugin commands| Bridge
  Bridge -->|Starts threads via the T3 CLI| T3
~~~

## Setup, install and uninstall

`setup`, which `install.sh` runs, creates bridge state under `~/.t3-bridge`, then puts the folder of the `t3-bridge` command on the `PATH` of T3's background service and offers to restart it: see [T3 as a background service](background-service.md#setup-does-this-for-you). `install` only creates the bridge state. When it runs as the installed `t3-bridge` command, `install` also prints a line that checks whether agents of the service find `t3-bridge`: that is when it was started by a path whose file name is `t3-bridge`, whether that command was found on `PATH` or run by its path, or, when it was started another way, when a `t3-bridge` in an absolute folder of `PATH` leads to the same file as the script that runs. Otherwise it says that the `t3-bridge` command is not on `PATH` and prints no check line. With no enabled plugins, neither adds skills or instructions. Stop `serve` before `t3-bridge uninstall` to disable all plugins and remove bridge-managed state, plugin copies and activations. Plugin data, logs and other user files in the bridge home are kept.
