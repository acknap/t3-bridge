// One machine for a test: a home folder, a bridge home, the fakes of fakes.mjs and a fake T3 server, all in one temporary
// folder. `h.targets` is the `targets` field of every request, as the bridge sends it (paths expanded).
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { FakeT3, installFakes } from "./fakes.mjs";

export const plugin = resolve("examples/local-sandbox");
export const writeJson = (file, value) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify(value, null, 2)); };
export const readJson = file => JSON.parse(readFileSync(file, "utf8"));
export const SOURCE = { providerInstanceId: "src", model: "model-a", options: { effort: "high" } };
export const wait = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));

/** Polls `check` until it returns something truthy; throws `what` after 15 s. */
export async function until(what, check) {
  for (let i = 0; i < 300; i++) {
    const value = await check();
    if (value) return value;
    await wait(50);
  }
  throw new Error("timed out: " + what);
}

/** Runs `command`; resolves with its exit code, its stdout as bytes and its stderr as text. */
export function collect(command, args, { input, ...options } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { ...options, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    const out = [], err = [];
    child.stdout.on("data", data => out.push(data));
    child.stderr.on("data", data => err.push(data));
    child.on("error", reject);
    child.on("close", code => resolvePromise({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") }));
    if (input !== undefined) child.stdin.end(input);
  });
}

export const MEMINFO = { MemTotal: 12_000_000, MemFree: 1_000_000, MemAvailable: 8_000_000, SwapTotal: 4_000_000, SwapFree: 3_000_000 };
export const UNITS = ["t3-sandbox-reaper.timer", "t3-sandbox-reaper.service", "t3-sandbox.slice", "t3-sandbox-firewall.service", "t3-sandbox-usage.service"];

export async function harness(t, { ready = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "lsb-"));
  const home = join(root, "home"), bridge = join(home, ".t3-bridge"), t3home = join(home, ".t3");
  const settingsPath = join(t3home, "userdata", "settings.json");
  const tools = join(root, "tools"), dockerRoot = join(root, "docker"), hostRoot = join(root, "host"), t3Root = join(root, "t3");
  const data = join(bridge, "data", "local-sandbox");
  const sessionToken = "t3-session-token-" + process.pid;
  mkdirSync(home);
  installFakes({ tools, dockerRoot, hostRoot, t3Root, sessionToken });
  const builtins = [{ instanceId: "builtin-src", driver: "fakedriver", enabled: true, installed: true, status: "ready", models: [{ slug: "model-a" }] }];
  const t3 = await new FakeT3({ settingsPath, secretsDir: join(t3home, "userdata", "secrets", "files"), sessionToken, builtins }).start();
  writeJson(settingsPath, { theme: "dark", nested: { keep: [1, 2, { x: "y" }] }, providerInstances: { src: { driver: "fakedriver", enabled: true, displayName: "Source" } } });
  mkdirSync(join(hostRoot, "etc"), { recursive: true });
  mkdirSync(join(hostRoot, "proc"));
  writeFileSync(join(hostRoot, "etc", "group"), "root:x:0:\ndocker:x:999:someone," + userInfo().username + "\n");
  writeFileSync(join(hostRoot, "proc", "meminfo"), Object.entries(MEMINFO).map(([key, value]) => key + ":" + String(value).padStart(16) + " kB\n").join(""));
  writeFileSync(join(hostRoot, "proc", "loadavg"), "1.25 0.50 0.25 2/345 6789\n");
  const env = {
    PATH: tools + ":" + process.env.PATH, HOME: home, T3_BRIDGE_HOME: bridge, T3CODE_HOME: t3home, LANG: "C",
    FAKE_DOCKER_ROOT: dockerRoot, FAKE_DOCKER_COORD: home, FAKE_HOST_ROOT: hostRoot, FAKE_T3_ROOT: t3Root, LOCAL_SANDBOX_HOST_ROOT: hostRoot,
    LOCAL_SANDBOX_READY_WAIT_MS: "5000", LOCAL_SANDBOX_TUNNEL_WAIT_MS: "10000", LOCAL_SANDBOX_POLL_MS: "100",
    LOCAL_SANDBOX_GRACE_MS: "300", LOCAL_SANDBOX_DETACH_WAIT_MS: "3000", LOCAL_SANDBOX_CALL_REFRESH_MS: "200",
    FAKE_BRIDGE_TARGETS: join(root, "bridge-targets.json"), FAKE_PLUGIN_DIR: plugin,
    // As the bridge sets it for every command: the path of its CLI, which `start` records for the relay.
    T3_BRIDGE_CLI: resolve("dist/cli.js"),
  };
  const targets = {
    skillFolders: [join(home, ".agentrc", "skills")], instructionFiles: [join(home, ".agentrc", "INSTRUCTIONS.md")],
    providerCommands: { fakedriver: "fakecli" },
  };
  const h = {
    root, home, bridge, data, t3home, settingsPath, tools, dockerRoot, hostRoot, t3Root, t3, env, targets, sessionToken,
    config: { t3Port: t3.port, passEnv: "PASS_ME" }, closers: [],
    /** Runs one local-sandbox command as the bridge does; resolves with its parsed response. */
    async command(name, input = {}, overrides = {}, extraEnv = {}) {
      const request = { apiVersion: 1, type: "command", name, plugin: { id: "local-sandbox", dir: plugin, config: { ...h.config, ...overrides } }, targets: h.targets, input };
      const result = await collect(process.execPath, [join(plugin, "bin", "local-sandbox.mjs")], { cwd: plugin, env: { ...env, ...extraEnv }, input: JSON.stringify(request) + "\n" });
      try { return { code: result.code, stderr: result.stderr, ...JSON.parse(result.stdout) }; }
      catch { throw new Error("exit " + result.code + "; stdout " + result.stdout + "; stderr " + result.stderr); }
    },
    async start(overrides, extraEnv, target = SOURCE) {
      const response = await h.command("local-sandbox.start", { target }, overrides, extraEnv);
      if (!response.ok) throw new Error(JSON.stringify(response));
      return response.output.sandbox;
    },
    recordFile: id => join(data, "runs", id + ".json"),
    record: id => readJson(h.recordFile(id)),
    instances: () => readJson(settingsPath).providerInstances,
  };
  writeJson(env.FAKE_BRIDGE_TARGETS, targets);
  if (ready) prepare(h);
  // Provider processes a test started end first: they may still write into the folder removed below.
  t.after(async () => {
    for (const close of h.closers) await close();
    for (const name of entries(join(data, "runs"))) {
      try { process.kill(readJson(join(data, "runs", name, "relay.pid")).pid, "SIGKILL"); } catch {}
    }
    for (const name of entries(join(dockerRoot, "containers"))) {
      const dir = join(dockerRoot, "containers", name);
      let pids = [];
      try { pids = [readJson(join(dir, "container.json")).pid]; } catch {}
      try { pids.push(...readFileSync(join(dir, "pids"), "utf8").trim().split("\n").map(Number)); } catch {}
      for (const pid of pids.filter(Boolean)) { try { process.kill(-pid, "SIGKILL"); } catch {} }
    }
    await t3.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return h;
}

export function entries(dir) {
  try { return readdirSync(dir); } catch { return []; }
}

/** Puts a command into the template as a file that cannot run: the fake sandboxes then run the fake of that name on their PATH. */
export function addCommand(h, name) {
  mkdirSync(join(h.data, "template", ".npm-global", "bin"), { recursive: true });
  writeFileSync(join(h.data, "template", ".npm-global", "bin", name), "");
}

/** The host as the setup leaves it: units, network, image and template. */
export function prepare(h) {
  const units = join(h.hostRoot, "etc", "systemd", "system");
  mkdirSync(units, { recursive: true });
  for (const name of UNITS) writeFileSync(join(units, name), "[Unit]\n");
  mkdirSync(join(h.hostRoot, "usr", "local", "lib", "t3-sandbox"), { recursive: true });
  writeFileSync(join(h.hostRoot, "usr", "local", "lib", "t3-sandbox", "firewall.sh"), "#!/bin/sh\n");
  const running = { enabled: true, active: true };
  writeJson(join(h.hostRoot, "units.json"), { "t3-sandbox-reaper.timer": running, "t3-sandbox-firewall.service": running, "t3-sandbox-usage.service": running });
  writeJson(join(h.dockerRoot, "images.json"), ["t3-sandbox:latest"]);
  writeJson(join(h.dockerRoot, "networks.json"), ["t3-sandbox"]);
  mkdirSync(h.data, { recursive: true, mode: 0o700 });
  mkdirSync(join(h.data, "template", ".config", "t3-sandbox"), { recursive: true });
  writeFileSync(join(h.data, "template", ".login"), "template login");
  addCommand(h, "fakecli");
}
