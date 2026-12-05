import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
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
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Activation } from "./manifest.ts";
import { linkAt, type Redirection } from "./paths.ts";
import { toRecord } from "./records.ts";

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
  /** Values of the plugin's config options set by the user. */
  config?: Record<string, unknown>;
}

export interface Config {
  plugins: Record<string, PluginEntry>;
}

/**
 * Everything t3-bridge added outside its own folder, so that removal is exact.
 * - `skill`: a skill folder copied into a skill folder; `files` and `dirs` are relative to `path`;
 *   `sha256` holds the SHA-256 of each copied file, so that removal keeps files changed since; `source` is
 *   the plugin's skill folder it was copied from, so that a copy interrupted while writing a file is
 *   recognised (see removeSkill in activation.ts).
 * - `block`: `text` appended to the file at `path`.
 */
export type LedgerEntry =
  | {
      plugin: string;
      kind: "skill";
      path: string;
      files: string[];
      dirs: string[];
      sha256?: Record<string, string>;
      source?: string;
    }
  | { plugin: string; kind: "block"; path: string; text: string };

/**
 * An enable or disable that has started changing files outside t3-bridge's folder and not finished. It is
 * recorded, with every addition the operation makes, before the first such change, and cleared when the
 * operation has finished; if the process dies in between, the next command that takes the lock finishes or
 * undoes it (see recoverInterrupted in activation.ts).
 */
export interface Pending {
  action: "enable" | "disable";
  plugin: string;
}

export interface Ledger {
  entries: LedgerEntry[];
  /** Folders t3-bridge created; removed once empty. */
  createdDirs: string[];
  /** Files t3-bridge created empty before adding a block; removed once empty again. */
  createdFiles: string[];
  /** The installation record `install` wrote; without it, the folder holds no installation. */
  installation?: Installation;
  /** The operation that was interrupted, if any. */
  pending?: Pending;
}

/**
 * The record `install` writes into ledger.json, and the only evidence that t3-bridge is installed in its
 * folder and owns objects there:
 * - `files`: the files `install` created (config.json and ledger.json), which `uninstall` removes;
 * - `homeDirs`: the folders `install` created for t3-bridge's folder, outermost first (its missing parents,
 *   then the folder itself); empty if the folder existed before. `uninstall` removes exactly these, once empty.
 * The lock is t3-bridge's only while it holds a process id (see withLock); temporary files are removed only
 * by the command that created them. Nothing else in the folder is ever removed or replaced.
 */
export interface Installation {
  createdBy: typeof CREATED_BY;
  files: string[];
  homeDirs: string[];
}

const CREATED_BY = "t3-bridge install";
const INSTALL_FILES = ["config.json", "ledger.json"];

export class NotInstalledError extends Error {
  constructor(home: string) {
    const state = existsSync(home) && statSync(home).isDirectory() ? readdirSync(home).filter(isStateFile).sort() : [];
    super(
      state.length === 0
        ? `t3-bridge is not installed in ${home} (no installation record); run "t3-bridge install" first`
        : `t3-bridge is not installed in ${home}: it holds ${state.join(", ")}, but no installation record ` +
            `written by "t3-bridge install", so t3-bridge does not own ${state.length === 1 ? "it" : "them"} and changed nothing`,
    );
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

/** The installation record in ledger.json, or undefined if there is none (no file, or not written by install). */
export function installationRecord(env: Env = process.env): Installation | undefined {
  let ledger: unknown;
  try {
    ledger = JSON.parse(readFileSync(ledgerPath(env), "utf8"));
  } catch {
    return undefined;
  }
  const record = (ledger as { installation?: unknown } | null)?.installation as Partial<Installation> | undefined;
  if (typeof record !== "object" || record === null || record.createdBy !== CREATED_BY) return undefined;
  const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");
  if (!strings(record.files) || !record.files.every((name) => INSTALL_FILES.includes(name)) || !strings(record.homeDirs)) return undefined;
  return { createdBy: CREATED_BY, files: record.files, homeDirs: record.homeDirs };
}

/** True only if ledger.json holds the installation record that `install` wrote. */
export function isInstalled(env: Env = process.env): boolean {
  return installationRecord(env) !== undefined;
}

export function emptyLedger(): Ledger {
  return { entries: [], createdDirs: [], createdFiles: [] };
}

/**
 * The names t3-bridge uses in its folder: config.json, ledger.json, the lock, and their temporary files.
 * `install` refuses a folder that holds any of them without an installation record, because it cannot tell
 * who created them. Such a name alone is never evidence of ownership.
 */
export function isStateFile(name: string): boolean {
  return name === "config.json" || name === "ledger.json" || name === "lock" || /^(config|ledger)\.json\..+\.tmp$/.test(name);
}

/**
 * Creates t3-bridge's folder, config.json, and ledger.json holding the installation record. Returns false,
 * changing nothing, if the record shows t3-bridge is already installed. Fails, changing nothing, if the
 * folder holds an object with one of t3-bridge's names (see isStateFile) but no installation record: it is
 * not t3-bridge's, and neither install nor uninstall may replace or remove it.
 */
export function install(env: Env = process.env): boolean {
  if (isInstalled(env)) return false;
  const home = bridgeHome(env);
  const existing = existsSync(home) ? readdirSync(home).filter(isStateFile).sort() : [];
  if (existing.length > 0) {
    throw new Error(
      `cannot install: ${home} already holds ${existing.join(", ")}, which existed before install without an ` +
        `installation record, so t3-bridge did not create ${existing.length === 1 ? "it" : "them"} and will not ` +
        `replace or remove ${existing.length === 1 ? "it" : "them"}; nothing was changed. Move ` +
        `${existing.length === 1 ? "it" : "them"} out of ${home} and run install again`,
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
  // Each file is created only where nothing exists (never replacing an object that appeared meanwhile).
  // The record goes last: until it exists, the folder is not an installation and nothing in it is removed.
  writeJsonExclusive(configPath(env), { plugins: {} } satisfies Config);
  const installation: Installation = { createdBy: CREATED_BY, files: [...INSTALL_FILES], homeDirs };
  writeJsonExclusive(ledgerPath(env), { ...emptyLedger(), installation } satisfies Ledger);
  return true;
}

/** What `uninstall` left of t3-bridge's folder. */
export interface HomeRemoval {
  /** Names of entries left in the folder because t3-bridge did not create them. */
  left: string[];
  /** True if the folder is kept because it existed before `install`. */
  existedBefore: boolean;
  /** A folder `install` created that is now a symbolic link; it and every created folder below it are kept. */
  redirected?: Redirection;
}

/**
 * Removes the files the installation record says `install` created (ledger.json, which holds the record,
 * last). Call while holding the lock. Returns the folders install created, for removeHomeDirs once the lock
 * is released. Every other object in the folder stays.
 */
export function removeInstalledFiles(env: Env = process.env): string[] {
  const record = installationRecord(env);
  if (record === undefined) throw new NotInstalledError(bridgeHome(env));
  const home = bridgeHome(env);
  const files = [...record.files].sort((a, b) => Number(a === "ledger.json") - Number(b === "ledger.json"));
  for (const name of files) unlinkFile(join(home, name));
  return record.homeDirs;
}

/**
 * Removes, once empty, exactly the folders `install` created for t3-bridge's folder (innermost first). A
 * folder that existed before install, or that holds anything t3-bridge did not create, is kept. The folders
 * install created were real folders; if one is now a symbolic link, the path was redirected since, so that
 * folder and the created folders below it are kept and named, and nothing is removed through it.
 */
export function removeHomeDirs(homeDirs: string[], env: Env = process.env): HomeRemoval {
  const home = bridgeHome(env);
  if (!existsSync(home)) return { left: [], existedBefore: false };
  const left = readdirSync(home).sort();
  if (left.length > 0) return { left, existedBefore: false };
  if (!homeDirs.includes(home)) return { left: [], existedBefore: true };
  for (const dir of homeDirs) {
    const redirected = linkAt(dir);
    if (redirected !== undefined) return { left: [], existedBefore: false, redirected };
  }
  for (const dir of [...homeDirs].reverse()) {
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

/** The whole content of a lock t3-bridge writes: the process id of the command holding it. */
const LOCK_CONTENT = /^([1-9]\d*)\n$/;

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
    if (holder === "foreign") {
      throw new Error(
        `${path} is not a lock t3-bridge wrote (it does not hold just a process id), so t3-bridge will not remove ` +
          `or replace it; nothing was changed. Move it out of ${bridgeHome(env)} and try again`,
      );
    }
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

/**
 * The process id holding the lock; "stale" if it is a lock t3-bridge wrote whose process no longer runs;
 * "foreign" if it is not a lock t3-bridge wrote (not a regular file, other content, or still empty long
 * after a command would have written its process id); undefined if unknown yet.
 */
function lockHolder(path: string): number | "stale" | "foreign" | undefined {
  let text: string;
  try {
    if (!lstatSync(path).isFile()) return "foreign";
    text = readFileSync(path, "utf8");
  } catch {
    return undefined; // released meanwhile; the next attempt takes it
  }
  const match = LOCK_CONTENT.exec(text);
  if (match !== null) return processRuns(Number(match[1])) ? Number(match[1]) : "stale";
  if (text !== "") return "foreign";
  try {
    return Date.now() - statSync(path).mtimeMs > LOCK_EMPTY_STALE_MS ? "foreign" : undefined;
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
    if (readFileSync(path, "utf8") !== `${process.pid}\n`) return;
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
  // Keyed by plugin ids, which may name a prototype property such as "constructor".
  return { ...config, plugins: toRecord(config.plugins) };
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
  const installation = installationRecord(env);
  if (installation !== undefined) out.installation = installation; // kept on every rewrite of the ledger
  const pending = ledger.pending as Partial<Pending> | undefined;
  if (
    typeof pending === "object" &&
    pending !== null &&
    (pending.action === "enable" || pending.action === "disable") &&
    typeof pending.plugin === "string"
  ) {
    out.pending = { action: pending.action, plugin: pending.plugin };
  }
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

/**
 * Writes JSON to a new temporary file next to `path` (created only where nothing exists, with a name no
 * other object has), then renames it over `path`. Removes its temporary file if that fails.
 */
export function writeJsonAtomic(path: string, value: unknown): void {
  const temp = writeTemp(path, value);
  try {
    renameSync(temp, path);
  } catch (error) {
    unlinkFile(temp);
    throw error;
  }
}

/** Writes JSON to `path` only if nothing exists there (complete content or nothing), never replacing an object. */
function writeJsonExclusive(path: string, value: unknown): void {
  const temp = writeTemp(path, value);
  try {
    linkSync(temp, path);
  } finally {
    unlinkFile(temp);
  }
}

function writeTemp(path: string, value: unknown): string {
  const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
  return temp;
}
