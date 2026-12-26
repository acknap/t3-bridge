// Paths, files, process identities and locks shared by every program of this plugin.
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync, fsyncSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";

export const PLUGIN_ID = "local-sandbox";
export const SANDBOX_ID = /^sb_[a-z0-9]{10}$/;
/** The environment variable that names a run in its T3 provider instance. */
export const RUN_ENV = "T3_SANDBOX_RUN";
export const isObject = value => typeof value === "object" && value !== null && !Array.isArray(value);
/** A command of a provider: a plain file name. */
export const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
export const isText = value => typeof value === "string" && value.trim() !== "";

/** A timing setting in milliseconds: its default, or the LOCAL_SANDBOX_<NAME>_MS environment variable (tests shorten them). */
export function setting(name, fallback) {
  const raw = process.env["LOCAL_SANDBOX_" + name + "_MS"];
  const value = raw === undefined ? NaN : Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/** The bridge home: $T3_BRIDGE_HOME, else ~/.t3-bridge. */
export function bridgeHome() {
  return resolve(process.env.T3_BRIDGE_HOME || join(homedir(), ".t3-bridge"));
}

export const dataDir = (home = bridgeHome()) => join(home, "data", PLUGIN_ID);
/** The file name of the provider wrapper, the binaryPath of every provider instance this plugin creates. */
export const WRAPPER = "sandbox-provider.mjs";
/**
 * The provider wrapper of this plugin's copy in the bridge home, as `start` writes it: with the links to that home
 * resolved. It comes from the home and not from the running code, which `disable` runs from another folder.
 */
export function wrapperPath(home = bridgeHome()) {
  let real = home;
  try { real = realpathSync(home); } catch {}
  return join(real, "plugins", PLUGIN_ID, "bin", WRAPPER);
}
export const runsDir = (home = bridgeHome()) => join(dataDir(home), "runs");

/** `t3-bridge plugin check` runs each command with {} in a fresh temporary home and fails on ok:false. */
export function isPluginCheck(home = process.env.T3_BRIDGE_HOME) {
  return Boolean(home) && basename(home).startsWith("t3-bridge-check-") && dirname(resolve(home)) === resolve(tmpdir());
}

export function checkId(id) {
  if (typeof id !== "string" || !SANDBOX_ID.test(id)) throw new Error(JSON.stringify(id) + " is not a sandbox ID");
  return id;
}

/** Where bin/sandbox-usage.mjs serves the usage source, and where T3 fetches it. */
export const usageUrl = port => "http://127.0.0.1:" + port + "/usage";

export const INSTANCE_PREFIX = "sandbox-";
export const instanceId = id => INSTANCE_PREFIX + checkId(id);
/** `seconds` since the epoch as an ISO 8601 UTC time without fractions. */
export const isoSeconds = seconds => new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
export const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * An absolute path of this machine's system folders (/etc, /proc, /usr/local/lib), under $LOCAL_SANDBOX_HOST_ROOT when
 * that is set: the tests put a temporary folder there.
 */
export const hostPath = path => join(process.env.LOCAL_SANDBOX_HOST_ROOT || "/", path);

export const quote = text => "'" + String(text).replaceAll("'", "'\\''") + "'";

/** Creates `dir` and its missing parents with mode 0700. */
export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Writes `text` to `path` through a temporary file in the same folder and one rename: the path never holds a partial file. */
export function writeAtomic(path, text, mode = 0o600) {
  const temporary = join(dirname(path), "." + basename(path) + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp");
  const fd = openSync(temporary, "wx", mode);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch {}
    throw error;
  }
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Sleeps synchronously. */
export function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms));
}

export const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function bootId() {
  try { return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null; }
  catch { return null; }
}

/**
 * One process incarnation: its PID, its start time from /proc/<pid>/stat and the boot it belongs to; null when no such
 * process runs. A PID can be reused, an identity cannot, so only an identity is ever signalled.
 */
export function identity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  let fields;
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  } catch {
    return null;
  }
  if (fields[0] === "Z" || fields[0] === "X") return null;
  const start = Number(fields[19]);
  const boot = bootId();
  return Number.isSafeInteger(start) && boot ? { pid, start, boot } : null;
}

export function sameProcess(record) {
  if (!isObject(record) || !Number.isSafeInteger(record.pid)) return false;
  const current = identity(record.pid);
  return current !== null && current.start === record.start && current.boot === record.boot;
}

/** Sends `signal` to the incarnation `record` names, only while it still runs. */
export function signalProcess(record, signal) {
  if (!sameProcess(record)) return false;
  try {
    process.kill(record.pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs `fn` while holding the lock file `path`, created exclusively with the holder's identity. A lock whose holder no
 * longer runs is taken over. Waits at most `timeoutMs`, then throws an error with code LOCKED that names `purpose` and the holder; nothing was done.
 * When `fn` returns a promise, the lock is held until it settles.
 */
export function withLock(path, purpose, timeoutMs, fn) {
  ensureDir(dirname(path));
  const mine = identity(process.pid);
  const deadline = Date.now() + timeoutMs;
  const staging = path + "." + process.pid + "." + randomBytes(4).toString("hex");
  writeFileSync(staging, JSON.stringify({ ...mine, purpose }) + "\n", { mode: 0o600 });
  try {
    for (;;) {
      try {
        linkSync(staging, path);
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      let holder = null;
      try { holder = JSON.parse(readFileSync(path, "utf8")); } catch {}
      if (holder !== null && !sameProcess(holder)) {
        try { unlinkSync(path); } catch {}
        continue;
      }
      if (Date.now() >= deadline) {
        const who = holder ? "PID " + holder.pid + " (" + String(holder.purpose).slice(0, 120) + ")" : "another process";
        throw Object.assign(new Error(purpose + " did not happen: " + who + " has held " + path + " for more than " + timeoutMs + " ms, so nothing was changed. Retry once it has finished"), { code: "LOCKED" });
      }
      sleep(50);
    }
  } finally {
    try { unlinkSync(staging); } catch {}
  }
  const unlock = () => {
    try {
      const holder = JSON.parse(readFileSync(path, "utf8"));
      if (holder.pid === process.pid && holder.purpose === purpose) unlinkSync(path);
    } catch {}
  };
  let result;
  try {
    result = fn();
  } catch (error) {
    unlock();
    throw error;
  }
  if (result && typeof result.then === "function") return Promise.resolve(result).finally(unlock);
  unlock();
  return result;
}

export function exists(path) {
  try { statSync(path); return true; }
  catch { return false; }
}
