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
import {
  readConfig,
  readLedger,
  removeHome,
  withLock,
  writeConfig,
  writeLedger,
  type Config,
  type Env,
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
  /** `exclusive`: the file must not already hold a block of this plugin. */
  | { type: "block"; file: string; text: string; exclusive: boolean; project?: string };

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
      : uniqueCanonical(skillFolders).flatMap((folder) =>
          manifest.skillNames.map((name): Operation => ({ type: "skill", name, source: join(skillsDir, name), folder })),
        )),
    ...(block === undefined
      ? []
      : uniqueCanonical(instructionFiles).map((file): Operation => ({ type: "block", file, text: block, exclusive: true }))),
  ];

  const operations: Operation[] = [];
  const created: CreatedPaths[] = [];
  if (options.projects === undefined || options.projects.length === 0) {
    operations.push(...plan(ctx.targets.skillFolders, ctx.targets.instructionFiles));
  } else {
    for (const project of options.projects) {
      const inProject = projectTargetFilter(project, ctx.env, report);
      const planned = plan(
        ctx.targets.projectSkillFolders.map((folder) => join(project, folder)).filter(inProject),
        ctx.targets.projectInstructionFiles.map((file) => join(project, file)).filter(inProject),
      ).map((operation) => ({ ...operation, project }));
      operations.push(...projectOperations(manifest.id, project, planned, ctx, report, created));
    }
  }

  for (const operation of operations) checkConflict(manifest.id, operation, ctx.ledger);

  const added: Ledger = { entries: [], createdDirs: [], createdFiles: [] };
  try {
    for (const operation of operations) {
      if (operation.type === "skill") {
        added.entries.push(withProject(copySkill(manifest.id, operation.source, operation.folder, added), operation.project));
        report.notes.push(`added skill ${operation.name} to ${operation.folder}`);
      } else {
        added.entries.push(withProject(appendBlock(manifest.id, operation.file, operation.text, added), operation.project));
        report.notes.push(`added the ${manifest.id} block to ${operation.file}`);
      }
    }
    for (const paths of created) verifyIgnored(manifest.id, paths, ctx.env);
  } catch (error) {
    undo(added.entries, added, { notes: [], warnings: [] });
    throw error;
  }
  ctx.ledger.entries.push(...added.entries);
  ctx.ledger.createdDirs.push(...added.createdDirs);
  ctx.ledger.createdFiles.push(...added.createdFiles);
  return report;
}

/**
 * Project scope writes only inside the selected project and its own Git repository. Returns a filter that
 * keeps a target (skill folder or instruction file) whose resolved path is inside the project and in the
 * same repository as the project (or, outside Git, in no repository); every other target is dropped and
 * reported with the reason.
 */
function projectTargetFilter(project: string, env: Env, report: Report): (path: string) => boolean {
  const root = canonicalPath(project);
  const repoTop = gitRepository(root, env)?.top;
  return (path) => {
    const canonical = canonicalPath(path);
    let reason: string | undefined;
    if (!isInside(root, canonical) || canonical === root) {
      reason = `it resolves to ${canonical}, outside the project ${root}`;
    } else {
      const nearest = nearestExisting(canonical);
      const top = nearest === root ? repoTop : gitRepository(nearest, env)?.top;
      if (top !== repoTop) {
        reason = `it resolves to ${canonical}, inside another Git repository (${top ?? "none"}) than the project's`;
      }
    }
    if (reason === undefined) return true;
    report.warnings.push(`skipped ${path}: ${reason}; project scope writes only inside the selected project`);
    return false;
  };
}

/** The deepest existing folder on the way to `path` (or `path` itself if it is an existing folder). */
function nearestExisting(path: string): string {
  let current = path;
  while (!existsSync(current) || !statSync(current).isDirectory()) {
    if (dirname(current) === current) break;
    current = dirname(current);
  }
  return current;
}

/** Paths (relative to `top`, with "/") that enabling creates in one repository and lists in its exclude file. */
interface CreatedPaths {
  top: string;
  exclude: string;
  rels: string[];
}

/**
 * In a Git repository: drops operations on tracked paths (with a warning), and lists in .git/info/exclude
 * every path the remaining operations write to that t3-bridge creates: now, or earlier for another plugin
 * (an instruction file several plugins share). So each created path stays excluded while any plugin that
 * uses it is enabled, and `git status` does not change. Adds those paths to `created`, so that they can be
 * verified once written.
 */
function projectOperations(
  id: string,
  project: string,
  planned: Operation[],
  ctx: Context,
  report: Report,
  created: CreatedPaths[],
): Operation[] {
  const env = ctx.env;
  const createdEarlier = new Set([...ctx.ledger.createdFiles, ...ctx.ledger.createdDirs]);
  const repo = gitRepository(project, env);
  if (repo === undefined) return planned;
  const kept: Operation[] = [];
  const excluded: string[] = [];
  const rels: string[] = [];
  for (const operation of planned) {
    const path = operation.type === "skill" ? join(operation.folder, operation.name) : operation.file;
    const canonical = canonicalPath(path);
    const rel = relative(repo.top, canonical);
    const inRepo = canonical !== repo.top && isInside(repo.top, canonical);
    if (inRepo && isTracked(repo.top, rel, env)) {
      report.warnings.push(trackedWarning(path));
      continue;
    }
    kept.push(operation);
    if (inRepo && (!pathExists(path) || createdEarlier.has(path))) {
      excluded.push(`/${gitignoreEscape(rel)}${operation.type === "skill" ? "/" : ""}`);
      rels.push(rel.split(sep).join("/"));
    }
  }
  if (excluded.length > 0) {
    created.push({ top: repo.top, exclude: repo.exclude, rels });
    kept.unshift({ type: "block", file: repo.exclude, text: excludeBlock(id, excluded), exclusive: false, project });
  }
  return kept;
}

function git(cwd: string, args: string[], env: Env): string | undefined {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  return result.status === 0 ? result.stdout : undefined;
}

/**
 * Asks Git whether any path enabling created shows in `git status`, which happens when an existing rule
 * (for example a negation in a .gitignore) overrides the exclude file. Throws naming the path and the rule.
 */
function verifyIgnored(id: string, created: CreatedPaths, env: Env): void {
  const pathspecs = created.rels.map((rel) => `:(literal)${rel}`);
  const status = git(created.top, ["status", "--porcelain", "-z", "--untracked-files=all", "--", ...pathspecs], env);
  if (status === undefined) throw new Error(`cannot enable "${id}": cannot ask Git for the status of ${created.top}`);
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

/** The repository holding `dir`: its top folder and its info/exclude file, or undefined outside Git. */
function gitRepository(dir: string, env: Env): { top: string; exclude: string } | undefined {
  const out = git(dir, ["rev-parse", "--show-toplevel", "--git-path", "info/exclude"], env);
  if (out === undefined) return undefined;
  const [top, exclude] = out.split("\n");
  if (!top || !exclude) return undefined;
  return { top: canonicalPath(top), exclude: canonicalPath(resolve(dir, exclude)) };
}

/** True if Git tracks the path, or any file below it. */
function isTracked(top: string, rel: string, env: Env): boolean {
  const out = git(top, ["ls-files", "-z", "--", `:(literal)${rel.split(sep).join("/")}`], env);
  if (out === undefined) throw new Error(`cannot ask Git whether ${join(top, rel)} is tracked`);
  return out !== "";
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
 * With `env`, a project file that Git tracks now is left as it is, and the reason is reported.
 */
export function removePlugin(id: string, ledger: Ledger, env?: Env): Report {
  const report: Report = { notes: [], warnings: [] };
  const mine = ledger.entries.filter((entry) => entry.plugin === id);
  ledger.entries = ledger.entries.filter((entry) => entry.plugin !== id);
  undo(mine, ledger, report, env === undefined ? undefined : gitTracking(env));
  return report;
}

function withProject(entry: LedgerEntry, project: string | undefined): LedgerEntry {
  return project === undefined ? entry : { ...entry, project };
}

/** Answers which of the given paths of a project Git tracks now; paths outside its repository never are. */
type Tracking = (project: string, paths: string[]) => Set<string>;

function gitTracking(env: Env): Tracking {
  const repos = new Map<string, { top: string; exclude: string } | undefined>();
  return (project, paths) => {
    if (!repos.has(project)) repos.set(project, gitRepository(project, env));
    const repo = repos.get(project);
    const tracked = new Set<string>();
    if (repo === undefined) return tracked;
    for (const path of paths) {
      const canonical = canonicalPath(path);
      if (canonical === repo.top || !isInside(repo.top, canonical)) continue;
      const rel = relative(repo.top, canonical);
      if (isTracked(repo.top, rel, env)) tracked.add(path);
    }
    return tracked;
  };
}

const trackedWarning = (path: string) => `skipped ${path}: it is tracked by Git, and t3-bridge never edits a file tracked by Git`;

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

function copySkill(id: string, source: string, folder: string, added: Ledger): LedgerEntry {
  ensureDir(folder, added);
  const dest = join(folder, basename(source));
  const sha256: Record<string, string> = {};
  const entry: LedgerEntry = { plugin: id, kind: "skill", path: dest, files: [], dirs: [], sha256 };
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
  if (pathExists(file)) content = readFileSync(file);
  else {
    ensureDir(dirname(file), added);
    writeFileSync(file, "", { flag: "wx" });
    added.createdFiles.push(file);
  }
  const separator = content.length === 0 ? "" : content[content.length - 1] === 0x0a ? "\n" : "\n\n";
  const text = `${separator}${block}\n`;
  appendFileSync(file, text);
  return { plugin: id, kind: "block", path: file, text };
}

/**
 * Removes the given entries (newest first), then the created files and folders that became empty.
 * With `tracking`, nothing in a project that Git tracks at removal time is removed: a file Git tracks, or a
 * folder holding a path Git tracks, is left as it is, reported, and no longer recorded.
 */
function undo(entries: LedgerEntry[], ledger: Ledger, report: Report, tracking?: Tracking): void {
  for (const entry of [...entries].reverse()) {
    if (entry.kind === "skill") removeSkill(entry, report, tracking);
    else removeBlock(entry, report, tracking);
  }
  // A created file or folder belongs to the project of an entry at it or below it.
  const projectEntries = [...entries, ...ledger.entries].filter((entry) => entry.project !== undefined);
  const trackedNow = (path: string): boolean => {
    if (tracking === undefined) return false;
    const project = projectEntries.find((entry) => isInside(path, entry.path))?.project;
    if (project === undefined || !tracking(project, [path]).has(path)) return false;
    warnOnce(report, trackedWarning(path));
    return true;
  };
  ledger.createdFiles = ledger.createdFiles.filter((file) => {
    if (!pathExists(file)) return false;
    if (lstatSync(file).isFile() && statSync(file).size === 0) {
      if (trackedNow(file)) return false;
      unlinkSync(file);
      report.notes.push(`removed ${file}`);
      return false;
    }
    return true;
  });
  ledger.createdDirs = [...ledger.createdDirs]
    .sort((a, b) => b.length - a.length)
    .filter((dir) => {
      if (isEmptyDir(dir) && trackedNow(dir)) return false;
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

function removeSkill(entry: Extract<LedgerEntry, { kind: "skill" }>, report: Report, tracking?: Tracking): void {
  const present = entry.files.map((file) => join(entry.path, file)).filter(pathExists);
  const tracked = tracking !== undefined && entry.project !== undefined ? tracking(entry.project, present) : new Set<string>();
  for (const file of entry.files) {
    const path = join(entry.path, file);
    if (!pathExists(path)) continue;
    if (tracked.has(path)) {
      report.warnings.push(trackedWarning(path));
      continue;
    }
    const recorded = entry.sha256?.[file];
    if (recorded !== undefined && (!lstatSync(path).isFile() || fileHash(path) !== recorded)) {
      report.warnings.push(`kept ${path}: it was changed after t3-bridge added it`);
      continue;
    }
    unlinkSync(path);
  }
  const dirs = [...entry.dirs].sort((a, b) => b.split(sep).length - a.split(sep).length || b.length - a.length);
  let removed = true;
  let keptTracked = false;
  for (const dir of dirs) {
    const path = join(entry.path, dir);
    const keep =
      tracking !== undefined && entry.project !== undefined && isEmptyDir(path) && tracking(entry.project, [path]).has(path);
    if (keep) warnOnce(report, trackedWarning(path));
    if ((keep || !removeEmptyDir(path)) && dir === "") {
      removed = false;
      keptTracked = keep;
    }
  }
  if (removed) report.notes.push(`removed skill ${basename(entry.path)} from ${dirname(entry.path)}`);
  else if (!keptTracked) report.warnings.push(`kept ${entry.path}: it holds files t3-bridge did not add or that changed since`);
}

function fileHash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function removeBlock(entry: Extract<LedgerEntry, { kind: "block" }>, report: Report, tracking?: Tracking): void {
  if (!pathExists(entry.path)) {
    report.warnings.push(`${entry.path} no longer exists; nothing to remove`);
    return;
  }
  if (tracking !== undefined && entry.project !== undefined && tracking(entry.project, [entry.path]).has(entry.path)) {
    report.warnings.push(trackedWarning(entry.path));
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

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** The path with symbolic links of its existing part resolved, so two names of one file count once. */
export function canonicalPath(path: string): string {
  const missing: string[] = [];
  let current = resolve(path);
  while (!existsSync(current)) {
    if (dirname(current) === current) return resolve(path);
    missing.unshift(basename(current));
    current = dirname(current);
  }
  return join(realpathSync(current), ...missing);
}

function uniqueCanonical(paths: string[]): string[] {
  return [...new Set(paths.map(canonicalPath))];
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
  return [...new Set(out)];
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
 * Disables every enabled plugin (passing each report to `onDisabled`) and removes t3-bridge's own files,
 * holding the lock throughout so that no other command adds anything meanwhile. Returns the names of
 * entries left in t3-bridge's folder because t3-bridge did not create them.
 */
export function uninstallAll(onDisabled: (id: string, report: Report) => void, env: Env = process.env): string[] {
  return withLock(env, () => {
    const config = readConfig(env);
    for (const [id, entry] of Object.entries(config.plugins)) {
      if (entry.enabled) onDisabled(id, disableLocked(id, env));
    }
    return removeHome(env);
  });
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
