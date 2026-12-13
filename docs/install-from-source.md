# Install from a clone

The [README](../README.md)'s `install.sh` is the usual way to install t3-bridge. To build it yourself, for example to try a change, install it from a Git clone instead. The [requirements](../README.md#requirements) are the same.

**1. Build and install the command:**

    git clone https://github.com/acknap/t3-bridge.git ~/t3-bridge
    cd ~/t3-bridge
    npm ci --include=dev
    npm pack
    npm install --global --prefix "$HOME/.local" ./t3-bridge-0.1.0.tgz

`enable` copies each plugin into `~/.t3-bridge/plugins`, so the clone can move or go away after you enable a plugin from it. Plugins enabled by earlier versions of t3-bridge, which ran each plugin from the folder it was enabled from, still run from that folder: keep it until you disable them.

**2. Put `~/.local/bin` on the `PATH` of your login shell**, once, so that the shells you open find `t3-bridge`:

    echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.profile

Use `~/.zprofile` instead of `~/.profile` with zsh, the macOS default. Bash reads only the first of `~/.bash_profile`, `~/.bash_login` and `~/.profile` that exists, so use that file. On Debian and Ubuntu, the stock `~/.profile` already adds `~/.local/bin` when that folder exists, so this line is not needed there. The line takes effect in shells started after it; until then, run the command as `~/.local/bin/t3-bridge`.

**3. Set up the bridge and the T3 service:**

    ~/.local/bin/t3-bridge setup

It does what `install.sh` does after installing: see [the README](../README.md#install). `t3-bridge install` sets up only the bridge's folder, as before `setup` existed, and prints the check line of [T3 as a background service](background-service.md#check) instead of changing the service.

**4. Enable a plugin**, by its name if it ships with t3-bridge, or by its folder:

    ~/.local/bin/t3-bridge plugin check ./examples/<plugin>
    ~/.local/bin/t3-bridge enable ./examples/<plugin>

To update, pull the clone and repeat step 1.

## Install another branch, tag or commit

`install.sh` installs the branch `main` by default. To install another branch, a tag or a commit, set `T3_BRIDGE_REF` for the `sh` that runs the script:

    curl -fsSL https://raw.githubusercontent.com/acknap/t3-bridge/main/install.sh | T3_BRIDGE_REF=<branch-tag-or-commit> sh

The variable must be set on `sh`, not on `curl`, because the script reads it. For a commit, give its full SHA.
