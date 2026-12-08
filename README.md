# t3-bridge

Extend T3 Code with plugins that add Agent Skills, shell commands and reactive hooks. The included [journal plugin](examples/journal) records recent T3 turns and lets an agent summarize them on request. The [mini-coding-team plugin](examples/mini-coding-team) gives every new chat a lead that runs a small coding team of native T3 subagents.

Unofficial. Not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

**Requirements** — Linux with Node.js 24+, npm and the util-linux `flock` command. The T3 integration uses T3 Code 0.1.13 or later and its `t3` CLI.

Build and install the package from this GitHub repository:

    git clone https://github.com/pogorelov17/t3-bridge.git ~/t3-bridge
    cd ~/t3-bridge
    npm ci --include=dev
    npm pack
    npm install --global --prefix "$HOME/.local" ./t3-bridge-0.1.0.tgz
    export PATH="$HOME/.local/bin:$PATH"
    t3-bridge install

**Keep the clone where it is.** A plugin is enabled by its path inside this clone, so do not delete or move the clone while a plugin from it is enabled. The recommended place is `~/t3-bridge`, as above.

`t3-bridge install` ends by printing where the `t3-bridge` command is installed and a line that checks whether a T3 background service finds it.

Add the same PATH export to the login startup file for the account running T3 if its agents use login shells. For Bash, use `~/.profile` unless `~/.bash_profile` or `~/.bash_login` takes precedence. Check with `bash -lc 'command -v t3-bridge'`. If T3 runs as a background service, see the next section.

## If T3 runs as a background service

Agents started by a T3 background service (for example one set up with `t3 service install` or `t3 up`) get the service's `PATH` plus the `PATH` of your login shell as it was when the service started. A directory created after the service started reaches agents only after a restart of the service if your login shell's `PATH` already has it, and otherwise only after the drop-in below and a restart. If the check line that `t3-bridge install` printed says `not found`, add the drop-in. On Linux the service is the systemd user unit `t3code.service`. Add the directory of the `t3-bridge` command (`$HOME/.local/bin` with the commands above) to the service's `PATH` with a drop-in file, then reload systemd and restart the service. The commands start from the `PATH` of the running service (if it is stopped, they start it first; if it cannot start, they use the `PATH` set with `Environment=`, or else the `PATH` of the systemd user manager), keep all of its directories in their order, spaces included, and put `$HOME/.local/bin` first, once; running them again changes nothing. They write the new `PATH` to the environment file `t3-bridge-path.env` and add the drop-in `zzzz-t3-bridge-path.conf`, which loads that file with `EnvironmentFile=`; both are in `~/.config/systemd/user/t3code.service.d`. systemd applies environment files after all `Environment=` lines, in the order they are listed, and the drop-in's file name is chosen so that it is applied last, so this `PATH` wins over a `PATH` that the unit or any other drop-in sets with `Environment=` or `EnvironmentFile=`. The commands also remove `t3-bridge-path.conf`, a drop-in written by earlier versions of these commands. Run these commands in a terminal outside T3, not from a T3 chat:

    dropin_dir="$HOME/.config/systemd/user/t3code.service.d"
    mkdir -p "$dropin_dir"
    pid="$(systemctl --user show --property MainPID --value t3code.service)"
    if [ "${pid:-0}" = 0 ]; then
      systemctl --user start t3code.service
      pid="$(systemctl --user show --property MainPID --value t3code.service)"
    fi
    if [ "${pid:-0}" != 0 ]; then
      service_path="$(tr '\0' '\n' < "/proc/$pid/environ" | sed -n 's/^PATH=//p')"
    else
      service_path="$(p=; eval "set -- $(systemctl --user show --property Environment --value t3code.service)"; for a in "$@"; do case "$a" in PATH=*) p="${a#PATH=}" ;; esac; done; printf '%s' "$p")"
      [ -n "$service_path" ] || service_path="$(systemctl --user show-environment | sed -n 's/^PATH=//p')"
    fi
    new_path="$HOME/.local/bin"
    if [ -n "$service_path" ]; then
      rest="$service_path:"
      while [ -n "$rest" ]; do
        entry="${rest%%:*}"
        rest="${rest#*:}"
        if [ "$entry" != "$HOME/.local/bin" ]; then new_path="$new_path:$entry"; fi
      done
    fi
    printf 'PATH="%s"\n' "$(printf '%s' "$new_path" | sed 's/[\\"$`]/\\&/g')" > "$dropin_dir/t3-bridge-path.env"
    printf '[Service]\nEnvironmentFile=%s\n' "$(printf '%s' "$dropin_dir/t3-bridge-path.env" | sed 's/%/%%/g')" > "$dropin_dir/zzzz-t3-bridge-path.conf"
    if [ -e "$dropin_dir/t3-bridge-path.conf" ]; then rm -- "$dropin_dir/t3-bridge-path.conf"; fi
    systemctl --user daemon-reload
    systemctl --user restart t3code.service

Restarting the service stops every agent turn that is running, including the turn of an agent that runs the restart, so restart it when no chat is working. Then run the check line that `t3-bridge install` printed; it prints `t3-bridge: found on the PATH of t3code.service`. Chats started after the restart find `t3-bridge`.

## Enable a plugin

From the same clone, enable the journal example:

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
