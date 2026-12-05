import {
  appendFileSync,
  chmodSync,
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
  bridgeHome,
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
  type Edit,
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

/** One change outside t3-bridge's folder, in the order enabling makes them. */
type Step =
  | { type: "dir"; path: string }
  | { type: "copy"; source: string; dest: string; sha256: string; mode: number }
  | { type: "file"; path: string }
  | { type: "append"; path: string; text: string };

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
    const separator = content.length === 0 ? "" : content[content.length - 1] === 0x0a ? "\n" : "\n\n";
    const text = `${separator}${block}\n`;
    this.plan.steps.push({ type: "append", path: file, text });
    return { plugin: id, kind: "block", path: file, text };
  }
}

/**
 * Writes an instruction file in place (so that every hard link to it keeps sharing it) in a way a killed process
 * cannot leave half done: the bytes it holds and the bytes it gets are recorded in the ledger first, and the
 * record is cleared once the write is done; the next command finishes a write it finds recorded (finishEdits).
 */
export interface Journal {
  /** Replaces the content `before` of the file at `path` with `after`; `after` extends `before` for an append. */
  write(path: string, before: Buffer, after: Buffer): void;
}

/**
 * The journal of `ledger`, which writes the ledger (with its records and pending mark as they are) to record an
 * edit. Every write belongs to the operation in progress (`ledger.pending`). A write that fails puts the file back
 * to the bytes it held before, if it changed them, and leaves its record for its operation to settle (see
 * endOperation): the record then states exactly what the file holds and what the write would have made of it.
 */
export function ledgerJournal(ledger: Ledger, env: Env): Journal {
  return {
    write(path, before, after) {
      const op = ledger.pending;
      if (op === undefined) throw new Error(`t3-bridge wrote ${path} outside an operation`); // a bug, not a file system error
      const edit: Edit = { path, before: before.toString("base64"), after: after.toString("base64"), op: { ...op } };
      ledger.edits = [...(ledger.edits ?? []), edit];
      writeLedger(ledger, env);
      try {
        if (isAddition(before, after)) appendFileSync(path, after.subarray(before.length));
        else writeFileSync(path, after);
      } catch (error) {
        if (error instanceof Error) edit.error = error.message;
        restoreBefore(path, before, after);
        throw error;
      }
      ledger.edits = ledger.edits.filter((other) => other !== edit);
      if (ledger.edits.length === 0) delete ledger.edits;
      writeLedger(ledger, env);
    },
  };
}

/** True if the write from `before` to `after` only appends (enable's block), not a rewrite (a removal). */
function isAddition(before: Buffer, after: Buffer): boolean {
  return after.length > before.length && after.subarray(0, before.length).equals(before);
}

/**
 * Puts back the bytes `before` into a file whose write to `after` failed or was not finished, if the file holds
 * what such a write can leave (`after`, or a part of it from the start). "restored": the file holds `before`;
 * "changed": it holds anything else, or is gone, and is left as it is; "failed": it cannot be read or written now.
 */
function restoreBefore(path: string, before: Buffer, after: Buffer): "restored" | "changed" | "failed" {
  let current: Buffer;
  try {
    current = readFileSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "changed" : "failed";
  }
  if (current.equals(before)) return "restored";
  if (current.length > after.length || !after.subarray(0, current.length).equals(current)) return "changed";
  try {
    writeFileSync(path, before);
    return "restored";
  } catch {
    return "failed";
  }
}

const sameOp = (a: Pending, b: Pending) => a.action === b.action && a.plugin === b.plugin;

/** True if write records of `op` may be replayed: it is the operation in progress, or a removal left unfinished. */
function inProgress(ledger: Ledger, op: Pending): boolean {
  return (ledger.pending !== undefined && sameOp(ledger.pending, op)) || (ledger.unfinished ?? []).some((other) => sameOp(other, op));
}

/**
 * The rule for write records (Class P): every record belongs to one operation (`Edit.op`). When the operation
 * in progress ends, its records are settled in the same step that clears its pending mark:
 * - an addition (enable's append) is left only by a failed enable, which is being rolled back: the file is put back
 *   to the bytes it held before and the record cleared; if the file cannot be put back, the enable stays in progress
 *   (its pending mark stays) and the next command finishes undoing it;
 * - a removal (a rewrite that takes a block out) not done because of a file system error stays recorded, and its
 *   operation is recorded as unfinished, so that it is still in progress and the next command finishes the write.
 * Recovery (finishEdits) replays only records of an operation in progress (see inProgress). Returns warnings.
 */
function endOperation(ledger: Ledger): string[] {
  const op = ledger.pending;
  const warnings: string[] = [];
  if (op === undefined) return warnings;
  let stays = false;
  let removalLeft = false;
  const kept: Edit[] = [];
  for (const edit of ledger.edits ?? []) {
    if (!sameOp(edit.op, op)) {
      kept.push(edit);
      continue;
    }
    const before = Buffer.from(edit.before, "base64");
    const after = Buffer.from(edit.after, "base64");
    if (!isAddition(before, after)) {
      kept.push(edit);
      removalLeft = true;
      continue;
    }
    const restored = restoreBefore(edit.path, before, after);
    if (restored === "failed") {
      kept.push(edit); // cannot be put back now: the enable stays in progress
      stays = true;
    } else if (restored === "changed") {
      warnings.push(`kept ${edit.path}: it changed while t3-bridge was writing it, so t3-bridge left it as it is`);
    }
  }
  if (kept.length > 0) ledger.edits = kept;
  else delete ledger.edits;
  if (stays) return warnings;
  if (removalLeft && !inProgress({ ...ledger, pending: undefined }, op)) ledger.unfinished = [...(ledger.unfinished ?? []), { ...op }];
  delete ledger.pending;
  return warnings;
}

/**
 * Finishes the instruction-file writes a killed command recorded (see Journal): a file that holds the bytes it
 * held before, or a part of the new bytes from the start (it was truncated, or written in part), gets the new
 * bytes, so every byte outside t3-bridge's block is as the user left it. A file that holds anything else was
 * changed since, and is left as it is and named. A write that fails with a file system error stays recorded and
 * is named, so that a later command finishes it.
 */
function finishEdits(ledger: Ledger, keeper: Keeper): void {
  const unfinished: Edit[] = [];
  for (const edit of ledger.edits ?? []) {
    if (!inProgress(ledger, edit.op)) {
      // Its operation is over, so the record is not replayed (see endOperation); the file is left as it is.
      keeper.report.warnings.push(`dropped t3-bridge's record of a write of ${edit.path} that no operation in progress owns; left the file as it is`);
      continue;
    }
    const before = Buffer.from(edit.before, "base64");
    const after = Buffer.from(edit.after, "base64");
    const done = keeper.attempt(
      edit.path,
      () => {
        const redirected = redirection(edit.path);
        if (redirected !== undefined) return keeper.keep(edit.path, redirectedText(redirected));
        const kind = kindAt(edit.path);
        if (kind !== "file") {
          return keeper.keep(edit.path, `t3-bridge's write of it was interrupted, and it is now ${kind === undefined ? "gone" : kindName(kind)}`);
        }
        const current = readFileSync(edit.path);
        if (current.equals(after)) return;
        const partOfAfter = current.length < after.length && after.subarray(0, current.length).equals(current);
        if (!current.equals(before) && !partOfAfter) {
          return keeper.keep(edit.path, "it changed after t3-bridge's write of it was interrupted, so t3-bridge left it as it is");
        }
        writeFileSync(edit.path, after);
        keeper.report.notes.push(`finished t3-bridge's interrupted write of ${edit.path}`);
      },
      "its interrupted write",
    );
    if (!done) {
      const blocked = keeper.blocked.get(edit.path);
      if (blocked !== undefined) edit.error = blocked.error;
      unfinished.push(edit);
    }
  }
  if (unfinished.length > 0) ledger.edits = unfinished;
  else delete ledger.edits;
  // A removal left unfinished whose writes are all done is over.
  const open = (ledger.unfinished ?? []).filter((op) => unfinished.some((edit) => sameOp(edit.op, op)));
  if (open.length > 0) ledger.unfinished = open;
  else delete ledger.unfinished;
}

/** Makes the changes of a plan, in order. Each creation fails rather than replace an object that appeared meanwhile. */
export function applyPlan(plan: Plan, journal: Journal): void {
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
      case "append": {
        const before = readFileSync(step.path);
        journal.write(step.path, before, Buffer.concat([before, Buffer.from(step.text, "utf8")]));
        break;
      }
    }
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
export function removePlugin(id: string, ledger: Ledger, journal: Journal, resuming?: Pending["action"]): Report {
  const report: Report = { notes: [], warnings: [] };
  const mine = ledger.entries.filter((entry) => entry.plugin === id);
  const scope = [...mine.map((entry) => entry.path), ...(cleanupOf(ledger, id)?.blocked.map((item) => item.path) ?? [])];
  const keeper = new Keeper(report, resuming);
  // The records stay in the ledger while removal runs: a journal write saves the ledger, and a removal that is
  // killed part way must leave the records of what is left.
  const left = undo(mine, ledger, keeper, journal);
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

/** The pending cleanup of plugin `id`, or undefined if it has none. */
function cleanupOf(ledger: Ledger, id: string): Cleanup | undefined {
  return (ledger.cleanup ?? []).find((record) => record.plugin === id);
}

/**
 * Records, once the removal operation of plugin `id` has ended (see endOperation), whether its cleanup is still
 * pending: the paths `blocked` names, plus every write of an instruction file its removal could not finish (that
 * write record is the evidence a retry uses). With none, the plugin has no pending cleanup any more.
 */
function settleCleanup(ledger: Ledger, id: string, blocked: Blocked[] = []): void {
  const all = new Map(blocked.map((item) => [item.path, item.error]));
  for (const edit of ledger.edits ?? []) {
    if (edit.op.plugin !== id || isAddition(Buffer.from(edit.before, "base64"), Buffer.from(edit.after, "base64"))) continue;
    if (!all.has(edit.path)) all.set(edit.path, edit.error ?? "t3-bridge could not finish its write of it");
  }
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
 * blocked keeps its record too. A block whose rewrite failed is recorded by its write record (see Journal) instead.
 */
function undo(entries: LedgerEntry[], ledger: Ledger, keeper: Keeper, journal: Journal): Map<LedgerEntry, LedgerEntry> {
  const report = keeper.report;
  const left = new Map<LedgerEntry, LedgerEntry>();
  for (const entry of [...entries].reverse()) {
    if (entry.kind === "skill") {
      const kept = removeSkill(entry, keeper);
      if (kept !== undefined) left.set(entry, kept);
      continue;
    }
    const recorded = new Set(ledger.edits ?? []);
    const done = keeper.attempt(entry.path, () => removeBlock(entry, keeper, journal), `the ${entry.plugin} block from it`);
    const journaled = (ledger.edits ?? []).some((edit) => !recorded.has(edit) && edit.path === entry.path);
    if (!done && !journaled) left.set(entry, entry);
  }
  ledger.createdFiles = ledger.createdFiles.filter((file) => {
    let keepRecord = false;
    const done = keeper.attempt(
      file,
      () => {
        const redirected = redirection(file);
        if (redirected !== undefined) return keeper.keep(file, redirectedText(redirected));
        const kind = kindAt(file);
        if (kind === undefined) return;
        if (kind !== "file") return keeper.keep(file, `it is now ${kindName(kind)}, not the file t3-bridge created`);
        if (statSync(file).size !== 0) {
          keepRecord = true; // still holds blocks of other plugins, or content of the user
          return;
        }
        unlinkSync(file);
        report.notes.push(`removed ${file}`);
      },
      "it",
      true,
    );
    return !done || (keepRecord && !keeper.keptForGood(file));
  });
  ledger.createdDirs = [...ledger.createdDirs]
    .sort((a, b) => b.length - a.length)
    .filter((dir) => {
      let keepRecord = false;
      const done = keeper.attempt(
        dir,
        () => {
          const redirected = redirection(dir);
          if (redirected !== undefined) return keeper.keep(dir, redirectedText(redirected));
          const kind = kindAt(dir);
          if (kind === undefined) return;
          if (kind !== "folder") return keeper.keep(dir, `it is now ${kindName(kind)}, not the folder t3-bridge created`);
          keepRecord = !removeEmptyDir(dir);
        },
        "it",
        true,
      );
      return !done || (keepRecord && !keeper.keptForGood(dir));
    })
    .reverse();
  return left;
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

function removeBlock(entry: Extract<LedgerEntry, { kind: "block" }>, keeper: Keeper, journal: Journal): void {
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
  const text = Buffer.from(entry.text, "utf8");
  const index = content.lastIndexOf(text);
  if (index < 0) {
    if (!keeper.resuming) report.warnings.push(`the ${entry.plugin} block in ${entry.path} was changed or removed; left the file as it is`);
    return;
  }
  journal.write(entry.path, content, Buffer.concat([content.subarray(0, index), content.subarray(index + text.length)]));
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
  if (cleanupOf(ledger, manifest.id) !== undefined) {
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
  const journal = ledgerJournal(ledger, env);
  try {
    applyPlan(plan, journal);
    const entry: PluginEntry = { dir: manifest.dir, version: manifest.version, enabled: true, applied: activation };
    if (override !== undefined) entry.activation = override;
    if (previous?.config !== undefined) entry.config = previous.config;
    config.plugins[manifest.id] = entry;
    writeConfig(config, env);
  } catch (error) {
    const rollback = removePlugin(manifest.id, ledger, journal, "enable");
    rollback.warnings.push(...endOperation(ledger));
    settleCleanup(ledger, manifest.id, rollback.blocked);
    writeLedger(ledger, env);
    if (error instanceof Error) {
      if (rollback.warnings.length > 0) error.message += `; undoing what enable added, ${rollback.warnings.join("; ")}`;
      if (ledger.pending !== undefined) error.message += `; the next enable, disable or uninstall finishes undoing it`;
      else if (cleanupOf(ledger, manifest.id) !== undefined) {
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
 * Disables every enabled plugin (passing each report to `onDisabled`), then tears down t3-bridge's folder (see
 * tearDown), holding the lock throughout so that no other command adds anything meanwhile. An interrupted
 * enable, disable or instruction-file write is finished or undone first (its report goes to `onRecovered`).
 * An interrupted uninstall is finished: once its teardown has started, no plugin is enabled, and the teardown is
 * done again from the start. Returns what was left of t3-bridge's folder.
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
      const ledger = readLedger(env);
      if (ledger.installation?.uninstalling) {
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
      // Every plugin was attempted. While a file system error blocks any cleanup, t3-bridge stays installed and keeps
      // its records, so that uninstall (or disable) can retry it.
      const after = readLedger(env);
      const unfinished = after.edits;
      const blocked = after.cleanup ?? [];
      if (unfinished !== undefined || blocked.length > 0) {
        const parts: string[] = [];
        if (unfinished !== undefined) {
          parts.push(
            `t3-bridge could not finish its interrupted write of ${unfinished.map((edit) => edit.path).join(", ")}, ` +
              `whose content it keeps in ${bridgeHome(env)}; make ${unfinished.length === 1 ? "it" : "them"} writable and run uninstall again`,
          );
        }
        if (blocked.length > 0) {
          parts.push(
            `t3-bridge could not remove everything it added (${blocked.map((record) => `${record.plugin}: ${blockedText(record.blocked)}`).join("; ")}), ` +
              `so it stays installed and keeps its records in ${bridgeHome(env)}; make these paths readable and writable and run "t3-bridge uninstall" again`,
          );
        }
        throw new Error(`every plugin is disabled, but ${parts.join("; ")}`);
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
  const report = removePlugin(id, ledger, ledgerJournal(ledger, env));
  report.warnings.push(...endOperation(ledger));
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
    if (cleanupOf(ledger, id) === undefined) throw new Error(`plugin "${id}" is not enabled`);
    return { ...cleanUp(id, ledger, env), retried: true };
  }
  ledger.pending = { action: "disable", plugin: id };
  writeLedger(ledger, env);
  const report = removePlugin(id, ledger, ledgerJournal(ledger, env));
  entry.enabled = false;
  writeConfig(config, env);
  report.warnings.push(...endOperation(ledger));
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
  // First every instruction-file write that was cut short, so that the files hold whole content again.
  const edited: Report = { notes: [], warnings: [] };
  if (ledger.edits !== undefined) {
    finishEdits(ledger, new Keeper(edited));
    writeLedger(ledger, env);
  }
  const pending = ledger.pending;
  if (pending === undefined) return edited;
  // An enable whose own write cannot be finished stays in progress: undoing it now would leave that record to a
  // later command after the enable is over. Nothing else is changed until the write can be finished.
  const stuck = pending.action === "enable" ? (ledger.edits ?? []).filter((edit) => sameOp(edit.op, pending)) : [];
  if (stuck.length > 0) {
    throw new Error(
      [
        ...edited.warnings,
        `t3-bridge could not finish its interrupted write of ${stuck.map((edit) => edit.path).join(", ")} while undoing the ` +
          `interrupted enable of "${pending.plugin}", and changed nothing else; make ${stuck.length === 1 ? "it" : "them"} ` +
          `readable and writable and run the command again`,
      ].join("; "),
    );
  }
  // For uninstall, a missing or unreadable config.json records no enable: an enable is undone, a disable finished.
  const usable = options.configOptional ? readConfigIfUsable(env) : { config: readConfig(env) };
  const config = "config" in usable ? usable.config : undefined;
  const entry = config === undefined ? undefined : own(config.plugins, pending.plugin);
  let report: Report = edited;
  if (pending.action === "enable" && entry?.enabled === true) {
    report.notes.push(`the interrupted enable of "${pending.plugin}" had finished`);
  } else {
    const removal = removePlugin(pending.plugin, ledger, ledgerJournal(ledger, env), pending.action);
    if (pending.action === "disable" && entry?.enabled === true && config !== undefined) {
      entry.enabled = false;
      writeConfig(config, env);
    }
    const what = pending.action === "enable" ? `undid the interrupted enable of "${pending.plugin}"` : `finished the interrupted disable of "${pending.plugin}"`;
    report = merge(merge(edited, { notes: [what], warnings: [] }), removal);
    report.warnings.push(...endOperation(ledger));
    settleCleanup(ledger, pending.plugin, removal.blocked);
    writeLedger(ledger, env);
    return { ...report, recovered: pending };
  }
  report.warnings.push(...endOperation(ledger));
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
