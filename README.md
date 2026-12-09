# t3-bridge

**Plugins for T3 Code: new skills, shell commands and event hooks for the agents in your T3 chats.**

Unofficial. Not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

t3-bridge installs a plugin's Agent Skills for the agents T3 Code runs, lets them call the plugin's commands as `t3-bridge call <name>`, and runs the plugin's hooks when T3 events happen. Three plugins come with it, and [Write your first plugin](docs/write-a-plugin.md) shows how to make your own:

- [mini-coding-team](examples/mini-coding-team): every new chat gets a team lead that runs a small coding team of native T3 subagents.
- [boat-vm](examples/boat-vm): each subagent the lead delegates runs its provider process on its own fresh Boat VM, which is deleted after the result; works with mini-coding-team. Linux and T3 0.1.14.
- [memroot](examples/memroot): agents search and save engineering memories in [memroot.dev](https://memroot.dev), a hosted memory service; saved memories leave the machine. Also an example of a plugin that logs in to an external service with OAuth.

## Requirements

- Linux or macOS. Windows is not supported.
- Node.js 24 or later with npm, and Git.
- The `flock` command: part of util-linux on Linux (most distributions include it); on macOS, `brew install flock`.
- T3 Code 0.1.13 or later.

## Install

Run these two commands as the user that runs T3, without `sudo`:

    curl -fsSL https://raw.githubusercontent.com/acknap/t3-bridge/main/install.sh | sh
    t3-bridge enable mini-coding-team

If the second command says that `t3-bridge` is not found, run it by its full path instead: `~/.local/bin/t3-bridge enable mini-coding-team`.

The first command checks the requirements above and names what to install if one is missing. It downloads t3-bridge from GitHub, installs the `t3-bridge` command into `~/.local/bin`, and runs `t3-bridge setup`, which:

- creates the bridge's folder `~/.t3-bridge`;
- finds T3's background service, if T3 runs as one (set up with `t3 service install` or `t3 up`), says what it will change, and puts `~/.local/bin` on the `PATH` that agents of the service get. On Linux it adds a drop-in to the systemd user unit `t3code.service`; on macOS it adds a line to your login shell's startup file, such as `~/.zprofile`, because T3 reads that `PATH` when its launch agent starts. If it finds no service, it says so and changes nothing;
- asks `Restart t3code.service now? This interrupts running chats.` Agents find `t3-bridge` only after the service restarts, and the restart stops every chat that is working. Answer `y` when no chat is working. If you answer no, or the command runs without a terminal, it prints the restart command for later;
- ends with whether agents of the service find `t3-bridge`.

An agent in a T3 chat can run both commands for you. `setup` then sees that it runs inside T3 and does not restart the service, because the restart would stop that chat too: it prints the restart command, and you run it in a terminal outside T3 when no chat is working (`systemctl --user restart t3code.service` on Linux).

The second command enables the [mini-coding-team](examples/mini-coding-team) plugin, which ships with t3-bridge. `enable` copies the plugin into `~/.t3-bridge/plugins`, copies its skills into the agents' skill folders and adds a short block to the agents' instruction files, the folders and files that [config/targets.default.json](config/targets.default.json) lists; it creates a listed file if it does not exist, and writes a conditional entry only when its agent's folder or file is there. The plugin's [README](examples/mini-coding-team/README.md#before-the-first-chat) lists what the machine and each project need before the first chat.

Then start a new chat and ask it to run `t3-bridge list`: it prints the enabled plugins.

To answer the restart question without a terminal, pass `--yes` (restart) or `--no-restart` (never restart) to `setup`: `curl -fsSL https://raw.githubusercontent.com/acknap/t3-bridge/main/install.sh | sh -s -- --yes`.

## Update

Run the first command again:

    curl -fsSL https://raw.githubusercontent.com/acknap/t3-bridge/main/install.sh | sh

It installs the latest t3-bridge over the old one. Enabled plugins keep working: each runs from its copy in `~/.t3-bridge/plugins`, which the update leaves as it is. To move a built-in plugin to the version that came with the update, disable it and enable it again. The service's `PATH` already has `~/.local/bin`, so `setup` changes nothing there and does not ask to restart.

## Uninstall

    t3-bridge uninstall
    npm uninstall --global --prefix ~/.local t3-bridge

`uninstall` disables every plugin, which removes what `enable` added, and removes the bridge's own state; plugin data and logs in `~/.t3-bridge` are kept. To take `~/.local/bin` off the service's `PATH` again, see [T3 as a background service](docs/background-service.md#undo-setup).

## Learn more

- [Use plugins](docs/usage.md): enable by name or path, list and disable plugins, T3 events with `auth` and `serve`, and what `setup`, `install` and `uninstall` change.
- [T3 as a background service](docs/background-service.md): how agents of the service get their `PATH`, what `setup` changes, the check line's answers, and the same steps by hand for Linux (systemd) and macOS (launchd).
- [Install from a clone](docs/install-from-source.md): build and install t3-bridge yourself from a Git clone.
- [Write your first plugin](docs/write-a-plugin.md), the [plugin manifest and protocol](docs/reference.md), and [testing a plugin](docs/testing.md).
