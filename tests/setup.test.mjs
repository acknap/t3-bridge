import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { setupService } from "../dist/setup.js";
import { serviceCheck } from "../dist/service.js";

const cli = resolve("dist/cli.js");
const unit = "t3code.service";
const agent = "com.t3tools.t3code.service";

/**
 * A stand-in machine for `t3-bridge setup`: a home folder (with a % in its name, which systemd reads as a specifier),
 * the folder of the t3-bridge command (with a space and a quote), and stand-ins for systemctl, launchctl, PlistBuddy,
 * dscl and the login shell, first on PATH. Each stand-in logs its arguments to `calls` and answers from files in `state`.
 */
function machine(t) {
  const root = mkdtempSync(join(tmpdir(), "bridge-setup-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const home = join(root, "ho%me");
  const fake = join(root, "fake");
  const state = join(root, "state");
  const bin = join(home, "bin dir's");
  for (const dir of [home, fake, state, bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(bin, "t3-bridge"), "#!/bin/sh\n", { mode: 0o755 });
  const script = (name, body) => writeFileSync(join(fake, name), "#!/bin/sh\nprintf '%s\\n' \"" + name + " $*\" >> \"$STATE/calls\"\n" + body, { mode: 0o755 });
  script("systemctl", [
    'case "$*" in',
    '  "--user show --property LoadState --value t3code.service") cat "$STATE/load" 2>/dev/null || echo not-found ;;',
    '  "--user show --property MainPID --value t3code.service") cat "$STATE/pid" 2>/dev/null || echo 0 ;;',
    '  "--user show --property Environment --value t3code.service") cat "$STATE/environment" 2>/dev/null; echo ;;',
    '  "--user show-environment") cat "$STATE/manager-environment" 2>/dev/null ;;',
    '  "--user start t3code.service") [ -f "$STATE/start-pid" ] && cp "$STATE/start-pid" "$STATE/pid" ;;',
    '  "--user daemon-reload"|"--user restart t3code.service") ;;',
    "  *) exit 1 ;;",
    "esac",
    "",
  ].join("\n"));
  script("launchctl", [
    'case "$*" in',
    '  "print gui/$(id -u)/com.t3tools.t3code.service") [ -f "$STATE/pid" ] || exit 113',
    '    printf "gui/%s/com.t3tools.t3code.service = {\\n\\tstate = running\\n\\tpid = %s\\n}\\n" "$(id -u)" "$(cat "$STATE/pid")" ;;',
    '  "kickstart -k gui/$(id -u)/com.t3tools.t3code.service") ;;',
    "  *) exit 1 ;;",
    "esac",
    "",
  ].join("\n"));
  script("PlistBuddy", '[ "$1 $2" = "-c Print :EnvironmentVariables:PATH" ] && [ "$3" = "$HOME/Library/LaunchAgents/com.t3tools.t3code.service.plist" ] && cat "$STATE/agent-path"\n');
  script("dscl", '[ "$*" = ". -read /Users/$USER UserShell" ] && printf "UserShell: %s\\n" "$(cat "$STATE/login-shell")"\n');
  // T3 reads the login shell's PATH with `$SHELL -ilc`; these shells accept only that form and take their PATH from $STATE/login-path.
  for (const shell of ["zsh", "bash", "fish"]) {
    writeFileSync(join(fake, shell), '#!/bin/sh\n[ "$1" = -ilc ] || exit 64\nread -r PATH < "' + join(state, "login-path") +
      '"\nexport PATH\nexec /bin/sh -c "$2"\n', { mode: 0o755 });
  }
  writeFileSync(join(state, "login-path"), "/usr/bin:/bin\n");
  const env = { PATH: fake + ":/usr/bin:/bin", HOME: home, USER: "tester", LOGNAME: "tester", SHELL: join(fake, "zsh"), STATE: state };
  const put = (name, value) => writeFileSync(join(state, name), value);
  const calls = () => existsSync(join(state, "calls")) ? readFileSync(join(state, "calls"), "utf8").trim().split("\n") : [];
  const forget = () => rmSync(join(state, "calls"), { force: true });
  /** Runs setup; `answers` are what the user types at each question. */
  const run = (platform, { restart = "ask", answers = [], extraEnv = {} } = {}) => {
    const lines = [];
    const questions = [];
    setupService({
      platform, directory: bin, env: { ...env, ...extraEnv }, restart, log: line => lines.push(line),
      ask: question => { questions.push(question); return answers.shift() ?? false; },
    });
    return { lines, questions, text: lines.join("\n") };
  };
  return { root, home, fake, state, bin, env, put, calls, forget, run };
}

/** Starts a process with the given PATH, standing in for the service's main process. */
async function serviceProcess(t, path) {
  const child = spawn("/bin/sleep", ["30"], { env: { PATH: path } });
  t.after(() => child.kill());
  await once(child, "spawn");
  return String(child.pid);
}

function snapshot(root) {
  return readdirSync(root, { recursive: true }).sort().map(name => {
    const path = join(root, name);
    return [name, statSync(path).isDirectory() ? null : readFileSync(path, "utf8")];
  });
}

const dropins = home => join(home, ".config", "systemd", "user", "t3code.service.d");
const linuxRestart = "systemctl --user restart t3code.service";

test("setup on Linux puts the command's folder first on the PATH of t3code.service and restarts it when the user agrees", async t => {
  const { home, bin, put, calls, run } = machine(t);
  put("load", "loaded\n");
  // The running service's PATH keeps empty entries, spaces and characters that systemd and the shell treat specially.
  const odd = '/opt/a"b$c`d\\e';
  put("pid", await serviceProcess(t, "/usr/bin:/opt/my tools::" + odd + ":/bin:"));
  mkdirSync(dropins(home), { recursive: true });
  writeFileSync(join(dropins(home), "t3-bridge-path.conf"), "[Service]\nEnvironment=PATH=/old\n");

  const { lines, questions, text } = run("linux", { answers: [true] });
  const envFile = join(dropins(home), "t3-bridge-path.env");
  const expected = bin + ":/usr/bin:/opt/my tools::" + odd + ":/bin:";
  assert.equal(readFileSync(envFile, "utf8"), 'PATH="' + expected.replace(/[\\"$`]/g, "\\$&") + '"\n');
  assert.equal(readFileSync(join(dropins(home), "zzzz-t3-bridge-path.conf"), "utf8"),
    "[Service]\nEnvironmentFile=" + envFile.replaceAll("%", "%%") + "\n");
  assert.equal(existsSync(join(dropins(home), "t3-bridge-path.conf")), false);
  assert.deepEqual(questions, ["Restart t3code.service now? This interrupts running chats. [y/N] "]);
  assert.deepEqual(calls().filter(call => !call.startsWith("systemctl --user show")), [
    "systemctl --user daemon-reload", "systemctl --user restart t3code.service",
  ]);
  // It says what it changes before it changes it.
  assert.ok(lines.indexOf("  writes " + envFile + " with PATH=" + expected) > 0, text);
  assert.match(text, /removes .*t3-bridge-path\.conf, written by earlier versions/);
  assert.match(text, /Restarting t3code\.service/);
  // At the end it reports what the check line finds; the stand-in service kept its PATH, so the check does not find the folder there.
  assert.match(lines.at(-1), /^t3-bridge: not found on the PATH of t3code\.service/);
});

test("setup on Linux reads the PATH the docs commands read when the service is not running", async t => {
  const { home, bin, state, put, calls, forget, run } = machine(t);
  const envFile = join(dropins(home), "t3-bridge-path.env");
  const written = () => readFileSync(envFile, "utf8").replace(/^PATH="(.*)"\n$/, "$1");
  put("load", "loaded\n");

  // A stopped service is started first, and its PATH read from its main process.
  put("start-pid", await serviceProcess(t, "/started/bin:/bin"));
  run("linux", { restart: "no" });
  assert.ok(calls().includes("systemctl --user start t3code.service"));
  assert.equal(written(), bin + ":/started/bin:/bin");

  // When it cannot start: the PATH set with Environment=, read as the shell reads systemd's quoting, with the folder put first once.
  for (const name of ["pid", "start-pid"]) rmSync(join(state, name));
  forget();
  put("environment", '"PATH=/a b:' + bin + ':/c" FOO=1');
  run("linux", { restart: "no" });
  assert.equal(written(), bin + ":/a b:/c");

  // Else the PATH of the systemd user manager.
  put("environment", "FOO=1");
  put("manager-environment", "HOME=/x\nPATH=/manager/bin:/bin\n");
  run("linux", { restart: "no" });
  assert.equal(written(), bin + ":/manager/bin:/bin");
});

test("setup on Linux restarts only when asked to, and never from inside a T3 chat", async t => {
  const { put, calls, forget, run } = machine(t);
  put("load", "loaded\n");
  put("pid", await serviceProcess(t, "/usr/bin:/bin"));
  const restarted = () => calls().includes("systemctl --user restart t3code.service");

  let result = run("linux", { answers: [false] });
  assert.equal(result.questions.length, 1);
  assert.equal(restarted(), false);
  assert.match(result.text, new RegExp("from a terminal outside T3 when no chat is working:\\n  " + linuxRestart));

  forget();
  result = run("linux", { restart: "no" });
  assert.deepEqual(result.questions, []);
  assert.equal(restarted(), false);
  assert.match(result.text, /--no-restart/);

  forget();
  result = run("linux", { restart: "yes" });
  assert.deepEqual(result.questions, []);
  assert.equal(restarted(), true);

  // T3 gives its agents T3CODE_THREAD_ID: setup then neither asks nor restarts, even with --yes, and says who must restart.
  forget();
  result = run("linux", { restart: "yes", extraEnv: { T3CODE_THREAD_ID: "thread-1" } });
  assert.deepEqual(result.questions, []);
  assert.equal(restarted(), false);
  assert.match(result.text, /runs inside a T3 chat, so it does not restart t3code\.service/);
  assert.match(result.text, new RegExp("Restart it from a terminal outside T3 when no chat is working:\\n  " + linuxRestart));
});

test("setup on Linux changes nothing when the service is missing or already finds the command", async t => {
  const { home, bin, put, calls, forget, run } = machine(t);
  const before = snapshot(home);
  let result = run("linux", { restart: "yes" });
  assert.match(result.text, /^No T3 background service found: the systemd user unit t3code\.service is not loaded\. Nothing was changed\./);
  assert.deepEqual(snapshot(home), before);
  assert.deepEqual(calls(), ["systemctl --user show --property LoadState --value t3code.service"]);

  // No systemctl at all, as on a machine without systemd.
  result = run("linux", { restart: "yes", extraEnv: { PATH: "/nonexistent" } });
  assert.match(result.text, /^No T3 background service found/);
  assert.deepEqual(snapshot(home), before);

  // Running setup again after the service restarted: its PATH has the folder, so nothing changes and nothing is asked.
  forget();
  put("load", "loaded\n");
  put("pid", await serviceProcess(t, bin + ":/usr/bin:/bin"));
  result = run("linux");
  assert.deepEqual(result.questions, []);
  assert.deepEqual(snapshot(home), before);
  assert.deepEqual(calls().filter(call => !call.startsWith("systemctl --user show")), []);
  assert.equal(result.lines.at(-1), "t3-bridge: found on the PATH of t3code.service");
});

test("setup on macOS adds the folder to the login shell's PATH, as T3 0.1.14's launch agent reads it", async t => {
  const { home, bin, state, put, calls, forget, run } = machine(t);
  const plist = join(home, "Library", "LaunchAgents", agent + ".plist");
  const kickstart = "launchctl kickstart -k gui/" + process.getuid() + "/" + agent;
  const before = snapshot(home);
  let result = run("darwin", { restart: "yes" });
  assert.match(result.text, /^No T3 background service found: .*com\.t3tools\.t3code\.service\.plist does not exist\. Nothing was changed\./);
  assert.deepEqual(snapshot(home), before);

  mkdirSync(dirname(plist), { recursive: true });
  writeFileSync(plist, "<plist/>\n");
  put("pid", await serviceProcess(t, "/usr/bin:/bin"));
  put("agent-path", "/opt/homebrew/bin:/usr/bin:/bin\n");
  put("login-shell", join(dirname(state), "fake", "zsh"));
  result = run("darwin", { answers: [true] });
  const line = "export PATH='" + bin.replaceAll("'", "'\\''") + "':\"$PATH\"";
  assert.equal(readFileSync(join(home, ".zprofile"), "utf8"), "\n# Added by t3-bridge setup, so that T3 agents find t3-bridge\n" + line + "\n");
  assert.deepEqual(result.questions, ["Restart the T3 launch agent com.t3tools.t3code.service now? This interrupts running chats. [y/N] "]);
  assert.ok(calls().includes(kickstart));
  assert.match(result.text, /appends to .*\.zprofile/);

  // Bash reads the first of these files that exists.
  forget();
  put("login-shell", join(dirname(state), "fake", "bash"));
  writeFileSync(join(home, ".profile"), "umask 022");
  run("darwin", { restart: "no" });
  assert.equal(readFileSync(join(home, ".profile"), "utf8"), "umask 022\n\n# Added by t3-bridge setup, so that T3 agents find t3-bridge\n" + line + "\n");
  assert.equal(calls().includes(kickstart), false);

  // A login shell that already finds the command, or a shell setup cannot write for, leaves the files alone.
  const files = snapshot(home);
  put("login-path", bin + ":/usr/bin:/bin\n");
  result = run("darwin", { restart: "yes" });
  assert.match(result.text, /Your login shell already finds t3-bridge/);
  put("login-path", "/usr/bin:/bin\n");
  put("login-shell", join(dirname(state), "fake", "fish"));
  result = run("darwin", { restart: "yes" });
  assert.match(result.text, /cannot add .* to the PATH of .*fish/);
  assert.deepEqual(snapshot(home), files);

  // The launch agent's own PATH already has the folder; and inside a T3 chat setup never restarts.
  put("agent-path", bin + ":/usr/bin\n");
  result = run("darwin");
  assert.equal(result.lines.at(-1), "t3-bridge: found on the PATH of the T3 launch agent com.t3tools.t3code.service");
  put("agent-path", "/usr/bin\n");
  put("login-shell", join(dirname(state), "fake", "zsh"));
  forget();
  result = run("darwin", { restart: "yes", extraEnv: { T3CODE_THREAD_ID: "thread-1" } });
  assert.equal(calls().includes(kickstart), false);
  assert.match(result.text, /runs inside a T3 chat/);
});

test("the setup command asks on stdin, detects a T3 chat from its process tree, and keeps install as before", t => {
  const { root, home, fake, state, env, put, calls, forget } = machine(t);
  const bin = join(root, "bin");
  mkdirSync(bin);
  chmodSync(cli, 0o755);
  symlinkSync(cli, join(bin, "t3-bridge"));
  const call = (args, input, extra = {}) => {
    const result = spawnSync(join(bin, "t3-bridge"), args, {
      encoding: "utf8", input, timeout: 15_000,
      env: { ...env, PATH: fake + ":" + bin + ":" + dirname(process.execPath) + ":/usr/bin:/bin", T3_BRIDGE_HOME: join(home, ".t3-bridge"), ...extra },
    });
    return result;
  };
  put("load", "loaded\n");
  // The service's main process is this test, an ancestor of the setup it runs: setup runs inside T3.
  put("pid", String(process.pid));
  let result = call(["setup", "--yes"], "");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Installed in .*\nThe t3-bridge command is .*\/bin\/t3-bridge\n/);
  assert.match(result.stdout, /runs inside a T3 chat/);
  assert.equal(calls().includes("systemctl --user restart t3code.service"), false);

  put("pid", "0");
  rmSync(join(state, "start-pid"), { force: true });
  put("environment", "PATH=/usr/bin");
  for (const [input, restarts] of [["y\n", true], ["n\n", false], ["", false]]) {
    forget();
    result = call(["setup"], input);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Restart t3code\.service now\? This interrupts running chats\. \[y\/N\] /);
    assert.equal(calls().includes("systemctl --user restart t3code.service"), restarts, input);
  }
  assert.match(call(["setup", "--yes", "--no-restart"], "").stderr, /--yes or --no-restart/);
  forget();
  result = call(["install"], "");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split("\n")[3], "  " + serviceCheck(bin, process.platform));
  assert.deepEqual(calls(), []);
});

test("setup on Linux writes the same files as the commands in docs/background-service.md", async t => {
  const docs = readFileSync("docs/background-service.md", "utf8").split("\n");
  const first = docs.indexOf('    dropin_dir="$HOME/.config/systemd/user/t3code.service.d"');
  const last = docs.indexOf("    systemctl --user restart t3code.service", first);
  assert.ok(first > 0 && last > first, "the systemd commands in docs/background-service.md");
  const commands = docs.slice(first, last + 1).map(line => line.slice(4)).join("\n");
  const odd = '/opt/a"b$c`d\\e';
  const cases = [
    { pid: "/usr/bin:/opt/my tools::" + odd + ":/bin:" },
    // A running service whose PATH already has the folder is left alone by setup (see the test above), so not compared here.
    { pid: ":/usr/bin::/bin" },
    { environment: '"PATH=/a b:LOCAL:/c" FOO=1 "PATH=/last one"' },
    { environment: "FOO=1", manager: "HOME=/x\nPATH=/manager/bin:LOCAL\n" },
  ];
  for (const [index, item] of cases.entries()) {
    const files = [];
    for (const by of ["docs", "setup"]) {
      const { home, state, env, put } = machine(t);
      const local = join(home, ".local", "bin");
      mkdirSync(local, { recursive: true });
      put("load", "loaded\n");
      if (item.pid) put("pid", await serviceProcess(t, item.pid.replace("LOCAL", local)));
      if (item.environment) put("environment", item.environment.replace("LOCAL", local));
      if (item.manager) put("manager-environment", item.manager.replace("LOCAL", local));
      if (by === "docs") {
        const result = spawnSync("/bin/sh", ["-c", commands], { env, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
      } else {
        setupService({ platform: "linux", directory: local, env, restart: "yes", ask: () => false, log: () => {} });
      }
      const dir = dropins(home);
      files.push(readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name), "utf8").replaceAll(home.replaceAll("%", "%%"), "HOME").replaceAll(home, "HOME")]));
      assert.ok(readFileSync(join(state, "calls"), "utf8").includes("systemctl --user restart t3code.service"));
    }
    assert.deepEqual(files[1], files[0], "case " + index);
  }
});
