# t3-bridge

**Plugins for T3 Code: new skills, shell commands and event hooks for the agents in your T3 chats.**

Unofficial. Not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

t3-bridge installs a plugin's Agent Skills for the agents T3 Code runs, lets them call the plugin's commands as `t3-bridge call <name>`, and runs the plugin's hooks when T3 events happen.

## Plugins

| Plugin | What it does |
| --- | --- |
| **[mini-coding-team](examples/mini-coding-team)** | A team lead in every chat that runs a small coding team. |
| **[boat-vm](examples/boat-vm)** | Runs each delegated subagent on its own fresh Boat VM. |
| **[local-sandbox](examples/local-sandbox)** | Runs each delegated subagent in its own Docker container on your machine. |
| **[memroot](examples/memroot)** | Shared engineering memory in [memroot.dev](https://memroot.dev). |
| **[desktop-panels](examples/desktop-panels)** | A trial `Panels` window in the T3 Code desktop app, for Windows and macOS. |

To make your own plugin, see [Write your first plugin](docs/write-a-plugin.md).

## Requirements

**Operating system**

- Linux
- macOS
- Windows is not supported

**T3 Code**

- 0.1.14 or later

**Tools**

- Node.js 24 or later, with npm
- Git
- `curl`, which the install command uses
- `flock`
  - Linux: part of util-linux, which most distributions include
  - macOS: `brew install flock`

## Install

Run these two commands as the user that runs T3, without `sudo`:

    curl -fsSL https://raw.githubusercontent.com/acknap/t3-bridge/main/install.sh | sh
    t3-bridge enable <plugin>

For `<plugin>`, put the name of a plugin that ships with t3-bridge, from the table above, or the path of a plugin's folder.

If the second command says that `t3-bridge` is not found, run it by its full path instead: `~/.local/bin/t3-bridge enable <plugin>`.

The first command checks the requirements above and names what to install if one is missing. It downloads t3-bridge from GitHub, installs the `t3-bridge` command into `~/.local/bin`, and runs `t3-bridge setup`.

`setup` puts `~/.local/bin` on the `PATH` of T3's background service and asks to restart the service. Agents find `t3-bridge` only after that restart, and the restart stops every chat that is working. [T3 as a background service](docs/background-service.md#setup-does-this-for-you) has the details.

An agent in a T3 chat can run both commands for you; `setup` then does not restart the service, but prints the restart command.

The second command copies the plugin and its skills, and for some plugins adds a short block to the agents' instruction files, as [Use plugins](docs/usage.md#enable-list-and-disable) describes.

Then start a new chat and ask it to run `t3-bridge list`: it prints the enabled plugins.

## Update

Run the first command again:

    curl -fsSL https://raw.githubusercontent.com/acknap/t3-bridge/main/install.sh | sh

It installs the latest t3-bridge over the old one. Enabled plugins keep working: each runs from its copy in `~/.t3-bridge/plugins`, which the update leaves as it is.

To move a built-in plugin to the version that came with the update, disable it and enable it again. The service's `PATH` already has `~/.local/bin`, so `setup` changes nothing there and does not ask to restart.

## Uninstall

    t3-bridge uninstall
    npm uninstall --global --prefix ~/.local t3-bridge

`uninstall` disables every plugin, which removes what `enable` added, and removes the bridge's own state; plugin data and logs in `~/.t3-bridge` are kept. To take `~/.local/bin` off the service's `PATH` again, see [T3 as a background service](docs/background-service.md#undo-setup).

## Documentation

- [Use plugins](docs/usage.md): enable by name or path, list and disable plugins, T3 events with `auth` and `serve`, and what `setup`, `install` and `uninstall` change.
- [T3 as a background service](docs/background-service.md): how agents of the service get their `PATH`, what `setup` changes, the check line's answers, and the same steps by hand for Linux (systemd) and macOS (launchd).
- [Install from a clone](docs/install-from-source.md): build and install t3-bridge yourself from a Git clone.
- [Write your first plugin](docs/write-a-plugin.md), the [plugin manifest and protocol](docs/reference.md), and [testing a plugin](docs/testing.md).

## License

t3-bridge is released under the MIT License: see [LICENSE](LICENSE).
