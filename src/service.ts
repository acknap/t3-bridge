/**
 * The check that `t3-bridge install` prints for a T3 background service.
 *
 * Agents of the service get two PATHs merged: the PATH of the service itself, and the PATH of the
 * account's login shell, which T3 reads with `$SHELL -ilc` when the service starts. The check
 * looks at both and says which one it found the command on, and what to do when neither has it.
 * When only the login shell finds it, the check cannot see the PATH that the login shell had when
 * the service started. It says whether the command existed before the service started, which it
 * can tell, and names the test that decides (a new chat running `command -v t3-bridge`) and the fix
 * (a restart). Login startup files are not compared: they change for many reasons, a comment
 * included, that do not change the PATH.
 */

interface ServiceKind {
  /** How messages name the service. */
  name: string;
  /** "running" or "loaded". */
  state: string;
  /** Shell statements that succeed when the service is running; they may set variables for `path` and `pid`. */
  running: string;
  /** Shell statements that set `pid` to the service's main process, when it is known. */
  pid: string;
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
    pid: ":",
    path: 'tr "\\0" "\\n" < "/proc/$pid/environ" | sed -n "s/^PATH=//p"',
    restart: "systemctl --user restart t3code.service",
  },
  // `t3 service install` writes the launch agent ~/Library/LaunchAgents/com.t3tools.t3code.service.plist,
  // whose EnvironmentVariables set the service's PATH.
  darwin: {
    name: "the T3 launch agent com.t3tools.t3code.service",
    state: "loaded",
    running: 'job=$(launchctl print "gui/$(id -u)/com.t3tools.t3code.service" 2>/dev/null)',
    pid: 'pid=$(printf "%s\\n" "$job" | sed -n "s/^[[:space:]]*pid = \\([0-9][0-9]*\\)$/\\1/p")',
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
  const toBeSure = "To be sure, ask a new chat to run command -v t3-bridge; if it prints nothing, restart the service from a terminal outside T3" +
    " when no chat is working: " + kind.restart;
  const script = [
    'd="$1"',
    "PATH=\"$PATH:/usr/libexec\"",
    // Like T3, run the login shell with -ilc; a clean environment keeps this terminal's PATH out of the answer.
    'if env -i HOME="$HOME" USER="$USER" LOGNAME="$LOGNAME" "${SHELL:-/bin/sh}" -ilc "command -v t3-bridge" </dev/null >/dev/null 2>&1; then l=1; else l=; fi',
    "if " + kind.running + "; then r=1; " + kind.pid + "; else r=; pid=; fi",
    // When the service started (s), from the elapsed time of its main process ([[dd-]hh:]mm:ss on Linux and macOS).
    's=; if [ "${pid:-0}" != 0 ] && e=$(ps -o etime= -p "$pid" 2>/dev/null | awk "{ n = split(\\$1, a, /[-:]/); m[0] = 1; m[1] = 60; m[2] = 3600; m[3] = 86400;' +
      ' for (i = 1; i <= n; i++) t += a[i] * m[n - i]; print t }") && [ -n "$e" ]; then s=$(( $(date +%s) - e )); fi',
    // When the command itself last changed (c), as a link or file: npm writes the link when it installs the package.
    'c=0; if [ -e "$d/t3-bridge" ] || [ -L "$d/t3-bridge" ]; then c=$(stat -c %Y "$d/t3-bridge" 2>/dev/null || stat -f %m "$d/t3-bridge" 2>/dev/null || echo 0); fi',
    'if [ -n "$r" ] && ' + kind.path + ' | tr ":" "\\n" | grep -qxF -- "$d"; then ' + say("found on the PATH of " + kind.name),
    'elif [ -n "$r" ] && [ -n "$l" ] && [ -n "$s" ] && [ "${c:-0}" -gt "$s" ]; then ' + say("restart may be needed. t3-bridge appeared after " + kind.name +
      " started, and T3 reads the PATH of your login shell only when the service starts, so its agents find t3-bridge only if that PATH already had its directory. " + toBeSure),
    'elif [ -n "$r" ] && [ -n "$l" ] && [ -n "$s" ]; then ' + say("found through your login shell. t3-bridge existed before " + kind.name + " started, and " +
      loginPath + ", so they find t3-bridge unless that PATH got its directory later. " + toBeSure),
    'elif [ -n "$r" ] && [ -n "$l" ]; then ' + say("not on the PATH of " + kind.name + ", but your login shell finds it. " + loginPath +
      ", so they find t3-bridge if that PATH had its directory then. " + toBeSure),
    'elif [ -n "$r" ]; then ' + say("not found on the PATH of " + kind.name + " or of your login shell. " + add + ", then restart the service: " + docs),
    'elif [ -n "$l" ]; then ' + say(kind.name + " is not " + kind.state + ", so its PATH was not checked. Your login shell finds t3-bridge, and " + loginPath + "."),
    "else " + say(kind.name + " is not " + kind.state + ", and your login shell does not find t3-bridge. " + add + " before the service starts: " + docs),
    "fi",
  ].join("; ");
  if (script.includes("'")) throw new Error("The service check must not contain single quotes");
  return "sh -c '" + script + "' t3-bridge-check " + shellQuote(directory);
}
