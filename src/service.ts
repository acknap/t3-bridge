/**
 * The check that `t3-bridge install` prints for a T3 background service.
 *
 * Agents of the service get two PATHs merged: the PATH of the service itself, and the PATH of the
 * account's login shell, which T3 reads with `$SHELL -ilc` when the service starts. The check
 * looks at both and says which one it found the command on, and what to do when neither has it.
 */

interface ServiceKind {
  /** How messages name the service. */
  name: string;
  /** "running" or "loaded". */
  state: string;
  /** Shell statements that succeed when the service is running; they may set variables for `path`. */
  running: string;
  /** A shell pipeline that prints the PATH of the running service. */
  path: string;
  /** The command that restarts the service. */
  restart: string;
}

const kinds: Partial<Record<NodeJS.Platform, ServiceKind>> = {
  // `t3 service install` writes the systemd user unit t3code.service; /proc shows its main process's environment.
  linux: {
    name: "t3code.service",
    state: "running",
    running: 'pid=$(systemctl --user show --property MainPID --value t3code.service 2>/dev/null); [ "${pid:-0}" != 0 ]',
    path: 'tr "\\0" "\\n" < "/proc/$pid/environ" | sed -n "s/^PATH=//p"',
    restart: "systemctl --user restart t3code.service",
  },
  // `t3 service install` writes the launch agent ~/Library/LaunchAgents/com.t3tools.t3code.service.plist,
  // whose EnvironmentVariables set the service's PATH.
  darwin: {
    name: "the T3 launch agent com.t3tools.t3code.service",
    state: "loaded",
    running: 'launchctl print "gui/$(id -u)/com.t3tools.t3code.service" >/dev/null 2>&1',
    path: 'PlistBuddy -c "Print :EnvironmentVariables:PATH" "$HOME/Library/LaunchAgents/com.t3tools.t3code.service.plist" 2>/dev/null',
    restart: "t3 service restart",
  },
};

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** A shell line that reports whether agents of a T3 background service on `platform` find the command in `directory`. */
export function serviceCheck(directory: string, platform: NodeJS.Platform): string | undefined {
  const kind = kinds[platform];
  if (!kind) return undefined;
  const say = (message: string) => 'printf "%s\\n" "t3-bridge: ' + message + '"';
  const loginPath = "T3 adds the PATH of your login shell for its agents when the service starts";
  const add = 'Add $d to the PATH in your login startup file';
  const docs = "see docs/background-service.md";
  const script = [
    'd="$1"',
    "PATH=\"$PATH:/usr/libexec\"",
    // Like T3, run the login shell with -ilc; a clean environment keeps this terminal's PATH out of the answer.
    'if env -i HOME="$HOME" USER="$USER" LOGNAME="$LOGNAME" "${SHELL:-/bin/sh}" -ilc "command -v t3-bridge" </dev/null >/dev/null 2>&1; then l=1; else l=; fi',
    "if " + kind.running + "; then r=1; else r=; fi",
    'if [ -n "$r" ] && ' + kind.path + ' | tr ":" "\\n" | grep -qxF -- "$d"; then ' + say("found on the PATH of " + kind.name),
    'elif [ -n "$r" ] && [ -n "$l" ]; then ' + say("not on the PATH of " + kind.name + ", but your login shell finds it. " + loginPath +
      ", so they find t3-bridge if the service started after that PATH change. If unsure, restart the service from a terminal outside T3 when no chat is working: " + kind.restart),
    'elif [ -n "$r" ]; then ' + say("not found on the PATH of " + kind.name + " or of your login shell. " + add + ", then restart the service: " + docs),
    'elif [ -n "$l" ]; then ' + say(kind.name + " is not " + kind.state + ", so its PATH was not checked. Your login shell finds t3-bridge, and " + loginPath + "."),
    "else " + say(kind.name + " is not " + kind.state + ", and your login shell does not find t3-bridge. " + add + " before the service starts: " + docs),
    "fi",
  ].join("; ");
  if (script.includes("'")) throw new Error("The service check must not contain single quotes");
  return "sh -c '" + script + "' t3-bridge-check " + shellQuote(directory);
}
