import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ACTIVATIONS, ID_PATTERN, type Activation } from "./manifest.ts";
import { linkAt, type Redirection } from "./paths.ts";
import { emptyRecord, toRecord } from "./records.ts";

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
 * - `block`: `text` appended to the file at `path`: the separator t3-bridge put before the block (none, or a blank
 *   line), then the block from its BEGIN marker to its END marker and newline. Removal finds the block by its markers
 *   and cuts it only if it is byte-identical (see findBlock in activation.ts); the user's text is never recorded.
 */
export const beginMarker = (id: string) => `<!-- BEGIN t3-bridge:${id} -->`;
export const endMarker = (id: string) => `<!-- END t3-bridge:${id} -->`;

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

/** A path whose removal a file system error blocked, with that error. */
export interface Blocked {
  path: string;
  error: string;
}

/**
 * A plugin whose removal (a disable, an uninstall, or the undoing of a failed enable) is not finished because a file
 * system error blocked part of it: `blocked` names each blocked path with its error, as of the last attempt. The
 * plugin is disabled; the ledger keeps the ownership records of exactly the blocked work (the records of what was
 * removed are retired), so that `disable <id>`, `enable <id>` and `uninstall` retry it.
 */
export interface Cleanup {
  plugin: string;
  blocked: Blocked[];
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
  /** Plugins whose removal a file system error blocked, if any (see Cleanup). */
  cleanup?: Cleanup[];
}

/**
 * The record `install` writes into ledger.json, and the only evidence that t3-bridge is installed in its
 * folder and owns objects there:
 * - `files`: the files `install` created (config.json and ledger.json), which `uninstall` removes;
 * - `homeDirs`: the folders `install` created for t3-bridge's folder, outermost first (its missing parents,
 *   then the folder itself); empty if the folder existed before. `uninstall` removes exactly these, once empty.
 * - `uninstalling`: set by `uninstall` once every plugin is disabled, before it deletes anything a retry needs;
 *   from then on only `uninstall` runs, and it finishes the teardown.
 * The lock is t3-bridge's only while it holds a process id (see withLock). A temporary file is t3-bridge's if
 * it has the exact name t3-bridge generates and the content it writes (see isOwnTemp). Nothing else in the
 * folder is ever removed or replaced.
 */
export interface Installation {
  createdBy: typeof CREATED_BY;
  files: string[];
  homeDirs: string[];
  uninstalling?: true;
}

const CREATED_BY = "t3-bridge install";
const INSTALL_FILES = ["config.json", "ledger.json"];

/** A command other than uninstall, while an uninstall that was interrupted has not been finished. */
export class TeardownError extends Error {
  constructor(home: string, then = "") {
    super(`an uninstall of t3-bridge in ${home} was interrupted; run "t3-bridge uninstall" to finish it${then}`);
  }
}

export class NotInstalledError extends Error {
  constructor(home: string) {
    const state = existsSync(home) && statSync(home).isDirectory() ? readdirSync(home).filter(isStateFile).sort() : [];
    const ledger = state.includes("ledger.json")
      ? `its ledger.json holds no installation record written by "t3-bridge install" (it is empty, cannot be read, or holds something else)`
      : `it has no ledger.json, which holds the installation record "t3-bridge install" writes`;
    super(
      state.length === 0
        ? `t3-bridge is not installed in ${home} (no installation record); run "t3-bridge install" first`
        : `t3-bridge is not installed in ${home}: it holds ${state.join(", ")}, but ${ledger}, so t3-bridge does not own ` +
            `${state.length === 1 ? "it" : "them"} and changed nothing`,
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
  const out: Installation = { createdBy: CREATED_BY, files: record.files, homeDirs: record.homeDirs };
  if (record.uninstalling === true) out.uninstalling = true;
  return out;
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
  return name === "config.json" || name === "ledger.json" || name === "lock" || /^(config\.json|ledger\.json|lock)\..+\.tmp$/.test(name);
}

/** The exact name of a temporary file t3-bridge writes next to config.json, ledger.json or the lock. */
const TEMP_NAME = /^(config\.json|ledger\.json|lock)\.[1-9]\d*\.[0-9a-f]{12}\.tmp$/;

/**
 * True if `name` in t3-bridge's folder is a temporary file a t3-bridge command wrote and did not get to rename
 * or remove because it was killed: it has exactly the name t3-bridge generates (see writeTemp: the process id
 * and 12 random hexadecimal digits) and either no content yet (killed right after it was created) or the
 * content t3-bridge writes there: a process id for the lock; a configuration with "plugins" for config.json;
 * for ledger.json, a ledger holding the installation record `record` (any record install writes, if undefined).
 */
function isOwnTemp(home: string, name: string, record?: Installation): boolean {
  const match = TEMP_NAME.exec(name);
  if (match === null) return false;
  let text: string;
  try {
    if (!lstatSync(join(home, name)).isFile()) return false;
    text = readFileSync(join(home, name), "utf8");
  } catch {
    return false;
  }
  if (text === "") return true;
  if (match[1] === "lock") return LOCK_CONTENT.test(text);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof value !== "object" || value === null) return false;
  if (match[1] === "config.json") {
    const plugins = (value as { plugins?: unknown }).plugins;
    return typeof plugins === "object" && plugins !== null && !Array.isArray(plugins);
  }
  const installation = (value as { installation?: Partial<Installation> }).installation;
  if (typeof installation !== "object" || installation === null || installation.createdBy !== CREATED_BY) return false;
  return record === undefined || JSON.stringify(installation.homeDirs) === JSON.stringify(record.homeDirs);
}

/**
 * True if `name` is a staging record of an install: a temporary ledger (empty, or holding an installation record)
 * that an install killed before its installation record was in place left (see isOwnTemp).
 */
function isInstallTemp(home: string, name: string): boolean {
  return name.startsWith("ledger.json.") && isOwnTemp(home, name);
}

/**
 * Removes what an install that was killed before its installation record was in place left in the bridge home,
 * if that is all the t3-bridge state the folder holds: its temporary ledgers (see isInstallTemp). Returns true if it
 * removed any. Anything else with a state name means the folder is not t3-bridge's to change, and nothing is removed.
 */
function removeInstallTemps(home: string): boolean {
  let names: string[];
  try {
    names = readdirSync(home);
  } catch {
    return false;
  }
  const state = names.filter(isStateFile);
  if (state.length === 0 || !state.every((name) => isInstallTemp(home, name))) return false;
  for (const name of state) unlinkFile(join(home, name));
  return true;
}

/** Removes the temporary files t3-bridge commands that were killed left in its folder (see isOwnTemp). */
function removeOwnTemps(home: string, record?: Installation): void {
  let names: string[];
  try {
    names = readdirSync(home);
  } catch {
    return;
  }
  for (const name of names) if (isOwnTemp(home, name, record)) unlinkFile(join(home, name));
}

/** The prefix of a folder install or uninstall works in next to the folder it creates or removes. */
const STAGE = /^\.t3-bridge-(install|remove)-[0-9a-f]{12}-/;

function stageName(kind: "install" | "remove", of: string): string {
  return `.t3-bridge-${kind}-${randomBytes(6).toString("hex")}-${basename(of)}`;
}

/** The outermost missing folder on the way to `path` (or `path` itself if it exists or its parent does). */
function outermostMissing(path: string): string {
  let top = path;
  while (dirname(top) !== top && !existsSync(dirname(top))) top = dirname(top);
  return top;
}

/**
 * Removes the folders an install or uninstall that was killed left next to `bridgeHome`: install builds the
 * folders it creates under a generated name and renames them into place; uninstall renames them out of place
 * before it deletes them. Such a folder is t3-bridge's only if it has exactly such a name for the outermost
 * folder on the way to the bridge home and holds nothing but folders and t3-bridge's state files. Returns the
 * kinds of what it removed.
 */
function removeStaleStages(env: Env): ("install" | "remove")[] {
  const top = outermostMissing(bridgeHome(env));
  const parent = dirname(top);
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return [];
  }
  const removed: ("install" | "remove")[] = [];
  for (const name of names) {
    const match = STAGE.exec(name);
    if (match === null || name.slice(match[0].length) !== basename(top)) continue;
    const stage = join(parent, name);
    if (!onlyStateFiles(stage)) continue;
    removeTree(stage);
    removed.push(match[1] as "install" | "remove");
  }
  return removed;
}

/** True if `dir` is a folder that holds, at any depth, only folders and files with t3-bridge's state names. */
function onlyStateFiles(dir: string): boolean {
  try {
    if (!lstatSync(dir).isDirectory()) return false;
    return readdirSync(dir).every((name) => {
      const stat = lstatSync(join(dir, name));
      return stat.isDirectory() ? onlyStateFiles(join(dir, name)) : stat.isFile() && isStateFile(name);
    });
  } catch {
    return false;
  }
}

/** Deletes a folder that onlyStateFiles accepted (or that t3-bridge itself just renamed), deepest first. */
function removeTree(dir: string): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (lstatSync(path).isDirectory()) removeTree(path);
    else unlinkFile(path);
  }
  rmdirSync(dir);
}

/** What install did: created an installation, finished one that was interrupted, or found one. */
export interface InstallResult {
  result: "installed" | "finished" | "already";
  /** What install removed that a killed install or uninstall had left. */
  notes: string[];
}

/**
 * Creates t3-bridge's folder, config.json, and ledger.json holding the installation record. Changes nothing
 * if the record shows t3-bridge is already installed, except that it creates a config.json an interrupted install
 * did not get to write. Fails, changing nothing, if the folder holds an object with one of t3-bridge's names
 * (see isStateFile) but no installation record: it is not t3-bridge's, and neither install nor uninstall may
 * replace or remove it; and while an interrupted uninstall is not finished.
 *
 * Every step leaves state a repeated install (or uninstall) recognises. The installation record is written
 * first. Missing folders are built under a generated name next to the outermost of them, holding config.json
 * and ledger.json, and renamed into place in one step (see removeStaleStages for what a killed install leaves).
 */
export function install(env: Env = process.env): InstallResult {
  const home = bridgeHome(env);
  const record = installationRecord(env);
  if (record !== undefined) {
    if (record.uninstalling) throw new TeardownError(home, ", then install again; nothing was changed");
    if (existsSync(configPath(env))) return { result: "already", notes: [] };
    return withLock(env, () => {
      if (existsSync(configPath(env))) return { result: "already", notes: [] };
      writeJsonExclusive(configPath(env), { plugins: {} } satisfies Config);
      return { result: "finished", notes: [] };
    });
  }
  const notes = removeStaleStages(env).map((kind) => `removed what an interrupted ${kind === "install" ? "install" : "uninstall"} left next to ${home}`);
  if (!existsSync(home)) {
    installStaged(home);
    return { result: "installed", notes };
  }
  // A temporary ledger holding an installation record is what an install killed before its first rename left.
  const existing = readdirSync(home).filter(isStateFile).sort();
  const foreign = existing.filter((name) => !isInstallTemp(home, name));
  if (foreign.length > 0) {
    throw new Error(
      `cannot install: ${home} already holds ${foreign.join(", ")}, which existed before install without an ` +
        `installation record, so t3-bridge did not create ${foreign.length === 1 ? "it" : "them"} and will not ` +
        `replace or remove ${foreign.length === 1 ? "it" : "them"}; nothing was changed. Move ` +
        `${foreign.length === 1 ? "it" : "them"} out of ${home} and run install again`,
    );
  }
  for (const name of existing) unlinkFile(join(home, name));
  // The record goes first; a config.json that is missing after it is created by a repeated install.
  writeJsonExclusive(ledgerPath(env), { ...emptyLedger(), installation: { createdBy: CREATED_BY, files: [...INSTALL_FILES], homeDirs: [] } } satisfies Ledger);
  writeJsonExclusive(configPath(env), { plugins: {} } satisfies Config);
  return { result: "installed", notes };
}

/** Builds the missing folders up to `home`, with config.json and ledger.json, under a generated name, then renames them into place. */
function installStaged(home: string): void {
  const top = outermostMissing(home);
  const stage = join(dirname(top), stageName("install", top));
  const homeDirs: string[] = [];
  for (let dir = home; ; dir = dirname(dir)) {
    homeDirs.unshift(dir);
    if (dir === top) break;
  }
  mkdirSync(stage);
  try {
    const stagedHome = join(stage, relative(top, home));
    if (stagedHome !== stage) mkdirSync(stagedHome, { recursive: true });
    const installation: Installation = { createdBy: CREATED_BY, files: [...INSTALL_FILES], homeDirs };
    writeJsonExclusive(join(stagedHome, "ledger.json"), { ...emptyLedger(), installation } satisfies Ledger);
    writeJsonExclusive(join(stagedHome, "config.json"), { plugins: {} } satisfies Config);
    renameSync(stage, top);
  } catch (error) {
    // The staging folder belongs to this install only; a failed install clears it in the same step.
    try {
      removeTree(stage);
    } catch {
      // what is left is a staging folder removeStaleStages recognises
    }
    throw error;
  }
}

/** What `uninstall` left of t3-bridge's folder. */
export interface HomeRemoval {
  /** Names of entries left in the folder because t3-bridge did not create them. */
  left: string[];
  /** True if the folder is kept because it existed before `install`. */
  existedBefore: boolean;
  /** A folder `install` created that is now a symbolic link; it and every created folder below it are kept. */
  redirected?: Redirection;
  /** The folder `install` created, as recorded, if it is not the bridge home now: the bridge home is kept. */
  createdAs?: string;
}

/**
 * The final teardown of `uninstall`, once every plugin is disabled. Call while holding the lock. First marks the
 * installation record `uninstalling`, so that a killed teardown is finished by the next uninstall (and no other
 * command runs meanwhile). Then deletes config.json and the temporary files killed commands left, and last the
 * record itself with the folders install created: if they hold nothing else, the outermost of them is renamed
 * out of place in one step (with the record and the lock inside) and then deleted (see removeStaleStages for
 * what a killed uninstall leaves). Otherwise the lock is released and ledger.json deleted, and the folders are
 * kept: a folder that existed before install, or holds anything t3-bridge did not create, or is now a symbolic
 * link (named, with nothing removed through it).
 */
export function tearDown(env: Env = process.env): HomeRemoval {
  const ledger = readLedger(env);
  const record = ledger.installation;
  if (record === undefined) throw new NotInstalledError(bridgeHome(env));
  if (!record.uninstalling) {
    record.uninstalling = true;
    writeLedger(ledger, env);
  }
  const home = bridgeHome(env);
  if (record.files.includes("config.json")) unlinkFile(configPath(env));
  removeOwnTemps(home, record);

  const homeDirs = record.homeDirs;
  const left = readdirSync(home).filter((name) => name !== "ledger.json" && name !== "lock").sort();
  const redirected = homeDirs.map((dir) => linkAt(dir)).find((found) => found !== undefined);
  // The folder install created is this bridge home only if the recorded path names the same object now, whatever
  // path names the bridge home in this command (another name of a parent, `..` segments, a trailing slash).
  const created = homeDirs.at(-1);
  const isCreated = created !== undefined && sameObject(created, home);
  if (left.length === 0 && redirected === undefined && isCreated) {
    // The outermost created folder whose created folders down to the bridge home hold only the next one; walked
    // through the recorded paths, which name these folders consistently.
    let top = created;
    for (let i = homeDirs.length - 2; i >= 0; i--) {
      const dir = homeDirs[i]!;
      if (readdirSync(dir).join("/") !== basename(top)) break;
      top = dir;
    }
    const stage = join(dirname(top), stageName("remove", top));
    renameSync(top, stage);
    removeTree(stage);
    return { left: [], existedBefore: false };
  }
  releaseLock(lockPath(env));
  unlinkFile(ledgerPath(env));
  if (redirected !== undefined) return { left, existedBefore: false, redirected };
  if (created !== undefined && !isCreated) return { left, existedBefore: false, createdAs: created };
  return { left, existedBefore: left.length === 0 && homeDirs.length === 0 };
}

/** True if both paths name one existing object now (same device and inode, symbolic links followed). */
function sameObject(a: string, b: string): boolean {
  try {
    const first = statSync(a);
    const second = statSync(b);
    return first.dev === second.dev && first.ino === second.ino;
  } catch {
    return false;
  }
}

/**
 * Finishes an uninstall that was killed after it renamed the bridge home out of place, or removes what a killed
 * install left (see removeStaleStages and removeInstallTemps). Returns the kinds of what it removed; empty if there was nothing.
 */
export function finishStaleUninstall(env: Env = process.env): ("install" | "remove")[] {
  if (isInstalled(env)) return [];
  const removed = removeStaleStages(env);
  if (removeInstallTemps(bridgeHome(env))) removed.push("install");
  return removed;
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
export function withLock<T>(env: Env, fn: () => T, options: { uninstalling?: boolean } = {}): T {
  const before = installationRecord(env);
  if (before === undefined) throw new NotInstalledError(bridgeHome(env));
  if (before.uninstalling && !options.uninstalling) throw new TeardownError(bridgeHome(env));
  const path = lockPath(env);
  acquireLock(path, env);
  try {
    // Read again with the lock held: an uninstall may have started its teardown meanwhile.
    if (installationRecord(env)?.uninstalling && !options.uninstalling) throw new TeardownError(bridgeHome(env));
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
    // The lock appears with its whole content in one step (a link to a complete temporary file), so a command
    // killed while taking it leaves either no lock or a lock naming a process that no longer runs.
    let temp: string;
    try {
      temp = writeTemp(path, `${process.pid}\n`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new NotInstalledError(bridgeHome(env));
      throw error;
    }
    try {
      linkSync(temp, path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") throw new NotInstalledError(bridgeHome(env));
      if (code !== "EEXIST") throw error;
    } finally {
      unlinkFile(temp);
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
  const record = installationRecord(env);
  if (record === undefined) throw new NotInstalledError(bridgeHome(env));
  if (record.uninstalling) throw new TeardownError(bridgeHome(env));
  return validConfig(readJson(configPath(env)), configPath(env));
}

/**
 * config.json checked member by member: it describes which plugins are enabled and how, so a command that reads it
 * must not act on an entry it cannot read. A problem names the file and the field.
 */
function validConfig(value: unknown, path: string): Config {
  const fail = (field: string, problem: string): never => {
    throw new Error(`${path}: "${field}" ${problem}; t3-bridge changed nothing (fix or remove that entry, or run "t3-bridge uninstall")`);
  };
  if (!isObject(value)) throw new Error(`${path}: expected an object with "plugins"; t3-bridge changed nothing`);
  const plugins = (value as { plugins?: unknown }).plugins;
  if (!isObject(plugins)) fail("plugins", "must be an object that maps plugin ids to their entries");
  // Keyed by plugin ids, which may name a prototype property such as "constructor".
  const out = emptyRecord<PluginEntry>();
  for (const [id, entry] of Object.entries(plugins as Record<string, unknown>)) {
    const field = `plugins.${id}`;
    if (!isObject(entry)) fail(field, "must be an object");
    const fields = entry as Record<string, unknown>;
    if (typeof fields.enabled !== "boolean") fail(`${field}.enabled`, "must be true or false");
    if (typeof fields.dir !== "string") fail(`${field}.dir`, "must be the path of the plugin folder");
    if (typeof fields.version !== "string") fail(`${field}.version`, "must be a version string");
    if (!isActivation(fields.applied)) fail(`${field}.applied`, `must be one of ${ACTIVATIONS.join(", ")}`);
    if (fields.activation !== undefined && !isActivation(fields.activation)) fail(`${field}.activation`, `must be one of ${ACTIVATIONS.join(", ")}`);
    if (fields.config !== undefined && !isObject(fields.config)) fail(`${field}.config`, "must be an object");
    out[id] = entry as PluginEntry;
  }
  return { ...(value as object), plugins: out };
}

/** A JSON object (not null, not a list). */
function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isActivation(value: unknown): value is Activation {
  return typeof value === "string" && (ACTIVATIONS as readonly string[]).includes(value);
}

/**
 * config.json for a command that must not depend on it (uninstall, which removes what the ledger records): the
 * configuration, or why it cannot be used. A missing or unreadable config.json never means that nothing is enabled.
 */
export function readConfigIfUsable(env: Env = process.env): { config: Config } | { problem: string } {
  if (!existsSync(configPath(env))) return { problem: `${configPath(env)} is missing` };
  try {
    return { config: readConfig(env) };
  } catch (error) {
    if (error instanceof NotInstalledError || error instanceof TeardownError) throw error;
    return { problem: (error as Error).message };
  }
}

export function writeConfig(config: Config, env: Env = process.env): void {
  writeJsonAtomic(configPath(env), config);
}

/**
 * Ownership evidence in ledger.json that cannot be used: a collection or a member of it that is missing or of the
 * wrong shape. Every command that changes anything reads the ledger first and refuses, before any change.
 */
export class LedgerError extends Error {}

/**
 * The ledger, checked member by member before any command uses it. The ledger alone says what t3-bridge added, so a
 * command must not act on it, nor take a missing or misshapen part for "nothing recorded": a problem names the file
 * and the field, and the command changes nothing. A well-formed empty collection records nothing, so it authorises no
 * removal.
 */
export function readLedger(env: Env = process.env): Ledger {
  const installation = installationRecord(env);
  if (installation === undefined) throw new NotInstalledError(bridgeHome(env));
  const path = ledgerPath(env);
  const raw = readJson(path) as Record<string, unknown>;
  const check = new LedgerCheck(path);
  const out: Ledger = {
    entries: check.list(raw, "entries", (item, field) => check.entry(item, field)),
    createdDirs: check.list(raw, "createdDirs", (item, field) => check.absolute(item, field)),
    createdFiles: check.list(raw, "createdFiles", (item, field) => check.absolute(item, field)),
    installation, // kept on every rewrite of the ledger
  };
  if (raw.pending !== undefined) out.pending = check.pending(raw.pending, "pending");
  if (raw.cleanup !== undefined) {
    const cleanup = check.list(raw, "cleanup", (item, field) => check.cleanup(item, field));
    if (cleanup.length > 0) out.cleanup = cleanup;
  }
  for (const field of ["edits", "unfinished"]) {
    // Write records of the journal that repair round 12 removed. An empty list records nothing.
    const value = raw[field];
    if (value !== undefined && !(Array.isArray(value) && value.length === 0)) {
      check.fail(field, "holds a record of an unfinished instruction-file write from an earlier build of t3-bridge, which this build does not replay");
    }
  }
  return out;
}

/** Checks the members of a ledger read from `path`; each problem names the file and the field. */
class LedgerCheck {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  fail(field: string, problem: string): never {
    throw new LedgerError(
      `${this.path}: "${field}" ${problem}, so t3-bridge cannot tell from it what it added; it changed nothing. ` +
        `Restore that field of ledger.json; t3-bridge removes only what the ledger records`,
    );
  }

  list<T>(raw: Record<string, unknown>, field: string, item: (value: unknown, field: string) => T): T[] {
    const value = raw[field];
    if (value === undefined) this.fail(field, "is missing");
    if (!Array.isArray(value)) this.fail(field, "must be a list");
    return (value as unknown[]).map((member, index) => item(member, `${field}[${index}]`));
  }

  object(value: unknown, field: string): Record<string, unknown> {
    if (!isObject(value)) this.fail(field, "must be an object");
    return value as Record<string, unknown>;
  }

  string(value: unknown, field: string): string {
    if (typeof value !== "string") this.fail(field, "must be a string");
    return value as string;
  }

  absolute(value: unknown, field: string): string {
    if (typeof value !== "string" || !isAbsolute(value)) this.fail(field, "must be an absolute path");
    return value as string;
  }

  plugin(value: unknown, field: string): string {
    if (typeof value !== "string" || !ID_PATTERN.test(value)) this.fail(field, "must be a plugin id");
    return value as string;
  }

  /** A path inside a copied skill folder: relative, without "..", and (for a file) not empty. */
  relative(value: unknown, field: string, emptyAllowed: boolean): string {
    const ok = typeof value === "string" && !isAbsolute(value) && (emptyAllowed || value !== "") && !value.split(sep).includes("..");
    if (!ok) this.fail(field, "must be a path inside the copied skill folder");
    return value as string;
  }

  entry(value: unknown, field: string): LedgerEntry {
    const entry = this.object(value, field);
    const plugin = this.plugin(entry.plugin, `${field}.plugin`);
    const path = this.absolute(entry.path, `${field}.path`);
    if (entry.kind === "block") {
      const text = this.string(entry.text, `${field}.text`);
      const at = text.indexOf(beginMarker(plugin));
      const separator = at < 0 ? undefined : text.slice(0, at);
      if (separator === undefined || !["", "\n", "\n\n"].includes(separator) || !text.endsWith(`${endMarker(plugin)}\n`)) {
        this.fail(`${field}.text`, `must be the separator and the block of plugin "${plugin}", from its BEGIN marker to its END marker`);
      }
      return { plugin, kind: "block", path, text };
    }
    if (entry.kind !== "skill") this.fail(`${field}.kind`, 'must be "skill" or "block"');
    if (!Array.isArray(entry.files)) this.fail(`${field}.files`, "must be a list");
    if (!Array.isArray(entry.dirs)) this.fail(`${field}.dirs`, "must be a list");
    const files = (entry.files as unknown[]).map((file, index) => this.relative(file, `${field}.files[${index}]`, false));
    const dirs = (entry.dirs as unknown[]).map((dir, index) => this.relative(dir, `${field}.dirs[${index}]`, true));
    const skill: LedgerEntry = { plugin, kind: "skill", path, files, dirs };
    if (entry.sha256 !== undefined) {
      const hashes = this.object(entry.sha256, `${field}.sha256`);
      const sha256 = emptyRecord<string>();
      for (const [file, hash] of Object.entries(hashes)) sha256[file] = this.string(hash, `${field}.sha256.${file}`);
      skill.sha256 = sha256;
    }
    if (entry.source !== undefined) skill.source = this.absolute(entry.source, `${field}.source`);
    return skill;
  }

  pending(value: unknown, field: string): Pending {
    const pending = this.object(value, field);
    if (pending.action !== "enable" && pending.action !== "disable") this.fail(`${field}.action`, 'must be "enable" or "disable"');
    return { action: pending.action as Pending["action"], plugin: this.plugin(pending.plugin, `${field}.plugin`) };
  }

  cleanup(value: unknown, field: string): Cleanup {
    const record = this.object(value, field);
    const plugin = this.plugin(record.plugin, `${field}.plugin`);
    if (!Array.isArray(record.blocked)) this.fail(`${field}.blocked`, "must be a list");
    const blocked = (record.blocked as unknown[]).map((item, index) => {
      const entry = this.object(item, `${field}.blocked[${index}]`);
      return { path: this.absolute(entry.path, `${field}.blocked[${index}].path`), error: this.string(entry.error, `${field}.blocked[${index}].error`) };
    });
    return { plugin, blocked };
  }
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

/** Writes a new temporary file next to `path` (JSON of `value`, or the string itself) and returns its path. */
function writeTemp(path: string, value: unknown): string {
  const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
  } catch (error) {
    // A write that fails after creating the file clears it in the same step (the file is new and only ours).
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      try {
        unlinkFile(temp);
      } catch {
        // left with t3-bridge's generated name: a later uninstall or install recognises it (see isOwnTemp)
      }
    }
    throw error;
  }
  return temp;
}
