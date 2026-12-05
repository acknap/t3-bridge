import {
  appendFileSync,
  copyFileSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  readConfig,
  readLedger,
  removeHomeDirs,
  removeInstalledFiles,
  withLock,
  writeConfig,
  writeLedger,
  type Config,
  type Env,
  type HomeRemoval,
  type Ledger,
  type LedgerEntry,
  type PluginEntry,
} from "./home.ts";
import { ID_PATTERN, loadManifest, loadRecordedManifest, type Activation, type Manifest } from "./manifest.ts";
import { canonicalPath, pathExists, redirection, type Redirection } from "./paths.ts";
import { emptyRecord, own } from "./records.ts";
import { loadTargets, type Targets } from "./targets.ts";

export interface ApplyOptions {
  activation: Activation;
}

export interface Context {
  env: Env;
  targets: Targets;
  ledger: Ledger;
}

/** What enabling or disabling did, as lines for the user. */
export interface Report {
  notes: string[];
  warnings: string[];
}

export const beginMarker = (id: string) => `<!-- BEGIN t3-bridge:${id} -->`;
export const endMarker = (id: string) => `<!-- END t3-bridge:${id} -->`;

/** The marked block added to instruction files for a plugin with activation `always`. */
export function instructionBlock(manifest: Manifest, entrySkill: string): string {
  return [
    beginMarker(manifest.id),
    `At the start of every conversation, load the skill \`${entrySkill}\` and follow it.`,
    `It belongs to the plugin "${manifest.id}", which t3-bridge manages: run \`t3-bridge disable ${manifest.id}\` to remove this block.`,
    endMarker(manifest.id),
  ].join("\n");
}

/** What enabling adds: a skill folder copied into a skill folder, or a block appended to an instruction file. */
type Operation = { type: "skill"; name: string; source: string; folder: string } | { type: "block"; file: string; text: string };

/**
 * Copies the plugin's skills and adds its instruction blocks as its activation requires, into the
 * user-level targets, recording each addition in `ctx.ledger`. Checks every conflict before writing; if a
 * write fails, undoes what it added.
 */
export function applyPlugin(manifest: Manifest, options: ApplyOptions, ctx: Context): Report {
  const report: Report = { notes: [], warnings: [] };
  const entrySkill = requireEntrySkill(manifest, options.activation);
  const skillsDir = options.activation !== "manual" ? manifest.skills : undefined;
  const block = options.activation === "always" && entrySkill !== undefined ? instructionBlock(manifest, entrySkill) : undefined;
  const operations: Operation[] = [
    ...(skillsDir === undefined
      ? []
      : uniqueTargets(ctx.targets.skillFolders).flatMap((folder) =>
          manifest.skillNames.map((name): Operation => ({ type: "skill", name, source: join(skillsDir, name), folder })),
        )),
    ...(block === undefined ? [] : uniqueTargets(ctx.targets.instructionFiles).map((file): Operation => ({ type: "block", file, text: block }))),
  ];

  for (const operation of operations) checkConflict(manifest.id, operation, ctx.ledger);

  const added: Ledger = { entries: [], createdDirs: [], createdFiles: [] };
  try {
    for (const operation of operations) {
      if (operation.type === "skill") {
        added.entries.push(copySkill(manifest.id, operation.source, operation.folder, added));
        report.notes.push(`added skill ${operation.name} to ${operation.folder}`);
      } else {
        added.entries.push(appendBlock(manifest.id, operation.file, operation.text, added));
        report.notes.push(`added the ${manifest.id} block to ${operation.file}`);
      }
    }
  } catch (error) {
    const rollback: Report = { notes: [], warnings: [] };
    undo(added.entries, added, rollback);
    if (rollback.warnings.length > 0 && error instanceof Error) {
      error.message += `; undoing what enable added, ${rollback.warnings.join("; ")}`;
    }
    throw error;
  }
  ctx.ledger.entries.push(...added.entries);
  ctx.ledger.createdDirs.push(...added.createdDirs);
  ctx.ledger.createdFiles.push(...added.createdFiles);
  return report;
}

/** The entry skill required by the activation, or undefined when there is nothing to point at. */
function requireEntrySkill(manifest: Manifest, activation: Activation): string | undefined {
  if (manifest.skills === undefined || activation === "auto") return undefined;
  if (manifest.entrySkill === undefined) {
    throw new Error(`plugin "${manifest.id}": activation "${activation}" needs "entrySkill" in ${join(manifest.dir, "plugin.json")}`);
  }
  return manifest.entrySkill;
}

function checkConflict(id: string, operation: Operation, ledger: Ledger): void {
  if (operation.type === "skill") {
    const dest = join(operation.folder, operation.name);
    if (pathExists(dest)) {
      const owner = ledger.entries.find((entry) => entry.kind === "skill" && entry.path === dest)?.plugin;
      const by = owner === undefined ? "not added by t3-bridge" : `added by plugin "${owner}"`;
      throw new Error(`cannot enable "${id}": skill "${operation.name}" already exists in ${operation.folder} (${by})`);
    }
    return;
  }
  if (!pathExists(operation.file)) return;
  if (!statSync(operation.file).isFile()) {
    throw new Error(`cannot enable "${id}": ${operation.file} is not a regular file`);
  }
  if (readFileSync(operation.file).includes(beginMarker(id))) {
    throw new Error(`cannot enable "${id}": ${operation.file} already contains a t3-bridge block for "${id}"`);
  }
}

function copySkill(id: string, source: string, folder: string, added: Ledger): LedgerEntry {
  ensureDir(folder, added);
  const dest = join(folder, basename(source));
  const sha256 = emptyRecord<string>();
  const entry: Extract<LedgerEntry, { kind: "skill" }> = { plugin: id, kind: "skill", path: dest, files: [], dirs: [], sha256 };
  const walk = (from: string, rel: string) => {
    mkdirSync(join(dest, rel));
    entry.dirs.push(rel);
    for (const item of readdirSync(from).sort()) {
      const itemRel = rel === "" ? item : join(rel, item);
      const itemPath = join(from, item);
      if (statSync(itemPath).isDirectory()) walk(itemPath, itemRel);
      else {
        copyFileSync(itemPath, join(dest, itemRel), constants.COPYFILE_EXCL);
        entry.files.push(itemRel);
        sha256[itemRel] = fileHash(join(dest, itemRel));
      }
    }
  };
  try {
    walk(source, "");
  } catch (error) {
    if (entry.dirs.length > 0) undo([entry], added, { notes: [], warnings: [] });
    throw error;
  }
  return entry;
}

function appendBlock(id: string, file: string, block: string, added: Ledger): LedgerEntry {
  // Bytes, not text: the file may hold bytes that are not UTF-8, and removal must restore it exactly.
  let content = Buffer.alloc(0);
  if (pathExists(file)) {
    content = readFileSync(file);
  } else {
    ensureDir(dirname(file), added);
    writeFileSync(file, "", { flag: "wx" });
    added.createdFiles.push(file);
  }
  const separator = content.length === 0 ? "" : content[content.length - 1] === 0x0a ? "\n" : "\n\n";
  const text = `${separator}${block}\n`;
  appendFileSync(file, text);
  return { plugin: id, kind: "block", path: file, text };
}

/** Removes exactly what the ledger records for plugin `id`, newest first, and drops those records. */
export function removePlugin(id: string, ledger: Ledger): Report {
  const report: Report = { notes: [], warnings: [] };
  const mine = ledger.entries.filter((entry) => entry.plugin === id);
  ledger.entries = ledger.entries.filter((entry) => entry.plugin !== id);
  undo(mine, ledger, report);
  return report;
}

/**
 * Keeps an object that removal cannot or may not remove, naming it once per removal. Every object kept on
 * removal has its record dropped: removal never stops at one object, and never tries the same one again.
 */
class Keeper {
  private readonly named = new Set<string>();
  readonly report: Report;

  constructor(report: Report) {
    this.report = report;
  }

  keep(path: string, reason: string): void {
    if (this.named.has(path)) return;
    this.named.add(path);
    this.report.warnings.push(`kept ${path}: ${reason}`);
  }

  has(path: string): boolean {
    return this.named.has(path);
  }

  /** Runs one removal step; a file system error keeps that object, names it with the error, and removal goes on. */
  attempt(path: string, step: () => void, what = "it"): void {
    try {
      step();
    } catch (error) {
      if (!isFileSystemError(error)) throw error;
      this.keep(path, `t3-bridge could not remove ${what} (${error.message})`);
    }
  }
}

/**
 * Removes the given entries (newest first), then the created files and folders that became empty. Every
 * removal goes only through the path t3-bridge recorded (see redirection), and only to an object of the type
 * t3-bridge recorded there (see kindAt): anything else is kept and named once, and its record is dropped like
 * that of any other object kept on removal. No single object stops the removal of the others.
 */
function undo(entries: LedgerEntry[], ledger: Ledger, report: Report): void {
  const keeper = new Keeper(report);
  for (const entry of [...entries].reverse()) {
    if (entry.kind === "skill") removeSkill(entry, keeper);
    else keeper.attempt(entry.path, () => removeBlock(entry, keeper), `the ${entry.plugin} block from it`);
  }
  ledger.createdFiles = ledger.createdFiles.filter((file) => {
    const redirected = redirection(file);
    if (redirected !== undefined) {
      keeper.keep(file, redirectedText(redirected));
      return false;
    }
    const kind = kindAt(file);
    if (kind === undefined) return false;
    if (kind !== "file") {
      keeper.keep(file, `it is now ${kindName(kind)}, not the file t3-bridge created`);
      return false;
    }
    let removed = false;
    keeper.attempt(file, () => {
      if (statSync(file).size !== 0) return;
      unlinkSync(file);
      report.notes.push(`removed ${file}`);
      removed = true;
    });
    return !removed && !keeper.has(file);
  });
  ledger.createdDirs = [...ledger.createdDirs]
    .sort((a, b) => b.length - a.length)
    .filter((dir) => {
      const redirected = redirection(dir);
      if (redirected !== undefined) {
        keeper.keep(dir, redirectedText(redirected));
        return false;
      }
      const kind = kindAt(dir);
      if (kind === undefined) return false;
      if (kind !== "folder") {
        keeper.keep(dir, `it is now ${kindName(kind)}, not the folder t3-bridge created`);
        return false;
      }
      let removed = false;
      keeper.attempt(dir, () => {
        removed = removeEmptyDir(dir);
      });
      return !removed && !keeper.has(dir);
    })
    .reverse();
}

/** Why nothing is removed through a redirected path, for the user. */
function redirectedText({ at, to }: Redirection): string {
  return `${at} is now a symbolic link to ${to}, so t3-bridge removes nothing through it`;
}

/** What is at `path` itself (a symbolic link there is not followed), or undefined if nothing is. */
type Kind = "file" | "folder" | "symbolic link" | "named pipe" | "socket" | "device";

function kindAt(path: string): Kind | undefined {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
  if (stat.isFile()) return "file";
  if (stat.isDirectory()) return "folder";
  if (stat.isSymbolicLink()) return "symbolic link";
  if (stat.isFIFO()) return "named pipe";
  if (stat.isSocket()) return "socket";
  return "device";
}

function kindName(kind: Kind): string {
  return `a ${kind}`;
}

function removeSkill(entry: Extract<LedgerEntry, { kind: "skill" }>, keeper: Keeper): void {
  // Everything reached through a redirected path is kept; the kept part of the copy is named once: the
  // redirected folder if it is inside the copy, else the whole copy. An object of another type than
  // t3-bridge copied there is kept and named too, with everything below it.
  const redirected = (path: string): boolean => {
    const found = redirection(path);
    if (found === undefined) return false;
    const kept = found.at === entry.path || found.at.startsWith(entry.path + sep) ? found.at : entry.path;
    keeper.keep(kept, redirectedText(found));
    return true;
  };
  for (const file of entry.files) {
    const path = join(entry.path, file);
    if (redirected(path)) continue;
    keeper.attempt(path, () => {
      const kind = kindAt(path);
      if (kind === undefined) return;
      if (kind !== "file") {
        keeper.keep(path, `it is now ${kindName(kind)}, not the file t3-bridge copied`);
        return;
      }
      const recorded = own(entry.sha256, file);
      if (recorded !== undefined && fileHash(path) !== recorded) {
        keeper.keep(path, "it was changed after t3-bridge added it");
        return;
      }
      unlinkSync(path);
    });
  }
  const dirs = [...entry.dirs].sort((a, b) => b.split(sep).length - a.split(sep).length || b.length - a.length);
  let removed = true;
  for (const dir of dirs) {
    const path = join(entry.path, dir);
    let gone = false;
    if (!redirected(path)) {
      keeper.attempt(path, () => {
        const kind = kindAt(path);
        if (kind === undefined) gone = true;
        else if (kind !== "folder") keeper.keep(path, `it is now ${kindName(kind)}, not the folder t3-bridge copied`);
        else gone = removeEmptyDir(path);
      });
    }
    if (!gone && dir === "") removed = false;
  }
  if (removed) keeper.report.notes.push(`removed skill ${basename(entry.path)} from ${dirname(entry.path)}`);
  else keeper.keep(entry.path, "it holds files t3-bridge did not add or that changed since"); // unless named already
}

function fileHash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function removeBlock(entry: Extract<LedgerEntry, { kind: "block" }>, keeper: Keeper): void {
  const report = keeper.report;
  const redirected = redirection(entry.path);
  if (redirected !== undefined) {
    report.warnings.push(`kept the ${entry.plugin} block in ${entry.path}: ${redirectedText(redirected)}`);
    return;
  }
  const kind = kindAt(entry.path);
  if (kind === undefined) {
    report.warnings.push(`${entry.path} no longer exists; nothing to remove`);
    return;
  }
  if (kind !== "file") {
    keeper.keep(entry.path, `it is now ${kindName(kind)}, not the file t3-bridge added the ${entry.plugin} block to`);
    return;
  }
  const content = readFileSync(entry.path);
  const text = Buffer.from(entry.text, "utf8");
  const index = content.lastIndexOf(text);
  if (index < 0) {
    report.warnings.push(`the ${entry.plugin} block in ${entry.path} was changed or removed; left the file as it is`);
    return;
  }
  writeFileSync(entry.path, Buffer.concat([content.subarray(0, index), content.subarray(index + text.length)]));
  report.notes.push(`removed the ${entry.plugin} block from ${entry.path}`);
}

/** Removes `dir` if it is empty; returns true if it no longer exists. */
function removeEmptyDir(dir: string): boolean {
  try {
    rmdirSync(dir);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return true;
    if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOTDIR") return false;
    throw error;
  }
}

/** True for an error of the file system (it carries an errno code and a system call), as opposed to a bug. */
function isFileSystemError(error: unknown): error is NodeJS.ErrnoException {
  const errno = error as NodeJS.ErrnoException;
  return error instanceof Error && typeof errno.code === "string" && typeof errno.syscall === "string";
}

/** Creates `dir` and its missing parents, recording each folder it creates. */
function ensureDir(dir: string, added: Ledger): void {
  const missing: string[] = [];
  for (let current = dir; !pathExists(current); current = dirname(current)) {
    missing.unshift(current);
    if (dirname(current) === current) break;
  }
  for (const folder of missing) {
    mkdirSync(folder);
    added.createdDirs.push(folder);
  }
}

/**
 * The targets with each file or folder once, by file system identity: two names of one existing object
 * (symbolic or hard links, or another mount of it) count once, as do two paths to a destination that does
 * not exist yet whose deepest existing folder is one object. Keeps the canonical path of the first name.
 */
export function uniqueTargets(paths: string[]): string[] {
  const seen = new Map<string, string>();
  for (const path of paths) {
    const key = identityKey(path);
    if (!seen.has(key)) seen.set(key, canonicalPath(path));
  }
  return [...seen.values()];
}

/** Device and inode of `path`, or of its deepest existing folder followed by the missing names. */
function identityKey(path: string): string {
  const missing: string[] = [];
  for (let current = resolve(path); ; current = dirname(current)) {
    try {
      const stat = statSync(current);
      return [`${stat.dev}:${stat.ino}`, ...missing].join(sep);
    } catch {
      if (dirname(current) === current) return resolve(path);
      missing.unshift(basename(current));
    }
  }
}

// ---------------------------------------------------------------------------------------------------
// enable / disable: config.json and ledger.json around applyPlugin and removePlugin.

export interface EnableOptions {
  activation?: Activation;
}

/**
 * Loads the plugin for `enable <path-or-id>`: the folder at that path, or else the folder recorded for that
 * id, which must still hold the plugin with that id (see loadRecordedManifest).
 */
function loadPluginArg(arg: string, config: Config): Manifest {
  const asPath = resolve(arg);
  if (existsSync(join(asPath, "plugin.json"))) return loadManifest(asPath);
  const known = own(config.plugins, arg);
  if (ID_PATTERN.test(arg) && known !== undefined) return loadRecordedManifest(arg, known.dir);
  if (existsSync(asPath)) return loadManifest(asPath); // names the problem
  throw new Error(`"${arg}" is neither a plugin folder nor the id of a known plugin`);
}

/** Enables a plugin; holds the lock of t3-bridge's folder throughout. */
export function enablePlugin(arg: string, options: EnableOptions, env: Env = process.env): Report & { id: string } {
  return withLock(env, () => enableLocked(arg, options, env));
}

function enableLocked(arg: string, options: EnableOptions, env: Env): Report & { id: string } {
  const config = readConfig(env);
  const ledger = readLedger(env);
  const manifest = loadPluginArg(arg, config);
  const previous = own(config.plugins, manifest.id);
  if (previous?.enabled) {
    throw new Error(`plugin "${manifest.id}" is already enabled (from ${previous.dir}); disable it first`);
  }
  const override = options.activation ?? previous?.activation;
  const activation = override ?? manifest.activation;
  const targets = loadTargets(env);
  const report = applyPlugin(manifest, { activation }, { env, targets, ledger });

  const entry: PluginEntry = { dir: manifest.dir, version: manifest.version, enabled: true, applied: activation };
  if (override !== undefined) entry.activation = override;
  if (previous?.config !== undefined) entry.config = previous.config;
  config.plugins[manifest.id] = entry;
  writeLedger(ledger, env);
  writeConfig(config, env);
  return { ...report, id: manifest.id };
}

/** Disables a plugin; holds the lock of t3-bridge's folder throughout. */
export function disablePlugin(id: string, env: Env = process.env): Report {
  return withLock(env, () => disableLocked(id, env));
}

/**
 * Disables every enabled plugin (passing each report to `onDisabled`) and removes the files the installation
 * record says install created, holding the lock throughout so that no other command adds anything meanwhile.
 * Once the lock is released, removes the folders install created if they are empty. Returns what was left of
 * t3-bridge's folder (see removeHomeDirs).
 */
export function uninstallAll(onDisabled: (id: string, report: Report) => void, env: Env = process.env): HomeRemoval {
  const homeDirs = withLock(env, () => {
    const config = readConfig(env);
    for (const [id, entry] of Object.entries(config.plugins)) {
      if (entry.enabled) onDisabled(id, disableLocked(id, env));
    }
    return removeInstalledFiles(env);
  });
  return removeHomeDirs(homeDirs, env);
}

function disableLocked(id: string, env: Env): Report {
  const config = readConfig(env);
  const entry = own(config.plugins, id);
  if (entry === undefined || !entry.enabled) throw new Error(`plugin "${id}" is not enabled`);
  const ledger = readLedger(env);
  const report = removePlugin(id, ledger);
  entry.enabled = false;
  writeLedger(ledger, env);
  writeConfig(config, env);
  return report;
}
