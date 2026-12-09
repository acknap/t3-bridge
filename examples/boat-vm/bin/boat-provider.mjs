#!/usr/bin/env node
// The binary of a run's T3 provider instance boat-<vm>: T3 starts it exactly as it would start the provider CLI, for
// sessions and for its own probes (`--version` and the rest), with BOAT_VM_RUN naming the run. The same arguments run
// the run's CLI on the VM through `boat ssh`, in the same folder, with standard input, output and error passed through
// and the exit status relayed. Only T3CODE_THREAD_ID and the variables providers.json lists in passEnv reach the VM.
// Frames that hand the CLI T3's MCP endpoint are rewritten to the run's relay on the VM (lib/frames.mjs); T3's token
// never leaves this machine, and a frame that would carry it is not sent: the wrapper ends the session with an error.
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { boatSpawn } from "../lib/boat.mjs";
import { checkVm, RUN_ENV, setting } from "../lib/common.mjs";
import { quote } from "../lib/bootstrap.mjs";
import { Rewriter } from "../lib/frames.mjs";
import { callRelay, ensureRelay } from "../lib/relay.mjs";
import { admit, ended, loadRun, runLock, untrack } from "../lib/runs.mjs";

process.umask(0o077);
const GRACE = setting("PROVIDER_GRACE", 8000);
const ALWAYS_PASSED = ["T3CODE_THREAD_ID"];

/** The bridge home of the plugin copy this runs from ($T3_BRIDGE_HOME/plugins/boat-vm/bin), else $T3_BRIDGE_HOME. */
function home() {
  const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)));
  if (basename(dirname(pluginDir)) === "plugins") return dirname(dirname(pluginDir));
  return process.env.T3_BRIDGE_HOME || join(process.env.HOME ?? "", ".t3-bridge");
}

function fail(message, status = 127) {
  process.stderr.write("boat-vm: " + message + "\n", () => process.exit(status));
}

/** The VM command for this provider process: the thread's folder, the passed variables, the CLI and its arguments. */
function vmCommand(record, args, cwd) {
  const names = [...new Set([...ALWAYS_PASSED, ...(record.passEnv ?? [])])].filter(name => process.env[name] !== undefined);
  const passed = names.map(name => name + "=" + quote(process.env[name])).join(" ");
  return ": boat-vm-provider; export PATH=\"$HOME/.local/bin:$PATH\"; umask 077; dir=" + quote(cwd) + "; " +
    "mkdir -p \"$dir\" 2>/dev/null || sudo -n install -d -m 700 -o \"$(id -u)\" -g \"$(id -g)\" \"$dir\" 2>/dev/null; " +
    "cd \"$dir\" 2>/dev/null || cd \"$HOME\"; exec " + (passed ? "env " + passed + " " : "") +
    record.cli + (args.length ? " " + args.map(quote).join(" ") : "");
}

const bridge = home();
const vm = process.env[RUN_ENV] ?? "";
let stopping = null;
let child = null;
let failed = false;
const endInput = () => { try { child?.stdin.end(); } catch {} };

function stopChild(signal) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  endInput();
  setTimeout(() => { try { child.kill(signal); } catch {} }, GRACE).unref();
}

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => {
    stopping = signal;
    stopChild(signal);
  });
}

async function withdraw(rewriter) {
  if (rewriter?.registered.size) await callRelay(vm, { op: "release", owner: process.pid }, 2000, bridge);
  untrack(vm, process.pid, bridge);
}

async function main() {
  let record;
  try {
    checkVm(vm);
    record = admit(vm, process.pid, bridge);
  } catch (error) {
    return fail(error.message);
  }
  const rewriter = new Rewriter(record);
  const register = async () => {
    const fresh = rewriter.fresh();
    if (!Object.keys(fresh).length) return;
    const reply = await callRelay(vm, { op: "register", owner: process.pid, credentials: fresh }, 10_000, bridge);
    if (!reply?.ok) throw new Error("the relay of run " + vm + " refused this provider's MCP session");
    for (const opaque of Object.keys(fresh)) rewriter.registered.add(opaque);
  };
  try {
    const args = process.argv.slice(2).map(arg => rewriter.arg(arg));
    await ensureRelay(vm, { home: bridge, cancelled: () => stopping !== null });
    await register();
    const command = rewriter.check(Buffer.from(vmCommand(record, args, process.cwd())), "the provider command").toString();
    runLock(vm, "launch of provider process " + process.pid + " of run " + vm, () => {
      if (loadRun(vm, bridge).state !== "active") throw new Error(ended(vm));
      if (stopping) throw new Error("this provider of run " + vm + " was stopped before its VM process started");
      child = boatSpawn(["ssh", vm, command], { stdio: ["pipe", "inherit", "inherit"] });
    }, bridge);
  } catch (error) {
    await withdraw(rewriter);
    return fail(error.message);
  }
  child.stdin.on("error", () => {});
  const exited = new Promise(resolve => child.on("close", (code, signal) => resolve(code ?? 128 + 15)));
  child.on("error", () => {});

  (async () => {
    let rest = Buffer.alloc(0);
    try {
      for await (const chunk of process.stdin) {
        rest = Buffer.concat([rest, chunk]);
        let at;
        while ((at = rest.indexOf(10)) >= 0) {
          const out = rewriter.line(rest.subarray(0, at + 1));
          rest = rest.subarray(at + 1);
          await register();
          if (!child.stdin.write(out)) await new Promise(resolve => child.stdin.once("drain", resolve));
        }
      }
      if (rest.length) {
        const out = rewriter.line(rest);
        await register();
        child.stdin.write(out);
      }
    } catch (error) {
      failed = true;
      process.stderr.write("boat-vm: " + error.message + "\n");
    } finally {
      endInput();
      if (failed) setTimeout(() => { try { child.kill("SIGTERM"); } catch {} }, GRACE).unref();
    }
  })();

  const status = await exited;
  await withdraw(rewriter);
  // T3 can leave standard input open after the provider exits (its --version probes do), so exit explicitly.
  process.exit(failed ? 1 : status);
}

await main();
