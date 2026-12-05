import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  beginMarker,
  bridgeHome,
  endMarker,
  configPath,
  finishStaleUninstall,
  readConfig,
  readConfigIfUsable,
  readLedger,
  tearDown,
  withLock,
  writeConfig,
  writeLedger,
  type Blocked,
  type Cleanup,
  type Config,
  type Env,
  type HomeRemoval,
  type Ledger,
  type LedgerEntry,
  type Pending,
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
  /** The paths of the plugin being removed whose removal a file system error blocked in this attempt. */
  blocked?: Blocked[];
}

export { beginMarker, endMarker };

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

/** One change outside t3-bridge's folder, in the order enabling makes them. */
type Step =
  | { type: "dir"; path: string }
  | { type: "copy"; source: string; dest: string; sha256: string; mode: number }
  | { type: "file"; path: string }
  | { type: "append"; entry: BlockEntry };

/**
 * Everything enabling a plugin adds, worked out before any change: the ledger records (each skill copy with
 * the SHA-256 of every file it will hold, each block with its exact text), the folders and files it will
 * create, and the steps that make the changes.
 */
export interface Plan {
  entries: LedgerEntry[];
  createdDirs: string[];
  createdFiles: string[];
  steps: Step[];
  notes: string[];
}

/**
 * Works out what enabling the plugin adds to the user-level targets, as its activation requires. Checks every
 * conflict first and changes nothing. The plan is recorded in the ledger before applyPlan makes any change,
 * so that a process that dies part way leaves records of everything it may have added.
 */
export function planPlugin(manifest: Manifest, options: ApplyOptions, ctx: Context): Plan {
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

  const plan: Plan = { entries: [], createdDirs: [], createdFiles: [], steps: [], notes: [] };
  const planner = new Planner(plan);
  for (const operation of operations) {
    if (operation.type === "skill") {
      plan.entries.push(planner.skill(manifest.id, operation.source, operation.folder));
      plan.notes.push(`added skill ${operation.name} to ${operation.folder}`);
    } else {
      plan.entries.push(planner.block(manifest.id, operation.file, operation.text));
      plan.notes.push(`added the ${manifest.id} block to ${operation.file}`);
    }
  }
  return plan;
}

class Planner {
  private readonly plan: Plan;
  /** Folders the plan creates, so that two additions in one new folder create it once. */
  private readonly planned = new Set<string>();
  /** SHA-256 and mode of each source file read, so that a skill copied to several folders is read once here. */
  private readonly sources = new Map<string, { sha256: string; mode: number }>();

  constructor(plan: Plan) {
    this.plan = plan;
  }

  /** Plans the creation of `dir` and its missing parents, outermost first. */
  dir(dir: string): void {
    const missing: string[] = [];
    for (let current = dir; !pathExists(current) && !this.planned.has(current); current = dirname(current)) {
      missing.unshift(current);
      if (dirname(current) === current) break;
    }
    for (const folder of missing) {
      this.planned.add(folder);
      this.plan.createdDirs.push(folder);
      this.plan.steps.push({ type: "dir", path: folder });
    }
  }

  skill(id: string, source: string, folder: string): LedgerEntry {
    this.dir(folder);
    const dest = join(folder, basename(source));
    const sha256 = emptyRecord<string>();
    const entry: Extract<LedgerEntry, { kind: "skill" }> = { plugin: id, kind: "skill", path: dest, files: [], dirs: [], sha256, source };
    const walk = (from: string, rel: string) => {
      entry.dirs.push(rel);
      this.plan.steps.push({ type: "dir", path: join(dest, rel) });
      for (const item of readdirSync(from).sort()) {
        const itemRel = rel === "" ? item : join(rel, item);
        const itemPath = join(from, item);
        const stat = statSync(itemPath);
        if (stat.isDirectory()) walk(itemPath, itemRel);
        else {
          let known = this.sources.get(itemPath);
          if (known === undefined) {
            known = { sha256: bufferHash(readFileSync(itemPath)), mode: stat.mode & 0o7777 };
            this.sources.set(itemPath, known);
          }
          entry.files.push(itemRel);
          sha256[itemRel] = known.sha256;
          this.plan.steps.push({ type: "copy", source: itemPath, dest: join(dest, itemRel), ...known });
        }
      }
    };
    walk(source, "");
    return entry;
  }

  block(id: string, file: string, block: string): LedgerEntry {
    // Bytes, not text: the file may hold bytes that are not UTF-8, and removal must restore it exactly.
    let content = Buffer.alloc(0);
    if (pathExists(file)) {
      content = readFileSync(file);
    } else {
      this.dir(dirname(file));
      this.plan.createdFiles.push(file);
      this.plan.steps.push({ type: "file", path: file });
    }
    const entry: BlockEntry = { plugin: id, kind: "block", path: file, text: `${separatorFor(content)}${block}\n` };
    this.plan.steps.push({ type: "append", entry });
    return entry;
  }
}

/**
 * Makes the changes of a plan, in order. Each creation fails rather than replace an object that appeared meanwhile.
 * `save` writes the ledger: a block's record is brought up to date with the file before its append (see appendBlock).
 */
export function applyPlan(plan: Plan, save: () => void): void {
  for (const step of plan.steps) {
    switch (step.type) {
      case "dir":
        mkdirSync(step.path);
        break;
      case "copy": {
        // Exactly the bytes whose SHA-256 the ledger already records, so removal recognises the copy.
        const data = readFileSync(step.source);
        if (bufferHash(data) !== step.sha256) {
          throw new Error(`${step.source} changed while t3-bridge was enabling its plugin; try again`);
        }
        writeFileSync(step.dest, data, { flag: "wx", mode: step.mode });
        chmodSync(step.dest, step.mode);
        break;
      }
      case "file":
        writeFileSync(step.path, "", { flag: "wx" });
        break;
      case "append":
        appendBlock(step.entry, save);
        break;
    }
  }
}

// ---------------------------------------------------------------------------------------------------
// Instruction-file blocks: marker-based, idempotent edits (repair round 12, plan change, owner option c).
//
// t3-bridge never stores or rewrites the user's text. Its record of a block is the plugin, the file (its canonical
// path) and the exact text it appended: the separator it put before the block, then the block itself, from the BEGIN
// marker to the END marker and its newline. Every edit is worked out again from the file as it is now:
// - adding: the block is appended only if the file holds no block of that plugin; the record is brought up to date
//   with the separator the current file needs before the append;
// - removing: the plugin's block is found by its markers. If it is byte-identical to the recorded block, exactly those
//   bytes and the separator before them (if it is still there) are cut, in place; if it was changed, it is kept and
//   named; if it is gone, there is nothing left to do.
// Removal never joins two of the user's lines: when the cut would leave text right before and right after it, one
// newline of the separator stays. The cut is made in place (hard links keep sharing the file) and so that a process
// killed at any point leaves a file whose next removal gives the same result (see cutBlock).

type BlockEntry = Extract<LedgerEntry, { kind: "block" }>;

const LF = 0x0a;

/** The separator t3-bridge puts before a block it appends to `content`: none in an empty file, else a blank line. */
function separatorFor(content: Buffer): string {
  return content.length === 0 ? "" : content[content.length - 1] === LF ? "\n" : "\n\n";
}

/** A block record's separator and block (from the BEGIN marker on), as bytes. */
export function splitBlockText(entry: BlockEntry): { separator: Buffer; block: Buffer } {
  const text = Buffer.from(entry.text, "utf8");
  const at = text.indexOf(beginMarker(entry.plugin));
  return { separator: text.subarray(0, Math.max(at, 0)), block: text.subarray(Math.max(at, 0)) };
}

/**
 * Appends the block of `entry` to its instruction file, after the separator the file needs now, unless the file
 * already holds a block of that plugin. The record is brought up to date first (saved with `save`), so that the
 * ledger names the exact bytes before they are written.
 */
function appendBlock(entry: BlockEntry, save: () => void): void {
  const content = readFileSync(entry.path);
  if (content.includes(beginMarker(entry.plugin)) || content.includes(endMarker(entry.plugin))) {
    throw new Error(`cannot enable "${entry.plugin}": ${entry.path} already contains a t3-bridge block for "${entry.plugin}"`);
  }
  const text = separatorFor(content) + splitBlockText(entry).block.toString("utf8");
  if (text !== entry.text) {
    entry.text = text;
    save();
  }
  appendFileSync(entry.path, Buffer.from(text, "utf8")); // a Buffer: the interruption sweep sees its open and write
}

/** Where the recorded block of a plugin is in `content`, or why it cannot be removed. */
type Found =
  | { state: "absent" }
  | { state: "changed"; why: string }
  | { state: "present"; start: number; end: number; separator: Buffer; block: Buffer };

/**
 * Finds the block of `entry` in `content` by its markers. "present": the block is byte-identical to the record;
 * [start, end) is what to cut: the block, and before it the recorded separator if those bytes are still there (less
 * one newline when the cut would otherwise join two lines).
 */
function findBlock(content: Buffer, entry: BlockEntry): Found {
  const { separator, block } = splitBlockText(entry);
  const begin = Buffer.from(beginMarker(entry.plugin), "utf8");
  const at = content.indexOf(begin);
  if (at < 0) return content.includes(endMarker(entry.plugin)) ? { state: "changed", why: "was changed after t3-bridge added it" } : { state: "absent" };
  if (content.indexOf(begin, at + 1) >= 0) return { state: "changed", why: "appears more than once" };
  if (!content.subarray(at, at + block.length).equals(block)) return { state: "changed", why: "was changed after t3-bridge added it" };
  const end = at + block.length;
  let start = at;
  if (separator.length > 0 && at >= separator.length && content.subarray(at - separator.length, at).equals(separator)) {
    start -= separator.length;
    if (start > 0 && content[start - 1] !== LF && end < content.length && content[end] !== LF) start += 1;
  }
  return { state: "present", start, end, separator, block };
}

/**
 * Cuts [start, end) out of the file at `path`, whose content is `content`, in place. A cut that ends at the end of the
 * file is one truncation. Otherwise one write moves what follows the cut forward and puts the separator and the block
 * after it, and a truncation then drops them: a process killed between the two leaves the block, with its separator,
 * at the end of a file that is otherwise the result, and the next removal cuts exactly that.
 */
function cutBlock(path: string, content: Buffer, found: Extract<Found, { state: "present" }>): void {
  const fd = openSync(path, "r+");
  try {
    if (found.end < content.length) {
      const moved = Buffer.concat([content.subarray(found.end), found.separator, found.block]);
      for (let written = 0; written < moved.length; ) {
        written += writeSync(fd, moved, written, moved.length - written, found.start + written);
      }
    }
    ftruncateSync(fd, content.length - (found.end - found.start));
  } finally {
    closeSync(fd);
  }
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

/**
 * Removes exactly what the ledger records for plugin `id`, newest first. With `resuming`, the records are those of
 * an interrupted (or failed) enable or disable: an addition that is not there was never made, or was already
 * removed, and is not reported.
 *
 * The rule for records (repair round 11, lead decision option b): the record of work that is done (removed, or
 * found gone) or that removal may not do (content or type changed, or a redirected path: kept and named) is retired.
 * The record of work a file system error blocked is kept, trimmed to exactly that work, so that a retry can do it
 * and cannot act on a path that is already clean. `report.blocked` names the blocked paths of this plugin: its own
 * additions, and the created files and folders that hold them or that its earlier blocked attempt named (a blocked
 * created object unrelated to this plugin is named, and its record kept, but it is not this plugin's cleanup).
 * The caller records the plugin's pending cleanup with settleCleanup once its operation has ended.
 */
export function removePlugin(id: string, ledger: Ledger, resuming?: Pending["action"]): Report {
  const report: Report = { notes: [], warnings: [] };
  const mine = ledger.entries.filter((entry) => entry.plugin === id);
  const scope = [...mine.map((entry) => entry.path), ...(cleanupOf(ledger, id)?.blocked.map((item) => item.path) ?? [])];
  const keeper = new Keeper(report, resuming);
  // The records leave the ledger only when the caller writes it after the removal: a removal that is killed part way
  // leaves every record, and the next attempt works each one out again from what is there.
  const left = undo(mine, ledger, keeper);
  ledger.entries = ledger.entries.flatMap((entry) => {
    if (entry.plugin !== id) return [entry];
    const kept = left.get(entry);
    return kept === undefined ? [] : [kept];
  });
  report.blocked = [...keeper.blocked]
    .filter(([path, { created }]) => !created || scope.some((other) => related(other, path)))
    .map(([path, { error }]) => ({ path, error }));
  return report;
}

/** True if `a` and `b` are one path, or one of them lies inside the other. */
function related(a: string, b: string): boolean {
  return a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
}

/**
 * True if the ledger holds work of plugin `id`: records of its additions, or its pending cleanup. Only the ledger
 * says what t3-bridge added; whether config.json calls the plugin enabled grants or removes no authority to remove it.
 */
function hasRecords(ledger: Ledger, id: string): boolean {
  return cleanupOf(ledger, id) !== undefined || ledger.entries.some((entry) => entry.plugin === id);
}

/** The pending cleanup of plugin `id`, or undefined if it has none. */
function cleanupOf(ledger: Ledger, id: string): Cleanup | undefined {
  return (ledger.cleanup ?? []).find((record) => record.plugin === id);
}

/**
 * Records, once the removal operation of plugin `id` has ended, whether its cleanup is still pending: the paths
 * `blocked` names (their records stay in the ledger, the evidence a retry uses). With none, the plugin has no pending
 * cleanup any more.
 */
function settleCleanup(ledger: Ledger, id: string, blocked: Blocked[] = []): void {
  const all = new Map(blocked.map((item) => [item.path, item.error]));
  const others = (ledger.cleanup ?? []).filter((record) => record.plugin !== id);
  const mine = all.size === 0 ? [] : [{ plugin: id, blocked: [...all].map(([path, error]) => ({ path, error })) }];
  const next = [...others, ...mine];
  if (next.length > 0) ledger.cleanup = next;
  else delete ledger.cleanup;
}

/** The blocked paths of a pending cleanup, with their errors, for the user. */
export function blockedText(blocked: Blocked[]): string {
  return blocked.map((item) => `${item.path} (${item.error})`).join(", ");
}

/**
 * Keeps an object that removal cannot or may not remove, naming it once per removal. An object removal may not
 * remove (changed, or reached through a redirected path) is kept for good: its record is retired. An object a file
 * system error kept is blocked (see `blocked`): its record is kept for a retry. Removal never stops at one object.
 */
class Keeper {
  private readonly named = new Set<string>();
  /** The objects a file system error kept in this removal, with the error, and whether each is a created file or folder. */
  readonly blocked = new Map<string, { error: string; created: boolean }>();
  readonly report: Report;
  /** Removing the additions of an interrupted enable or disable: what is not there is not reported. */
  readonly resuming: Pending["action"] | undefined;

  constructor(report: Report, resuming?: Pending["action"]) {
    this.report = report;
    this.resuming = resuming;
  }

  keep(path: string, reason: string): void {
    if (this.named.has(path)) return;
    this.named.add(path);
    this.report.warnings.push(`kept ${path}: ${reason}`);
  }

  /** True if `path` was kept for good in this removal: named, and not because of a file system error. */
  keptForGood(path: string): boolean {
    return this.named.has(path) && !this.blocked.has(path);
  }

  /**
   * Runs one removal step on one object; a file system error on it (its type check, the walk over its parents,
   * or the removal itself) keeps that object, names it with the error, records it as blocked, and removal goes
   * on. Returns false if the step failed so. `created`: the object is a file or folder t3-bridge created.
   */
  attempt(path: string, step: () => void, what = "it", created = false): boolean {
    try {
      step();
      return true;
    } catch (error) {
      if (!isFileSystemError(error)) throw error;
      if (!this.blocked.has(path)) this.blocked.set(path, { error: error.message, created });
      this.keep(path, `t3-bridge could not remove ${what} (${error.message})`);
      return false;
    }
  }
}

/**
 * Removes the given entries (newest first), then the created files and folders that became empty. Every
 * removal goes only through the path t3-bridge recorded (see redirection), and only to an object of the type
 * t3-bridge recorded there (see kindAt): anything else is kept for good and named once, and its record is retired.
 * No single object stops the removal of the others. Returns, for each entry a file system error blocked in part or
 * whole, the record of exactly the blocked work (see removePlugin); a created file or folder a file system error
 * blocked keeps its record too.
 */
function undo(entries: LedgerEntry[], ledger: Ledger, keeper: Keeper): Map<LedgerEntry, LedgerEntry> {
  const report = keeper.report;
  const left = new Map<LedgerEntry, LedgerEntry>();
  for (const entry of [...entries].reverse()) {
    if (entry.kind === "skill") {
      const kept = removeSkill(entry, keeper);
      if (kept !== undefined) left.set(entry, kept);
      continue;
    }
    const done = keeper.attempt(entry.path, () => removeBlock(entry, keeper), `the ${entry.plugin} block from it`);
    if (!done) left.set(entry, entry);
  }
  sweepCreated(ledger, keeper);
  return left;
}

/**
 * Removes the files and folders t3-bridge created (ledger.createdFiles, ledger.createdDirs) that are empty again, each
 * only through the path recorded and only if it still has the type recorded. A file system error keeps the object and
 * its record (blocked). A created object that still holds something keeps its record, for the plugin that still uses
 * it; with `final` (uninstall, after every plugin's work), it is kept for good and named instead, and its record is
 * retired, unless it holds a path t3-bridge still has a record of (blocked work, which a retry needs).
 */
function sweepCreated(ledger: Ledger, keeper: Keeper, final = false): void {
  const report = keeper.report;
  const recorded = [...ledger.entries.map((entry) => entry.path), ...(ledger.cleanup ?? []).flatMap((record) => record.blocked.map((item) => item.path))];
  const holdsRecorded = (path: string) => [...recorded, ...keeper.blocked.keys()].some((other) => related(other, path));
  const settle = (path: string, done: boolean, holds: boolean, what: string): boolean => {
    if (!done) return true;
    if (!holds || keeper.keptForGood(path)) return false;
    if (!final || holdsRecorded(path)) return true;
    keeper.keep(path, `t3-bridge created it, but it holds ${what} t3-bridge did not add`);
    return false;
  };
  ledger.createdFiles = ledger.createdFiles.filter((file) => {
    let holds = false;
    const done = keeper.attempt(
      file,
      () => {
        const redirected = redirection(file);
        if (redirected !== undefined) return keeper.keep(file, redirectedText(redirected));
        const kind = kindAt(file);
        if (kind === undefined) return;
        if (kind !== "file") return keeper.keep(file, `it is now ${kindName(kind)}, not the file t3-bridge created`);
        if (statSync(file).size !== 0) {
          holds = true; // still holds blocks of other plugins, or content of the user
          return;
        }
        unlinkSync(file);
        report.notes.push(`removed ${file}`);
      },
      "it",
      true,
    );
    return settle(file, done, holds, "content");
  });
  ledger.createdDirs = [...ledger.createdDirs]
    .sort((a, b) => b.length - a.length)
    .filter((dir) => {
      let holds = false;
      const done = keeper.attempt(
        dir,
        () => {
          const redirected = redirection(dir);
          if (redirected !== undefined) return keeper.keep(dir, redirectedText(redirected));
          const kind = kindAt(dir);
          if (kind === undefined) return;
          if (kind !== "folder") return keeper.keep(dir, `it is now ${kindName(kind)}, not the folder t3-bridge created`);
          holds = !removeEmptyDir(dir);
        },
        "it",
        true,
      );
      return settle(dir, done, holds, "files");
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

type SkillEntry = Extract<LedgerEntry, { kind: "skill" }>;

/**
 * Removes one skill copy. Returns undefined if nothing of it is left to do, or else the record of exactly the
 * blocked work (see removePlugin): the files a file system error kept, and the folders that hold them or that a
 * file system error kept; the whole record if the copy itself cannot be reached.
 */
function removeSkill(entry: SkillEntry, keeper: Keeper): SkillEntry | undefined {
  // Everything reached through a redirected path is kept; the kept part of the copy is named once: the
  // redirected folder if it is inside the copy, else the whole copy. An object of another type than
  // t3-bridge copied there is kept and named too, with everything below it. A copy that cannot be reached
  // (a folder on the way to it cannot be read) is kept whole and named with the error.
  const redirected = (path: string): boolean => {
    const found = redirection(path);
    if (found === undefined) return false;
    const kept = found.at === entry.path || found.at.startsWith(entry.path + sep) ? found.at : entry.path;
    keeper.keep(kept, redirectedText(found));
    return true;
  };
  let existed = false;
  const reached = keeper.attempt(
    entry.path,
    () => {
      existed = kindAt(entry.path) !== undefined;
    },
    "the copied skill",
  );
  if (!reached) return entry;
  const leftFiles: string[] = [];
  for (const file of entry.files) {
    const path = join(entry.path, file);
    const done = keeper.attempt(path, () => {
      if (redirected(path)) return;
      const kind = kindAt(path);
      if (kind === undefined) return;
      if (kind !== "file") {
        keeper.keep(path, `it is now ${kindName(kind)}, not the file t3-bridge copied`);
        return;
      }
      const recorded = own(entry.sha256, file);
      if (recorded !== undefined && fileHash(path) !== recorded && !(keeper.resuming === "enable" && partlyWritten(path, entry, file, recorded))) {
        keeper.keep(path, "it was changed after t3-bridge added it");
        return;
      }
      unlinkSync(path);
    });
    if (!done) leftFiles.push(file);
  }
  const dirs = [...entry.dirs].sort((a, b) => b.split(sep).length - a.split(sep).length || b.length - a.length);
  const leftDirs: string[] = [];
  const inside = (rel: string, dir: string) => rel !== dir && (dir === "" || rel.startsWith(dir + sep));
  let removed = true;
  for (const dir of dirs) {
    const path = join(entry.path, dir);
    let gone = false;
    const done = keeper.attempt(path, () => {
      if (redirected(path)) return;
      const kind = kindAt(path);
      if (kind === undefined) gone = true;
      else if (kind !== "folder") keeper.keep(path, `it is now ${kindName(kind)}, not the folder t3-bridge copied`);
      else gone = removeEmptyDir(path);
    });
    // A folder is left to do if a file system error kept it, or it holds blocked work.
    if (!gone && (!done || leftFiles.some((file) => inside(file, dir)) || leftDirs.some((other) => inside(other, dir)))) leftDirs.push(dir);
    if (!gone && dir === "") removed = false;
  }
  if (removed) {
    if (existed || !keeper.resuming) keeper.report.notes.push(`removed skill ${basename(entry.path)} from ${dirname(entry.path)}`);
  } else if (!leftDirs.includes("")) {
    keeper.keep(entry.path, "it holds files t3-bridge did not add or that changed since"); // unless named already
  }
  if (leftFiles.length === 0 && leftDirs.length === 0) return undefined;
  const kept: SkillEntry = { ...entry, files: leftFiles, dirs: entry.dirs.filter((dir) => leftDirs.includes(dir)) };
  if (entry.sha256 !== undefined) {
    const sha256 = emptyRecord<string>();
    for (const file of leftFiles) {
      const hash = own(entry.sha256, file);
      if (hash !== undefined) sha256[file] = hash;
    }
    kept.sha256 = sha256;
  }
  return kept;
}

/**
 * True if the file at `path` is a copy that an interrupted or failed enable was writing (used only when
 * undoing one; only enable writes copies): its content is a strict prefix
 * (possibly empty) of the source file it was copied from, and that source still has the SHA-256 recorded for
 * the copy. Anything else is not recognised as t3-bridge's.
 */
function partlyWritten(path: string, entry: SkillEntry, file: string, recorded: string): boolean {
  if (entry.source === undefined) return false;
  let source: Buffer;
  try {
    source = readFileSync(join(entry.source, file));
  } catch {
    return false;
  }
  if (bufferHash(source) !== recorded) return false;
  const copy = readFileSync(path);
  return copy.length < source.length && source.subarray(0, copy.length).equals(copy);
}

function fileHash(path: string): string {
  return bufferHash(readFileSync(path));
}

function bufferHash(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Removes the block of `entry` from its instruction file, worked out from the file as it is now (see findBlock):
 * a block that is gone leaves nothing to do; a changed one is kept and named. A file system error goes to the
 * keeper, which keeps the record for a retry.
 */
function removeBlock(entry: BlockEntry, keeper: Keeper): void {
  const report = keeper.report;
  const redirected = redirection(entry.path);
  if (redirected !== undefined) {
    report.warnings.push(`kept the ${entry.plugin} block in ${entry.path}: ${redirectedText(redirected)}`);
    return;
  }
  const kind = kindAt(entry.path);
  if (kind === undefined) {
    if (!keeper.resuming) report.warnings.push(`${entry.path} no longer exists; nothing to remove`);
    return;
  }
  if (kind !== "file") {
    keeper.keep(entry.path, `it is now ${kindName(kind)}, not the file t3-bridge added the ${entry.plugin} block to`);
    return;
  }
  const content = readFileSync(entry.path);
  const found = findBlock(content, entry);
  if (found.state === "absent") {
    if (!keeper.resuming) report.notes.push(`the ${entry.plugin} block is no longer in ${entry.path}; nothing to remove`);
    return;
  }
  if (found.state === "changed") {
    keeper.keep(entry.path, `the ${entry.plugin} block in it ${found.why}, so t3-bridge left it as it is`);
    return;
  }
  cutBlock(entry.path, content, found);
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
  return withLock(env, () => {
    const recovered = recoverInterrupted(env);
    const report = enableLocked(arg, options, env);
    return { ...merge(recovered, report), id: report.id };
  });
}

/**
 * Records the plan with the operation marked pending before the first change outside t3-bridge's folder,
 * applies it, records the plugin as enabled (from then on, the enable has happened), and clears the mark.
 * A failure undoes what the plan added; a process that dies part way leaves the mark for recoverInterrupted.
 */
function enableLocked(arg: string, options: EnableOptions, env: Env): Report & { id: string } {
  const config = readConfig(env);
  const ledger = readLedger(env);
  const manifest = loadPluginArg(arg, config);
  const previous = own(config.plugins, manifest.id);
  if (previous?.enabled) {
    throw new Error(`plugin "${manifest.id}" is already enabled (from ${previous.dir}); disable it first`);
  }
  // A plugin whose earlier removal a file system error blocked is cleaned up first; while that is still blocked,
  // the enable is refused, so that its new additions never mix with the records of the old ones.
  let retried: Report = { notes: [], warnings: [] };
  if (hasRecords(ledger, manifest.id)) {
    retried = cleanUp(manifest.id, ledger, env);
    const left = cleanupOf(ledger, manifest.id);
    if (left !== undefined) {
      throw new Error(
        [
          ...retried.warnings,
          `cannot enable "${manifest.id}" yet: t3-bridge retried the cleanup of what it added before, and still could not remove ` +
            `${blockedText(left.blocked)}; make these paths readable and writable and run the command again`,
        ].join("; "),
      );
    }
    retried.notes.unshift(`finished the cleanup of what "${manifest.id}" added before`);
  }
  const override = options.activation ?? previous?.activation;
  const activation = override ?? manifest.activation;
  const targets = loadTargets(env);
  const plan = planPlugin(manifest, { activation }, { env, targets, ledger });

  ledger.entries.push(...plan.entries);
  ledger.createdDirs.push(...plan.createdDirs);
  ledger.createdFiles.push(...plan.createdFiles);
  ledger.pending = { action: "enable", plugin: manifest.id };
  writeLedger(ledger, env);
  try {
    applyPlan(plan, () => writeLedger(ledger, env));
    const entry: PluginEntry = { dir: manifest.dir, version: manifest.version, enabled: true, applied: activation };
    if (override !== undefined) entry.activation = override;
    if (previous?.config !== undefined) entry.config = previous.config;
    config.plugins[manifest.id] = entry;
    writeConfig(config, env);
  } catch (error) {
    const rollback = removePlugin(manifest.id, ledger, "enable");
    delete ledger.pending;
    settleCleanup(ledger, manifest.id, rollback.blocked);
    writeLedger(ledger, env);
    if (error instanceof Error) {
      if (rollback.warnings.length > 0) error.message += `; undoing what enable added, ${rollback.warnings.join("; ")}`;
      if (cleanupOf(ledger, manifest.id) !== undefined) {
        error.message += `; t3-bridge keeps its records of what it could not remove, and "t3-bridge disable ${manifest.id}" retries it`;
      }
    }
    throw error;
  }
  delete ledger.pending;
  writeLedger(ledger, env);
  return { notes: [...retried.notes, ...plan.notes], warnings: retried.warnings, id: manifest.id };
}

/**
 * What `disable` did: `retried` if the plugin was already disabled and its pending cleanup was retried; `cleanup`
 * holds the paths still blocked after this command (the command then fails), if any.
 */
export type DisableReport = Report & { retried?: boolean; cleanup?: Blocked[] };

/**
 * Disables a plugin, or retries the pending cleanup of a disabled one (see Cleanup); holds the lock of t3-bridge's
 * folder throughout.
 */
export function disablePlugin(id: string, env: Env = process.env): DisableReport {
  return withLock(env, () => {
    const recovered = recoverInterrupted(env);
    // An interrupted enable of `id` that was just undone, or an interrupted disable of it just finished, leaves
    // it disabled: that is what was asked.
    let report: DisableReport = recovered;
    if (recovered.recovered?.plugin !== id || own(readConfig(env).plugins, id)?.enabled === true) {
      const disabled = disableLocked(id, env);
      report = merge(recovered, disabled);
      if (disabled.retried) report.retried = true;
    }
    const left = cleanupOf(readLedger(env), id);
    return left === undefined ? report : { ...report, cleanup: left.blocked };
  });
}

/** Every plugin whose cleanup is pending (see Cleanup), for `list` and `install`. */
export function pendingCleanup(env: Env = process.env): Cleanup[] {
  return readLedger(env).cleanup ?? [];
}

/**
 * Removes everything t3-bridge added, then tears down t3-bridge's folder (see tearDown), holding the lock throughout
 * so that no other command adds anything meanwhile. The ledger is validated first (see readLedger): unusable
 * ownership evidence stops uninstall before any change. An interrupted enable or disable is finished or undone first
 * (its report goes to `onRecovered`). Then the recorded work of every plugin is done (each report goes to
 * `onDisabled`): the ledger alone says what t3-bridge added, and config.json, if it can be read, only says which
 * plugins to record as disabled. Then the created files and folders the ledger records are swept, also when no plugin
 * is left. While a file system error blocks any of it, t3-bridge stays installed with its records, for a retry; the
 * installation record goes last. An interrupted uninstall is finished: once its teardown has started, no plugin is
 * enabled, and the teardown is done again from the start. Returns what was left of t3-bridge's folder.
 */
export function uninstallAll(
  onDisabled: (id: string, report: Report) => void,
  env: Env = process.env,
  onRecovered: (report: Report) => void = () => {},
): HomeRemoval & { finished?: "install" | "uninstall" } {
  const stale = finishStaleUninstall(env);
  if (stale.length > 0) return { left: [], existedBefore: false, finished: stale.includes("remove") ? "uninstall" : "install" };
  return withLock(
    env,
    () => {
      // Validates the ledger before any change: unusable ownership evidence stops uninstall here (see readLedger).
      if (readLedger(env).installation?.uninstalling) {
        onRecovered({ notes: ["finishing the interrupted uninstall"], warnings: [] });
        return { ...tearDown(env), finished: "uninstall" };
      }
      const recovered = recoverInterrupted(env, { configOptional: true });
      if (recovered.recovered !== undefined || recovered.notes.length > 0 || recovered.warnings.length > 0) onRecovered(recovered);
      // The ledger's records are the only evidence of what t3-bridge added: every plugin they name is disabled, as is
      // every plugin config.json records as enabled. A missing or unreadable config.json does not mean nothing is enabled.
      const usable = readConfigIfUsable(env);
      if ("problem" in usable) {
        const missing = !existsSync(configPath(env));
        onRecovered({
          notes: missing ? [`${usable.problem}; removing what ledger.json records`] : [],
          warnings: missing ? [] : [`${usable.problem}; removing what ledger.json records`],
        });
      }
      const enabledIds = "config" in usable ? Object.entries(usable.config.plugins).filter(([, entry]) => entry.enabled).map(([id]) => id) : [];
      const before = readLedger(env);
      const recordedIds = [...before.entries.map((entry) => entry.plugin), ...(before.cleanup ?? []).map((record) => record.plugin)];
      for (const id of [...new Set([...enabledIds, ...recordedIds])]) {
        onDisabled(id, enabledIds.includes(id) ? disableLocked(id, env) : removeRecorded(id, env));
      }
      // Every plugin's recorded work was attempted. Then every file and folder the ledger records as created by
      // t3-bridge is swept, whether or not a plugin is left (an empty one is removed; one that holds the user's things
      // is kept and named, and its record retired).
      const ledger = readLedger(env);
      const swept: Report = { notes: [], warnings: [] };
      const keeper = new Keeper(swept);
      sweepCreated(ledger, keeper, true);
      writeLedger(ledger, env);
      if (swept.notes.length > 0 || swept.warnings.length > 0) onRecovered(swept);
      // While a file system error blocks any cleanup, t3-bridge stays installed and keeps its records, so that
      // uninstall (or disable) can retry it. The installation record goes last (see tearDown).
      const blocked = ledger.cleanup ?? [];
      const parts = blocked.map((record) => `${record.plugin}: ${blockedText(record.blocked)}`);
      const inPlugins = new Set(blocked.flatMap((record) => record.blocked.map((item) => item.path)));
      const created = [...keeper.blocked].filter(([path]) => !inPlugins.has(path)).map(([path, { error }]) => ({ path, error }));
      if (created.length > 0) parts.push(`created by t3-bridge: ${blockedText(created)}`);
      if (parts.length > 0) {
        throw new Error(
          `every plugin is disabled, but t3-bridge could not remove everything it added (${parts.join("; ")}), so it stays ` +
            `installed and keeps its records in ${bridgeHome(env)}; make these paths readable and writable and run "t3-bridge uninstall" again`,
        );
      }
      return tearDown(env);
    },
    { uninstalling: true },
  );
}

/**
 * Removes what the ledger records for a plugin that config.json does not record as enabled (it is missing, cannot
 * be read, or says otherwise), as a disable does: marked pending first, so that a killed removal is finished.
 */
function removeRecorded(id: string, env: Env): Report {
  return cleanUp(id, readLedger(env), env);
}

/**
 * Removes what `ledger` records for plugin `id`, which is not enabled (its pending cleanup, or records config.json
 * does not explain), as a disable does: marked pending first, so that a killed removal is finished; then records
 * whether its cleanup is still pending. Writes the ledger.
 */
function cleanUp(id: string, ledger: Ledger, env: Env): Report {
  ledger.pending = { action: "disable", plugin: id };
  writeLedger(ledger, env);
  const report = removePlugin(id, ledger);
  delete ledger.pending;
  settleCleanup(ledger, id, report.blocked);
  writeLedger(ledger, env);
  return report;
}

/**
 * Marks the disable pending, removes what the plugin added, records it as disabled, clears the mark, and records
 * whether its cleanup is still pending. For a disabled plugin whose cleanup is pending, retries that cleanup.
 */
function disableLocked(id: string, env: Env): Report & { retried?: boolean } {
  const config = readConfig(env);
  const entry = own(config.plugins, id);
  const ledger = readLedger(env);
  if (entry === undefined || !entry.enabled) {
    // config.json describes activation only: records the ledger holds for the plugin are removed whatever it says.
    if (!hasRecords(ledger, id)) throw new Error(`plugin "${id}" is not enabled`);
    return { ...cleanUp(id, ledger, env), retried: true };
  }
  ledger.pending = { action: "disable", plugin: id };
  writeLedger(ledger, env);
  const report = removePlugin(id, ledger);
  entry.enabled = false;
  writeConfig(config, env);
  delete ledger.pending;
  settleCleanup(ledger, id, report.blocked);
  writeLedger(ledger, env);
  return report;
}

/**
 * Finishes or undoes an enable or disable that a process died in (see Pending), holding the lock. An enable is
 * complete once config.json records the plugin as enabled; before that, everything its records name is
 * removed as on disable (only what t3-bridge added; changed or foreign content is kept and named). A disable
 * is finished: what is left of the plugin's additions is removed, and it is recorded as disabled.
 */
export function recoverInterrupted(env: Env, options: { configOptional?: boolean } = {}): Report & { recovered?: Pending } {
  const ledger = readLedger(env);
  const pending = ledger.pending;
  if (pending === undefined) return { notes: [], warnings: [] };
  // For uninstall, a missing or unreadable config.json records no enable: an enable is undone, a disable finished.
  const usable = options.configOptional ? readConfigIfUsable(env) : { config: readConfig(env) };
  const config = "config" in usable ? usable.config : undefined;
  const entry = config === undefined ? undefined : own(config.plugins, pending.plugin);
  let report: Report = { notes: [], warnings: [] };
  if (pending.action === "enable" && entry?.enabled === true) {
    report.notes.push(`the interrupted enable of "${pending.plugin}" had finished`);
  } else {
    const removal = removePlugin(pending.plugin, ledger, pending.action);
    if (pending.action === "disable" && entry?.enabled === true && config !== undefined) {
      entry.enabled = false;
      writeConfig(config, env);
    }
    const what = pending.action === "enable" ? `undid the interrupted enable of "${pending.plugin}"` : `finished the interrupted disable of "${pending.plugin}"`;
    report = merge({ notes: [what], warnings: [] }, removal);
    delete ledger.pending;
    settleCleanup(ledger, pending.plugin, removal.blocked);
    writeLedger(ledger, env);
    return { ...report, recovered: pending };
  }
  delete ledger.pending;
  writeLedger(ledger, env);
  return { ...report, recovered: pending };
}

/** What an interrupted operation left, for `list`: a line saying what the next command will do, or undefined. */
export function interruptedNote(env: Env = process.env): string | undefined {
  const pending = readLedger(env).pending;
  if (pending === undefined) return undefined;
  const enabled = own(readConfig(env).plugins, pending.plugin)?.enabled === true;
  if (pending.action === "enable") {
    return enabled
      ? undefined
      : `Interrupted: enabling "${pending.plugin}" did not finish; the next enable, disable or uninstall undoes what it added.`;
  }
  return `Interrupted: disabling "${pending.plugin}" did not finish; the next enable, disable or uninstall finishes it.`;
}

function merge(first: Report, second: Report): Report {
  return { notes: [...first.notes, ...second.notes], warnings: [...first.warnings, ...second.warnings] };
}
