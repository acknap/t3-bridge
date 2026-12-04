import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Activation } from "./manifest.ts";

export type Env = Record<string, string | undefined>;

/** One enabled (or previously enabled) plugin in config.json. */
export interface PluginEntry {
  /** Absolute path of the plugin folder. */
  dir: string;
  version: string;
  enabled: boolean;
  /** Activation in effect while enabled. */
  applied: Activation;
  /** Activation chosen by the user; overrides the manifest's activation. */
  activation?: Activation;
  /** Absolute project folders; absent means global scope. */
  projects?: string[];
  /** Values of the plugin's config options set by the user. */
  config?: Record<string, unknown>;
}

export interface Config {
  plugins: Record<string, PluginEntry>;
}

/**
 * Everything t3-bridge added outside its own folder, so that removal is exact.
 * - `skill`: a skill folder copied into a skill folder; `files` and `dirs` are relative to `path`;
 *   `sha256` holds the SHA-256 of each copied file, so that removal keeps files changed since.
 * - `block`: `text` appended to the file at `path`.
 * - `project`: the project folder, for entries added with project scope.
 */
export type LedgerEntry =
  | { plugin: string; kind: "skill"; path: string; files: string[]; dirs: string[]; sha256?: Record<string, string>; project?: string }
  | { plugin: string; kind: "block"; path: string; text: string; project?: string };

export interface Ledger {
  entries: LedgerEntry[];
  /** Folders t3-bridge created; removed once empty. */
  createdDirs: string[];
  /** Files t3-bridge created empty before adding a block; removed once empty again. */
  createdFiles: string[];
  /**
   * Folders `install` created for t3-bridge's own folder, outermost first (its missing parents, then the
   * folder itself); empty if the folder existed before. `uninstall` removes exactly these, once empty.
   */
  homeDirs?: string[];
}

export class NotInstalledError extends Error {
  constructor(home: string) {
    super(`t3-bridge is not installed (no ${join(home, "config.json")}); run "t3-bridge install" first`);
  }
}

export function homeDir(env: Env = process.env): string {
  return env.HOME !== undefined && env.HOME !== "" ? env.HOME : homedir();
}

/** t3-bridge's own folder: $T3_BRIDGE_HOME, or ~/.t3-bridge. */
export function bridgeHome(env: Env = process.env): string {
  const configured = env.T3_BRIDGE_HOME;
  return configured !== undefined && configured !== "" ? resolve(configured) : join(homeDir(env), ".t3-bridge");
}

export function configPath(env: Env = process.env): string {
  return join(bridgeHome(env), "config.json");
}

export function ledgerPath(env: Env = process.env): string {
  return join(bridgeHome(env), "ledger.json");
}

/** Held by the one t3-bridge command that changes config.json, ledger.json and the files they record. */
export function lockPath(env: Env = process.env): string {
  return join(bridgeHome(env), "lock");
}

export function isInstalled(env: Env = process.env): boolean {
  return existsSync(configPath(env));
}

export function emptyLedger(): Ledger {
  return { entries: [], createdDirs: [], createdFiles: [] };
}

/**
 * The names of the files t3-bridge keeps in its folder: the only files `uninstall` removes there. `install`
 * refuses a folder that already holds one of them, so every such file was created by t3-bridge.
 */
export function isStateFile(name: string): boolean {
  return name === "config.json" || name === "ledger.json" || name === "lock" || /^(config|ledger)\.json\.\d+\.tmp$/.test(name);
}

/**
 * Creates t3-bridge's folder, config.json and ledger.json. Returns false if it was already installed.
 * Fails, changing nothing, if the folder already holds a file with the name of t3-bridge's state (see
 * isStateFile), because `uninstall` would then remove a file that `install` did not create.
 */
export function install(env: Env = process.env): boolean {
  if (isInstalled(env)) return false;
  const home = bridgeHome(env);
  const existing = existsSync(home) ? readdirSync(home).filter(isStateFile).sort() : [];
  if (existing.length > 0) {
    throw new Error(
      `cannot install: ${home} already holds ${existing.join(", ")}, which existed before install and which ` +
        `uninstall would remove; move ${existing.length === 1 ? "it" : "them"} out of ${home} and run install again`,
    );
  }
  const first = mkdirSync(home, { recursive: true });
  const homeDirs: string[] = [];
  if (first !== undefined) {
    for (let dir = home; ; dir = dirname(dir)) {
      homeDirs.unshift(dir);
      if (dir === first || dirname(dir) === dir) break;
    }
  }
  writeJsonAtomic(ledgerPath(env), { ...emptyLedger(), homeDirs } satisfies Ledger);
  writeJsonAtomic(configPath(env), { plugins: {} } satisfies Config);
  return true;
}

/** What `uninstall` left of t3-bridge's folder. */
export interface HomeRemoval {
  /** Names of entries left in the folder because t3-bridge did not create them. */
  left: string[];
  /** True if the folder is kept because it existed before `install`. */
  existedBefore: boolean;
}

/**
 * Removes the files t3-bridge keeps in its folder, then, once empty, exactly the folders `install` created
 * for it (the folder and its missing parents, innermost first). A folder that existed before is kept.
 */
export function removeHome(env: Env = process.env): HomeRemoval {
  const home = bridgeHome(env);
  if (!existsSync(home)) return { left: [], existedBefore: false };
  let homeDirs: string[] | undefined;
  try {
    homeDirs = readLedger(env).homeDirs;
  } catch {
    homeDirs = undefined; // unreadable ledger: treat the folder as created by install, as before homeDirs existed
  }
  for (const name of readdirSync(home)) {
    if (isStateFile(name)) unlinkFile(join(home, name));
  }
  const left = readdirSync(home).sort();
  if (left.length > 0) return { left, existedBefore: false };
  // A ledger written before homeDirs was recorded: the folder alone counts as created by install.
  const created = homeDirs ?? [home];
  if (!created.includes(home)) return { left: [], existedBefore: true };
  for (const dir of [...created].reverse()) {
    try {
      rmdirSync(dir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
      if (dir === home) return { left: readdirSync(home).sort(), existedBefore: false };
      break; // a parent that now holds other files stays, and so do its parents
    }
  }
  return { left: [], existedBefore: false };
}

function unlinkFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** How long a command waits for another t3-bridge command to release the lock. */
const LOCK_WAIT_MS = 60_000;
/** A lock file without a process id older than this was left by a command that stopped while taking it. */
const LOCK_EMPTY_STALE_MS = 10_000;

/**
 * Runs `fn` while holding the lock of t3-bridge's folder, so that commands that change config.json,
 * ledger.json and the files they record run one after another. Waits while another live command holds
 * it; a lock left by a command that no longer runs is taken over.
 */
export function withLock<T>(env: Env, fn: () => T): T {
  if (!isInstalled(env)) throw new NotInstalledError(bridgeHome(env));
  const path = lockPath(env);
  acquireLock(path, env);
  try {
    return fn();
  } finally {
    releaseLock(path);
  }
}

function acquireLock(path: string, env: Env): void {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = openSync(path, "wx");
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") throw new NotInstalledError(bridgeHome(env));
      if (code !== "EEXIST") throw error;
    }
    const holder = lockHolder(path);
    if (holder === "stale") {
      unlinkFile(path);
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `another t3-bridge command${holder === undefined ? "" : ` (process ${holder})`} is changing ${bridgeHome(env)}; ` +
          `try again when it has finished, or remove ${path} if no t3-bridge command is running`,
      );
    }
    sleep(Math.min(10 + attempt * 5, 100) + Math.floor(Math.random() * 10));
  }
}

/** The process id holding the lock, "stale" if that process no longer runs, or undefined if unknown yet. */
function lockHolder(path: string): number | "stale" | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined; // released meanwhile; the next attempt takes it
  }
  const pid = Number.parseInt(text, 10);
  if (Number.isInteger(pid) && pid > 0) return processRuns(pid) ? pid : "stale";
  try {
    return Date.now() - statSync(path).mtimeMs > LOCK_EMPTY_STALE_MS ? "stale" : undefined;
  } catch {
    return undefined;
  }
}

function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function releaseLock(path: string): void {
  try {
    if (Number.parseInt(readFileSync(path, "utf8"), 10) !== process.pid) return;
  } catch {
    return;
  }
  unlinkFile(path);
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function readConfig(env: Env = process.env): Config {
  if (!isInstalled(env)) throw new NotInstalledError(bridgeHome(env));
  const config = readJson(configPath(env)) as Config;
  if (typeof config !== "object" || config === null || typeof config.plugins !== "object" || config.plugins === null) {
    throw new Error(`${configPath(env)}: expected an object with "plugins"`);
  }
  return config;
}

export function writeConfig(config: Config, env: Env = process.env): void {
  writeJsonAtomic(configPath(env), config);
}

export function readLedger(env: Env = process.env): Ledger {
  if (!isInstalled(env)) throw new NotInstalledError(bridgeHome(env));
  if (!existsSync(ledgerPath(env))) return emptyLedger();
  const ledger = readJson(ledgerPath(env)) as Partial<Ledger>;
  const out: Ledger = {
    entries: Array.isArray(ledger.entries) ? ledger.entries : [],
    createdDirs: Array.isArray(ledger.createdDirs) ? ledger.createdDirs : [],
    createdFiles: Array.isArray(ledger.createdFiles) ? ledger.createdFiles : [],
  };
  if (Array.isArray(ledger.homeDirs)) out.homeDirs = ledger.homeDirs;
  return out;
}

export function writeLedger(ledger: Ledger, env: Env = process.env): void {
  writeJsonAtomic(ledgerPath(env), ledger);
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${path}: cannot read: ${(error as Error).message}`);
  }
}

/** Writes JSON to a temporary file next to `path`, then renames it over `path`. */
export function writeJsonAtomic(path: string, value: unknown): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temp, path);
}
