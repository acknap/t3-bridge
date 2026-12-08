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
- T3 Code 0.1.13 or later.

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

Use `~/.zprofile` instead of `~/.profile` with zsh, the macOS default. Bash reads only the first of `~/.bash_profile`, `~/.bash_login` and `~/.profile` that exists, so use that file. On Debian and Ubuntu, the stock `~/.profile` already adds `~/.local/bin` when that folder exists, so the `echo` line is not needed there.

**3. Set up the bridge:**

    t3-bridge install

It prints where the `t3-bridge` command is and a check line for step 5.

**4. Enable a plugin**, for example the mini-coding-team:

    t3-bridge plugin check ./examples/mini-coding-team
    t3-bridge enable ./examples/mini-coding-team

If T3 runs as a background service, chats can use the plugin only after step 5 is done: enabling reaches every chat at once, but its agents find `t3-bridge` only after that step.

Each plugin's README says what else it needs: the [mini-coding-team](examples/mini-coding-team/README.md#before-the-first-chat) needs no `auth` or `serve`, but has its own list of what the machine and the project need; the journal needs [`auth` and `serve`](docs/usage.md#t3-events-auth-and-serve).

**5. If T3 runs as a background service** (`t3 service install` or `t3 up`), do this step yourself in a terminal outside T3, not from a T3 chat; an agent that installs t3-bridge from a chat hands this step to you. Run the check line that step 3 printed. It says whether agents of the service find `t3-bridge` and, if not, what to do. After a first install it usually says `restart may be needed`: T3 reads your login shell's `PATH` only when the service starts, and `~/.local/bin` is new. A new chat that runs `command -v t3-bridge` decides it: if that prints nothing, restart the service. Restarting stops running chats, so do it when no chat is working. [T3 as a background service](docs/background-service.md) has the details for Linux (systemd) and macOS (launchd).

Then start a new chat and ask it to run `t3-bridge list`: it prints the enabled plugins.

## Learn more

- [T3 as a background service](docs/background-service.md): how agents of the service get their PATH, the check line's answers, and the Linux and macOS steps.
- [Use plugins](docs/usage.md): enable, list and disable plugins, T3 events with `auth` and `serve`, and what `install` and `uninstall` change.
- [Write your first plugin](docs/write-a-plugin.md), the [plugin manifest and protocol](docs/reference.md), and [testing a plugin](docs/testing.md).
