# T3 as a background service

When T3 runs as a background service (set up with `t3 service install` or `t3 up`), its agents are not started from your terminal. They get their `PATH` from two places:

- the `PATH` of the service itself;
- the `PATH` of your login shell, which T3 reads once, when the service starts, by running your login shell with `-ilc`. T3 uses the service's `SHELL`, or else your account's login shell, or else `/bin/bash` on Linux and `/bin/zsh` on macOS.

So agents find `t3-bridge` when its directory (`$HOME/.local/bin` with the [README](../README.md)'s commands) is on either `PATH` and the service started after the directory was added. Do the steps on this page in a terminal outside T3, not from a T3 chat: restarting the service stops every agent turn that is running, including the turn of an agent that runs the restart, so restart it when no chat is working.

## Check

Run the check line that `t3-bridge install` printed. To print it again, run `t3-bridge install` again; it changes nothing else. The line checks the `PATH` of the running service and whether your login shell, started with a clean environment, finds `t3-bridge`. When only your login shell finds it, the line compares the time the service started with the times `t3-bridge` and your login startup files (such as `~/.profile`, `~/.bashrc` and `~/.zprofile`) last changed. It prints one of these:

| The check prints | What it means and what to do |
| --- | --- |
| `found on the PATH of` the service | Agents find `t3-bridge`. Nothing to do. |
| `found through your login shell` | The service started after `t3-bridge` and your login startup files last changed, so its agents got the directory from your login shell. Nothing to do. |
| `restart needed` | Your login shell finds `t3-bridge`, but the service started before `t3-bridge` or a login startup file changed, so its agents may not have the directory. Restart the service; this is the usual answer after a first install. |
| `not on the PATH of` the service, `but your login shell finds it` | The check could not tell when the service started. Agents find `t3-bridge` if the service started after your login shell's `PATH` got the directory. If you are not sure, restart the service. |
| `not found on the PATH of` the service `or of your login shell` | Add the directory to your login startup file (step 2 of the [README](../README.md)) and restart the service. On Linux you can instead add it to the service's own `PATH` (below). |
| the service `is not running` (Linux) or `is not loaded` (macOS) | The service's `PATH` was not checked. If T3 runs as a background service, start it and run the check again: `systemctl --user start t3code.service` on Linux, `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.t3tools.t3code.service.plist` on macOS. If T3 does not run as a service, agents find `t3-bridge` when your login shell does. |

## Linux (systemd)

`t3 service install` writes the systemd user unit `t3code.service` in `~/.config/systemd/user`. The unit sets no `PATH`, so the service gets the `PATH` of the systemd user manager. To restart the service:

    systemctl --user restart t3code.service

### Put the directory on the service's PATH

A directory created after the service started reaches agents only after a restart of the service if your login shell's `PATH` already has it, and otherwise only after the drop-in below and a restart. Add the directory of the `t3-bridge` command (`$HOME/.local/bin` with the README's commands) to the service's `PATH` with a drop-in file, then reload systemd and restart the service. The commands start from the `PATH` of the running service (if it is stopped, they start it first; if it cannot start, they use the `PATH` set with `Environment=`, or else the `PATH` of the systemd user manager), keep all of its directories in their order, spaces included, and put `$HOME/.local/bin` first, once; running them again changes nothing. They write the new `PATH` to the environment file `t3-bridge-path.env` and add the drop-in `zzzz-t3-bridge-path.conf`, which loads that file with `EnvironmentFile=`; both are in `~/.config/systemd/user/t3code.service.d`. systemd applies environment files after all `Environment=` lines, in the order they are listed, and the drop-in's file name is chosen so that it is applied last, so this `PATH` wins over a `PATH` that the unit or any other drop-in sets with `Environment=` or `EnvironmentFile=`. The commands also remove `t3-bridge-path.conf`, a drop-in written by earlier versions of these commands. Run these commands in a terminal outside T3, not from a T3 chat:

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

Then run the check line again; it prints `t3-bridge: found on the PATH of t3code.service`. Chats started after the restart find `t3-bridge`.

## macOS (launchd)

`t3 service install` writes the launch agent `com.t3tools.t3code.service` to `~/Library/LaunchAgents/com.t3tools.t3code.service.plist` and loads it in your login session (`gui/<your user id>`). The `PATH` in the file's `EnvironmentVariables` is fixed when T3 writes the file: the directories of the `PATH` of the terminal that ran `t3 service install`, then the directory of T3 itself, `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `/bin`, `/usr/sbin` and `/sbin`. So a `flock` installed with Homebrew is found. T3 writes this file itself when it installs or updates the service, so do not edit it by hand: put the directory on your login shell's `PATH` instead.

1. Add the directory to the startup file of your login shell, as in step 2 of the [README](../README.md): `~/.zprofile` for zsh, the macOS default, or `~/.bash_profile` for Bash:

       echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zprofile

2. Restart the service in Terminal, outside T3, when no chat is working:

       t3 service restart

3. Run the check line again. It prints `found on the PATH of the T3 launch agent com.t3tools.t3code.service` if the directory was already on the `PATH` of the terminal that ran `t3 service install`, and otherwise `found through your login shell`. Both mean that new chats find `t3-bridge`.

These macOS steps follow the launch agent that T3 0.1.14 writes, as read from its macOS build; they have not been tried on a Mac.
