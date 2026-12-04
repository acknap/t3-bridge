import {
  appendFileSync,
  copyFileSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { canonicalPath, GitError, Guard, pathExists, runGit, type Change, type Purpose } from "./guard.ts";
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
import { ID_PATTERN, isInside, loadManifest, type Activation, type Manifest } from "./manifest.ts";
import { loadTargets, type Targets } from "./targets.ts";

export interface ApplyOptions {
  activation: Activation;
  /** Absolute project folders; absent or empty means global scope. */
  projects?: string[];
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

/** The block added to a repository's .git/info/exclude, listing the paths t3-bridge created. */
export function excludeBlock(id: string, lines: string[]): string {
  return [`# BEGIN t3-bridge:${id}`, ...lines, `# END t3-bridge:${id}`].join("\n");
}

/** `project`: the project folder, for operations of project scope. */
type Operation =
  | { type: "skill"; name: string; source: string; folder: string; project?: string }
  /**
   * `exclusive`: the file must not already hold a block of this plugin. `purpose`: an instruction file, or
   * the exclude file of the project's repository (the only block that may go into Git metadata).
   */
  | { type: "block"; file: string; text: string; exclusive: boolean; purpose: "instruction" | "exclude"; project?: string };

const purposeOf = (operation: Operation): Purpose => (operation.type === "skill" ? "skill" : operation.purpose);

/** The purpose of a recorded addition; a block recorded before purposes were is told by its marker. */
function entryPurpose(entry: LedgerEntry): Purpose {
  if (entry.kind === "skill") return "skill";
  return entry.purpose ?? (entry.text.includes("# BEGIN t3-bridge:") ? "exclude" : "instruction");
}

/**
 * Copies the plugin's skills and adds its instruction blocks as its activation requires, globally or in
 * each project, recording each addition in `ctx.ledger`. Checks every conflict before writing; if a write
 * fails, undoes what it added.
 */
export function applyPlugin(manifest: Manifest, options: ApplyOptions, ctx: Context): Report {
  const report: Report = { notes: [], warnings: [] };
  const entrySkill = requireEntrySkill(manifest, options.activation);
  const skillsDir = options.activation !== "manual" ? manifest.skills : undefined;
  const block = options.activation === "always" && entrySkill !== undefined ? instructionBlock(manifest, entrySkill) : undefined;
  const plan = (skillFolders: string[], instructionFiles: string[]): Operation[] => [
    ...(skillsDir === undefined
      ? []
      : uniqueTargets(skillFolders).flatMap((folder) =>
          manifest.skillNames.map((name): Operation => ({ type: "skill", name, source: join(skillsDir, name), folder })),
        )),
    ...(block === undefined
      ? []
      : uniqueTargets(instructionFiles).map((file): Operation => ({ type: "block", file, text: block, exclusive: true, purpose: "instruction" }))),
  ];

  const guard = new Guard(ctx.env);
  const operations: Operation[] = [];
  const created: CreatedPaths[] = [];
  if (options.projects === undefined || options.projects.length === 0) {
    operations.push(...plan(ctx.targets.skillFolders, ctx.targets.instructionFiles));
  } else {
    // Each target is checked in its own project; then the eligible additions are merged by destination
    // across the whole request, so a file or folder that several projects share gets one addition.
    const eligible: Operation[] = [];
    for (const project of options.projects) {
      const inProject = (purpose: Purpose) => projectTargetFilter(project, purpose, guard, report);
      const planned = plan(
        ctx.targets.projectSkillFolders.map((folder) => join(project, folder)).filter(inProject("skill")),
        ctx.targets.projectInstructionFiles.map((file) => join(project, file)).filter(inProject("instruction")),
      ).map((operation) => ({ ...operation, project }));
      eligible.push(...eligibleOperations(project, planned, guard, report));
    }
    operations.push(...excludeOperations(manifest.id, uniqueOperations(eligible), ctx, guard, report, created));
  }

  for (const operation of operations) checkConflict(manifest.id, operation, ctx.ledger);

  const added: Ledger = { entries: [], createdDirs: [], createdFiles: [] };
  try {
    for (const operation of operations) {
      // Asks the guard again right before each change; a refusal now fails enable, which undoes its changes.
      const check: Check = (path, change) => {
        if (operation.project === undefined) return;
        const reason = guard.refuse(operation.project, path, change, purposeOf(operation));
        if (reason !== undefined) throw new Error(`cannot enable "${manifest.id}": ${path}: ${reason}`);
      };
      if (operation.type === "skill") {
        added.entries.push(copySkill(manifest.id, operation.source, operation.folder, added, operation.project, check, guard));
        report.notes.push(`added skill ${operation.name} to ${operation.folder}`);
      } else {
        added.entries.push(appendBlock(manifest.id, operation.file, operation.text, operation.purpose, added, operation.project, check));
        report.notes.push(`added the ${manifest.id} block to ${operation.file}`);
      }
    }
    for (const paths of created) verifyIgnored(manifest.id, paths, ctx.env);
  } catch (error) {
    const rollback: Report = { notes: [], warnings: [] };
    undo(added.entries, added, rollback, guard);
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

/** Asks the guard before a change of project scope; throws if the change must not be made. */
type Check = (path: string, change: Change) => void;

/**
 * Project scope writes only inside the selected project and its own Git repository. Returns a filter that
 * keeps a target (skill folder or instruction file) that the guard lets additions use; every other target
 * is dropped and reported with the reason.
 */
function projectTargetFilter(project: string, purpose: Purpose, guard: Guard, report: Report): (path: string) => boolean {
  return (path) => {
    const reason = guard.refuse(project, path, "use", purpose);
    if (reason === undefined) return true;
    report.warnings.push(`skipped ${path}: ${reason}`);
    return false;
  };
}

/** Paths (relative to `top`, with "/") that enabling creates in one repository and lists in its exclude file. */
interface CreatedPaths {
  top: string;
  exclude: string;
  rels: string[];
}

/** The file or folder an operation writes: the skill folder it creates, or the file it appends to. */
const destination = (operation: Operation): string =>
  operation.type === "skill" ? join(operation.folder, operation.name) : operation.file;

/**
 * Drops (with a warning) each operation of `project` the guard refuses: a tracked path, a file with another
 * name, a path outside the project or its repository, an ordinary target inside Git metadata.
 */
function eligibleOperations(project: string, planned: Operation[], guard: Guard, report: Report): Operation[] {
  return planned.filter((operation) => {
    const path = destination(operation);
    const change = operation.type === "block" && pathExists(path) ? "append" : "create";
    const reason = guard.refuse(project, path, change, purposeOf(operation));
    if (reason !== undefined) report.warnings.push(`skipped ${path}: ${reason}`);
    return reason === undefined;
  });
}

/**
 * The operations with each destination once, by file system identity (see uniqueTargets), keeping the
 * first: so two selected projects that share a file or folder get one addition, recorded once.
 */
function uniqueOperations(operations: Operation[]): Operation[] {
  const seen = new Set<string>();
  return operations.filter((operation) => {
    const key = identityKey(destination(operation));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * In a Git repository, lists in its exclude file every path the operations write to that t3-bridge
 * creates: now, or earlier for another plugin (an instruction file several plugins share). So each created
 * path stays excluded while any plugin that uses it is enabled, and `git status` does not change. Each
 * exclude file (by file system identity, so linked worktrees that share one count once) gets one block
 * for the whole request, with each line once. If the guard refuses an exclude file, the operations that
 * need it are dropped, with a warning. Returns the exclude blocks first, then the operations, and adds the
 * excluded paths to `created`, so that they can be verified once written.
 */
function excludeOperations(
  id: string,
  operations: Operation[],
  ctx: Context,
  guard: Guard,
  report: Report,
  created: CreatedPaths[],
): Operation[] {
  const createdEarlier = new Set([...ctx.ledger.createdFiles, ...ctx.ledger.createdDirs]);
  interface Group {
    project: string;
    exclude: string;
    lines: string[];
    rels: Map<string, string[]>;
    needing: Operation[];
  }
  const groups = new Map<string, Group>();
  for (const operation of operations) {
    const path = destination(operation);
    if (operation.project === undefined || (pathExists(path) && !createdEarlier.has(path))) continue;
    const repo = guard.repository(operation.project);
    if (repo === null) continue;
    const key = identityKey(repo.exclude);
    let group = groups.get(key);
    if (group === undefined) {
      group = { project: operation.project, exclude: repo.exclude, lines: [], rels: new Map(), needing: [] };
      groups.set(key, group);
    }
    const rel = relative(repo.top, canonicalPath(path));
    const line = `/${gitignoreEscape(rel)}${operation.type === "skill" ? "/" : ""}`;
    if (!group.lines.includes(line)) group.lines.push(line);
    group.rels.set(repo.top, [...(group.rels.get(repo.top) ?? []), rel.split(sep).join("/")]);
    group.needing.push(operation);
  }
  const excludes: Operation[] = [];
  const dropped = new Set<Operation>();
  for (const group of groups.values()) {
    const reason = guard.refuse(group.project, group.exclude, pathExists(group.exclude) ? "append" : "create", "exclude");
    if (reason !== undefined) {
      for (const operation of group.needing) dropped.add(operation);
      const paths = group.needing.map(destination);
      report.warnings.push(`skipped ${group.exclude}: ${reason}; so nothing that it would have to list was added: ${paths.join(", ")}`);
      continue;
    }
    for (const [top, rels] of group.rels) created.push({ top, exclude: group.exclude, rels });
    excludes.push({
      type: "block",
      file: group.exclude,
      text: excludeBlock(id, group.lines),
      exclusive: false,
      purpose: "exclude",
      project: group.project,
    });
  }
  return [...excludes, ...operations.filter((operation) => !dropped.has(operation))];
}

/**
 * Asks Git whether any path enabling created shows in `git status`, which happens when an existing rule
 * (for example a negation in a .gitignore) overrides the exclude file. Throws naming the path and the rule.
 */
function verifyIgnored(id: string, created: CreatedPaths, env: Env): void {
  const pathspecs = created.rels.map((rel) => `:(literal)${rel}`);
  let status: string;
  try {
    status = runGit(created.top, ["status", "--porcelain", "-z", "--untracked-files=all", "--", ...pathspecs], env);
  } catch (error) {
    throw new Error(`cannot enable "${id}": cannot ask Git for the status of ${created.top}: ${(error as Error).message}`);
  }
  const shown = status.split("\0").find((line) => line.length > 3)?.slice(3);
  if (shown === undefined) return;
  const result = spawnSync("git", ["check-ignore", "-v", "-n", "--no-index", "--", shown], { cwd: created.top, env, encoding: "utf8" });
  const match = /^(.*):(\d+):(.*)\t/.exec(result.stdout ?? "");
  const cause =
    match !== null && match[1] !== ""
      ? `the rule "${match[3]}" in ${match[1]}:${match[2]} overrides the entry t3-bridge adds to ${created.exclude}`
      : `no rule ignores it`;
  throw new Error(
    `cannot enable "${id}": ${join(created.top, shown)} would show in git status, because ${cause}; ` +
      `change that rule or enable the plugin without this project`,
  );
}

function gitignoreEscape(rel: string): string {
  return rel
    .split(sep)
    .join("/")
    .replace(/[\\*?[\]!#]/g, "\\$&")
    .replace(/ +$/, (spaces) => spaces.replace(/ /g, "\\ "));
}

/**
 * Removes exactly what the ledger records for plugin `id`, newest first, and drops those records.
 * With `env`, every project change goes through the guard: what it refuses (a path Git tracks now in the
 * repository holding it, a file with another name, a path outside the project) is left as it is, and the
 * reason is reported. If Git cannot answer for one of the plugin's projects, throws before changing anything.
 */
export function removePlugin(id: string, ledger: Ledger, env?: Env): Report {
  const report: Report = { notes: [], warnings: [] };
  const mine = ledger.entries.filter((entry) => entry.plugin === id);
  const guard = env === undefined ? undefined : new Guard(env);
  if (guard !== undefined) {
    // Asks Git every question removal will ask, about every path it may change, before changing any:
    // a GitError stops here.
    for (const [project, path, change, purpose] of plannedRemovals(mine, ledger)) guard.refuse(project, path, change, purpose);
  }
  ledger.entries = ledger.entries.filter((entry) => entry.plugin !== id);
  undo(mine, ledger, report, guard);
  return report;
}

/** Every project change that removing `entries` may make: each existing path with its change and purpose. */
function plannedRemovals(entries: LedgerEntry[], ledger: Ledger): [string, string, Change, Purpose][] {
  const out: [string, string, Change, Purpose][] = [];
  const add = (project: string, path: string, change: Change, purpose: Purpose) => {
    if (pathExists(path)) out.push([project, path, change, purpose]);
  };
  for (const entry of entries) {
    if (entry.project === undefined) continue;
    if (entry.kind === "block") add(entry.project, entry.path, "strip", entryPurpose(entry));
    else for (const rel of [...entry.files, ...entry.dirs]) add(entry.project, join(entry.path, rel), "remove", "skill");
  }
  for (const path of [...ledger.createdFiles, ...ledger.createdDirs]) {
    const owner = createdPathOwner(path, entries);
    if (owner !== undefined) add(owner.project, path, "remove", owner.purpose);
  }
  return out;
}

/**
 * The project and purpose of a file or folder t3-bridge created for `entries` (the entries at it or below
 * it), or undefined if none is of project scope. The purpose is "exclude" only if every such entry is the
 * exclude block, so the location allowance of the exclude file never extends to anything else.
 */
function createdPathOwner(path: string, entries: LedgerEntry[]): { project: string; purpose: Purpose } | undefined {
  const inside = entries.filter((entry) => entry.project !== undefined && isInside(path, entry.path));
  const project = inside[0]?.project;
  if (project === undefined) return undefined;
  const other = inside.find((entry) => entryPurpose(entry) !== "exclude");
  return { project, purpose: other === undefined ? "exclude" : entryPurpose(other) };
}

function withProject(entry: LedgerEntry, project: string | undefined): LedgerEntry {
  return project === undefined ? entry : { ...entry, project };
}

/**
 * True if the guard lets `change` of `path` be made; otherwise reports the reason once and returns false.
 * If Git cannot answer, the path is kept: an indeterminate answer never allows a change.
 */
function allowed(
  guard: Guard | undefined,
  project: string | undefined,
  path: string,
  change: Change,
  purpose: Purpose,
  report: Report,
): boolean {
  if (guard === undefined || project === undefined) return true;
  let reason: string | undefined;
  try {
    reason = guard.refuse(project, path, change, purpose);
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    reason = `Git cannot tell whether it is tracked: ${error.message}`;
  }
  if (reason === undefined) return true;
  warnOnce(report, `skipped ${path}: ${reason}`);
  return false;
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
  if (!pathExists(operation.file) || !operation.exclusive) return;
  if (!statSync(operation.file).isFile()) {
    throw new Error(`cannot enable "${id}": ${operation.file} is not a regular file`);
  }
  if (readFileSync(operation.file).includes(beginMarker(id))) {
    throw new Error(`cannot enable "${id}": ${operation.file} already contains a t3-bridge block for "${id}"`);
  }
}

function copySkill(
  id: string,
  source: string,
  folder: string,
  added: Ledger,
  project: string | undefined,
  check: Check,
  guard: Guard,
): LedgerEntry {
  ensureDir(folder, added, check);
  const dest = join(folder, basename(source));
  const sha256: Record<string, string> = {};
  const entry = withProject({ plugin: id, kind: "skill", path: dest, files: [], dirs: [], sha256 }, project) as Extract<
    LedgerEntry,
    { kind: "skill" }
  >;
  const walk = (from: string, rel: string) => {
    check(join(dest, rel), "create");
    mkdirSync(join(dest, rel));
    entry.dirs.push(rel);
    for (const item of readdirSync(from).sort()) {
      const itemRel = rel === "" ? item : join(rel, item);
      const itemPath = join(from, item);
      if (statSync(itemPath).isDirectory()) walk(itemPath, itemRel);
      else {
        check(join(dest, itemRel), "create");
        copyFileSync(itemPath, join(dest, itemRel), constants.COPYFILE_EXCL);
        entry.files.push(itemRel);
        sha256[itemRel] = fileHash(join(dest, itemRel));
      }
    }
  };
  try {
    walk(source, "");
  } catch (error) {
    if (entry.dirs.length > 0) undo([entry], added, { notes: [], warnings: [] }, guard);
    throw error;
  }
  return entry;
}

function appendBlock(
  id: string,
  file: string,
  block: string,
  purpose: "instruction" | "exclude",
  added: Ledger,
  project: string | undefined,
  check: Check,
): LedgerEntry {
  // Bytes, not text: the file may hold bytes that are not UTF-8, and removal must restore it exactly.
  let content = Buffer.alloc(0);
  if (pathExists(file)) {
    check(file, "append");
    content = readFileSync(file);
  } else {
    ensureDir(dirname(file), added, check);
    check(file, "create");
    writeFileSync(file, "", { flag: "wx" });
    added.createdFiles.push(file);
  }
  const separator = content.length === 0 ? "" : content[content.length - 1] === 0x0a ? "\n" : "\n\n";
  const text = `${separator}${block}\n`;
  appendFileSync(file, text);
  return withProject({ plugin: id, kind: "block", path: file, text, purpose }, project);
}

/**
 * Removes the given entries (newest first), then the created files and folders that became empty.
 * With `guard`, every removal in a project goes through it: what it refuses (a file Git tracks now, a folder
 * holding a path Git tracks, a file with another name, a path outside the project) is left as it is,
 * reported, and no longer recorded.
 */
function undo(entries: LedgerEntry[], ledger: Ledger, report: Report, guard?: Guard): void {
  for (const entry of [...entries].reverse()) {
    if (entry.kind === "skill") removeSkill(entry, report, guard);
    else removeBlock(entry, report, guard);
  }
  // A created file or folder belongs to the project, and has the purpose, of the entries at it or below it.
  const projectEntries = [...entries, ...ledger.entries];
  const mayRemove = (path: string): boolean => {
    const owner = createdPathOwner(path, projectEntries);
    return allowed(guard, owner?.project, path, "remove", owner?.purpose ?? "skill", report);
  };
  ledger.createdFiles = ledger.createdFiles.filter((file) => {
    if (!pathExists(file)) return false;
    if (lstatSync(file).isFile() && statSync(file).size === 0) {
      if (!mayRemove(file)) return false;
      unlinkSync(file);
      report.notes.push(`removed ${file}`);
      return false;
    }
    return true;
  });
  ledger.createdDirs = [...ledger.createdDirs]
    .sort((a, b) => b.length - a.length)
    .filter((dir) => {
      if (isEmptyDir(dir) && !mayRemove(dir)) return false;
      return !removeEmptyDir(dir);
    })
    .reverse();
}

function warnOnce(report: Report, warning: string): void {
  if (!report.warnings.includes(warning)) report.warnings.push(warning);
}

/** True if `dir` is an existing, empty folder. */
function isEmptyDir(dir: string): boolean {
  try {
    return readdirSync(dir).length === 0;
  } catch {
    return false;
  }
}

function removeSkill(entry: Extract<LedgerEntry, { kind: "skill" }>, report: Report, guard?: Guard): void {
  for (const file of entry.files) {
    const path = join(entry.path, file);
    if (!pathExists(path)) continue;
    if (!allowed(guard, entry.project, path, "remove", "skill", report)) continue;
    const recorded = entry.sha256?.[file];
    if (recorded !== undefined && (!lstatSync(path).isFile() || fileHash(path) !== recorded)) {
      report.warnings.push(`kept ${path}: it was changed after t3-bridge added it`);
      continue;
    }
    unlinkSync(path);
  }
  const dirs = [...entry.dirs].sort((a, b) => b.split(sep).length - a.split(sep).length || b.length - a.length);
  let removed = true;
  let refused = false;
  for (const dir of dirs) {
    const path = join(entry.path, dir);
    const keep = isEmptyDir(path) && !allowed(guard, entry.project, path, "remove", "skill", report);
    if ((keep || !removeEmptyDir(path)) && dir === "") {
      removed = false;
      refused = keep;
    }
  }
  if (removed) report.notes.push(`removed skill ${basename(entry.path)} from ${dirname(entry.path)}`);
  else if (!refused) report.warnings.push(`kept ${entry.path}: it holds files t3-bridge did not add or that changed since`);
}

function fileHash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function removeBlock(entry: Extract<LedgerEntry, { kind: "block" }>, report: Report, guard?: Guard): void {
  if (!pathExists(entry.path)) {
    report.warnings.push(`${entry.path} no longer exists; nothing to remove`);
    return;
  }
  if (!allowed(guard, entry.project, entry.path, "strip", entryPurpose(entry), report)) return;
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

/** Creates `dir` and its missing parents, asking `check` before each and recording each folder it creates. */
function ensureDir(dir: string, added: Ledger, check: Check): void {
  const missing: string[] = [];
  for (let current = dir; !pathExists(current); current = dirname(current)) {
    missing.unshift(current);
    if (dirname(current) === current) break;
  }
  for (const folder of missing) {
    check(folder, "create");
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
  /** Project folders; absent or empty means global scope. */
  projects?: string[];
}

function resolveProjects(projects: string[] | undefined): string[] | undefined {
  if (projects === undefined || projects.length === 0) return undefined;
  const out = projects.map((project) => {
    const full = resolve(project);
    if (!existsSync(full) || !statSync(full).isDirectory()) throw new Error(`project folder ${full} does not exist`);
    return realpathSync(full);
  });
  return uniqueTargets(out);
}

/** Finds the plugin folder for `enable <path-or-id>`. */
function resolvePluginDir(arg: string, config: Config): string {
  const asPath = resolve(arg);
  if (existsSync(join(asPath, "plugin.json"))) return asPath;
  const known = config.plugins[arg];
  if (ID_PATTERN.test(arg) && known !== undefined) return known.dir;
  if (existsSync(asPath)) return asPath; // loadManifest names the problem
  throw new Error(`"${arg}" is neither a plugin folder nor the id of a known plugin`);
}

/** Enables a plugin; holds the lock of t3-bridge's folder throughout. */
export function enablePlugin(arg: string, options: EnableOptions, env: Env = process.env): Report & { id: string } {
  return withLock(env, () => enableLocked(arg, options, env));
}

function enableLocked(arg: string, options: EnableOptions, env: Env): Report & { id: string } {
  const config = readConfig(env);
  const ledger = readLedger(env);
  const manifest = loadManifest(resolvePluginDir(arg, config));
  const previous = config.plugins[manifest.id];
  if (previous?.enabled) {
    throw new Error(`plugin "${manifest.id}" is already enabled (from ${previous.dir}); disable it first`);
  }
  const override = options.activation ?? previous?.activation;
  const activation = override ?? manifest.activation;
  const projects = resolveProjects(options.projects);
  const targets = loadTargets(env);
  const report = applyPlugin(manifest, projects === undefined ? { activation } : { activation, projects }, { env, targets, ledger });

  const entry: PluginEntry = { dir: manifest.dir, version: manifest.version, enabled: true, applied: activation };
  if (override !== undefined) entry.activation = override;
  if (projects !== undefined) entry.projects = projects;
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
  const entry = config.plugins[id];
  if (entry === undefined || !entry.enabled) throw new Error(`plugin "${id}" is not enabled`);
  const ledger = readLedger(env);
  const report = removePlugin(id, ledger, env);
  entry.enabled = false;
  writeLedger(ledger, env);
  writeConfig(config, env);
  return report;
}
