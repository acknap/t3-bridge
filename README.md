# t3-bridge

**Plugins for T3 Code: new skills, shell commands and event hooks for the agents in your T3 chats.**

Unofficial. Not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

t3-bridge installs a plugin's Agent Skills for the agents T3 Code runs, lets them call the plugin's commands as `t3-bridge call <name>`, and runs the plugin's hooks when T3 events happen. Two plugins come with it:

- [mini-coding-team](examples/mini-coding-team): every new chat gets a team lead that runs a small coding team of native T3 subagents.
- [journal](examples/journal): records recent T3 turns and lets an agent summarize them on request.

## Requirements

- Linux or macOS. Windows is not supported.
- Node.js 24 or later with npm, and Git.
- The `flock` command: part of util-linux on Linux (most distributions include it); on macOS, `brew install flock`.
- T3 Code 0.1.13 or later, with its `t3` command.

## Install

**1. Build and install the command** from a clone that stays where it is: plugins are enabled by their path inside it, so do not move or delete it while a plugin from it is enabled.

    git clone https://github.com/acknap/t3-bridge.git ~/t3-bridge
    cd ~/t3-bridge
    npm ci --include=dev
    npm pack
    npm install --global --prefix "$HOME/.local" ./t3-bridge-0.1.0.tgz

**2. Put `~/.local/bin` on your PATH**, in this shell and, once, in the login startup file of the account that runs T3, so that its agents find `t3-bridge`:

    export PATH="$HOME/.local/bin:$PATH"
    echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.profile

Use `~/.zprofile` instead of `~/.profile` with zsh, the macOS default, and `~/.bash_profile` with Bash if that file exists.

**3. Set up the bridge:**

    t3-bridge install

It prints where the `t3-bridge` command is and a check line for step 5.

**4. Enable a plugin**, for example the mini-coding-team:

    t3-bridge plugin check ./examples/mini-coding-team
    t3-bridge enable ./examples/mini-coding-team

Each plugin's README says what else it needs. The mini-coding-team needs nothing more; the journal also needs [`auth` and `serve`](docs/usage.md#t3-events-auth-and-serve).

**5. If T3 runs as a background service** (`t3 service install` or `t3 up`), do this step yourself in a terminal outside T3, not from a T3 chat. Run the check line that step 3 printed. It says whether agents of the service find `t3-bridge` and, if they may not, what to do; [T3 as a background service](docs/background-service.md) has the steps for Linux (systemd) and macOS (launchd). Restarting the service stops running chats, so do it when no chat is working.

New chats can now use the plugin.

## Learn more

- [T3 as a background service](docs/background-service.md): how agents of the service get their PATH, the check line's answers, and the Linux and macOS steps.
- [Use plugins](docs/usage.md): enable, list and disable plugins, T3 events with `auth` and `serve`, and what `install` and `uninstall` change.
- [Write your first plugin](docs/write-a-plugin.md), the [plugin manifest and protocol](docs/reference.md), and [testing a plugin](docs/testing.md).
