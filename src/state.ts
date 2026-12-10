import { accessSync, constants, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { atomic, atomicJson, contains, inspect, json, acquireLock, lock, record } from "./files.js";
import { activation, configuration, identifier, loadManifest, type Activation, type Manifest, type Setting } from "./manifest.js";

export const home = resolve(process.env.T3_BRIDGE_HOME ?? join(homedir(), ".t3-bridge"));
const ledgerPath = join(home, "ledger.json");
const configPath = join(home, "config.json");
/** Enabled plugins run from their copies in this folder, so the folder they were enabled from may move or go away. */
const copies = join(home, "plugins");
/** The plugins that ship inside the installed package, enabled by their name. */
const builtins = fileURLToPath(new URL("../examples/", import.meta.url));

type Artifact =
  | { kind: "file"; path: string; hash: string }
  | { kind: "block"; path: string; text: string }
  | { kind: "empty-file"; path: string }
  | { kind: "directory"; path: string };
/**
 * `dir` is where the plugin runs from: its copy under `copies`, or, for plugins enabled by path before plugins were
 * copied, the folder it was enabled from. `source` is where the copy came from: "builtin" or an absolute path.
 */
type Entry = {
  dir: string; source?: string; mode: Activation; status: "enabling" | "enabled" | "removing" | "disabled"; artifacts: Artifact[];
};
type Ledger = { version: 1; createdHome: boolean; plugins: Record<string, Entry>; containers: Artifact[] };
const stateFiles = ["config.json", "cursor.json", "mcp.json"];

function ledger(): Ledger {
  const value = json(ledgerPath);
  const fail = (field: string): never => { throw new Error(ledgerPath + ": invalid " + field); };
  const path = (input: unknown): input is string =>
    typeof input === "string" && isAbsolute(input) && resolve(input) === input && dirname(input) !== input;
  const artifacts = (input: unknown, field: string, id?: string): Artifact[] => {
    if (!Array.isArray(input)) return fail(field);
    for (const [index, item] of input.entries()) {
      if (!record(item) || !path(item.path) || contains(home, item.path) || contains(item.path, home)) fail(field + "." + index);
      const entry = item as Record<string, unknown>;
      const valid = id === undefined ? entry.kind === "directory" || entry.kind === "empty-file"
        : (entry.kind === "file" && typeof entry.hash === "string" && /^[a-f0-9]{64}$/.test(entry.hash)) ||
          (entry.kind === "block" && typeof entry.text === "string" &&
           entry.text.startsWith("\n\n<!-- BEGIN t3-bridge:" + id + " -->\n") &&
           entry.text.endsWith("\n<!-- END t3-bridge:" + id + " -->\n"));
      if (!valid) fail(field + "." + index);
    }
    return input;
  };
  if (!record(value) || value.version !== 1 || typeof value.createdHome !== "boolean" || !record(value.plugins)) {
    return fail("version, createdHome or plugins");
  }
  const plugins: Ledger["plugins"] = Object.create(null);
  for (const [id, entry] of Object.entries(value.plugins)) {
    if (!identifier.test(id) || !record(entry) || !path(entry.dir) ||
        !["enabling", "enabled", "removing", "disabled"].includes(String(entry.status)) ||
        typeof entry.status !== "string" ||
        (entry.source !== undefined && entry.source !== "builtin" && !path(entry.source))) return fail("plugins." + id);
    plugins[id] = {
      dir: entry.dir,
      ...(entry.source === undefined ? {} : { source: entry.source as string }),
      mode: activation(entry.mode, () => fail("plugins." + id + ".mode")),
      status: entry.status as Entry["status"],
      artifacts: artifacts(entry.artifacts, "plugins." + id + ".artifacts", id),
    };
    if (entry.status === "disabled" && plugins[id].artifacts.length) fail("plugins." + id + ".artifacts");
  }
  return { version: 1, createdHome: value.createdHome, plugins, containers: artifacts(value.containers, "containers") };
}

function save(state: Ledger) { atomicJson(ledgerPath, state); }

function pluginSettings(id: string): Record<string, Setting> {
  const value = json(configPath);
  if (!record(value) || !record(value.plugins)) throw new Error(configPath + ": invalid plugins object");
  if (!Object.hasOwn(value.plugins, id)) return {};
  const settings = value.plugins[id];
  if (!record(settings) || Object.values(settings).some(value => !["string", "boolean", "number"].includes(typeof value))) {
    throw new Error(configPath + ": invalid settings for " + id);
  }
  return settings as Record<string, Setting>;
}

function stateParent() {
  if (!inspect(dirname(home))?.isDirectory()) throw new Error("Bridge state parent must be an existing directory: " + dirname(home));
  return dirname(home);
}

export function install() {
  lock(stateParent(), () => {
    const current = inspect(home);
    if (current && !current.isDirectory()) throw new Error(home + ": expected a directory");
    if (inspect(ledgerPath)) {
      ledger();
      if (!inspect(configPath)) atomicJson(configPath, { plugins: {} });
      return;
    }
    if (current && stateFiles.some(name => inspect(join(home, name)))) {
      throw new Error(home + ": existing bridge state files have no ledger");
    }
    if (!current) mkdirSync(home, { mode: 0o700 });
    save({ version: 1, createdHome: !current, plugins: {}, containers: [] });
    atomicJson(configPath, { plugins: {} });
  });
}

function targetPath(value: string) {
  const expanded = value.replace(/\$\{([A-Z_][A-Z0-9_]*)(?::-([^}]*))?\}/g, (_match, variable: string, fallback?: string) => {
    const result = process.env[variable] || fallback;
    if (result === undefined) throw new Error("Missing environment variable " + variable + " in target " + value);
    return result;
  }).replace(/^~(?=\/|$)/, homedir());
  if (!isAbsolute(expanded)) throw new Error("Target must be absolute: " + value);
  const target = resolve(expanded);
  if (contains(home, target) || contains(target, home)) throw new Error("Target overlaps bridge state: " + target);
  return target;
}

/**
 * One target path with the `ifExists` paths of its entries: an empty list writes it always; otherwise it is written when
 * one of those paths exists at the time of `enable`.
 */
type Target = { path: string; ifExists: string[] };

function targets() {
  const defaults = json(fileURLToPath(new URL("../config/targets.default.json", import.meta.url)));
  const override = inspect(join(home, "targets.json")) ? json(join(home, "targets.json")) : {};
  if (!record(defaults) || !record(override)) throw new Error("Invalid target configuration");
  const merged = { ...defaults, ...override };
  const text = (value: unknown): value is string => typeof value === "string" && value !== "";
  const entries = (key: string): Target[] => {
    const value = merged[key];
    if (!Array.isArray(value)) throw new Error("Invalid target configuration: " + key);
    const found = new Map<string, Target>();
    for (const [index, entry] of value.entries()) {
      let path: string, condition: string | undefined;
      if (text(entry)) path = targetPath(entry);
      else if (record(entry) && Object.keys(entry).sort().join() === "ifExists,path" && text(entry.path) && text(entry.ifExists)) {
        path = targetPath(entry.path);
        condition = targetPath(entry.ifExists);
      } else {
        throw new Error("Invalid target configuration: " + key + " entry " + index + ' must be a path or an object {"path", "ifExists"}');
      }
      // A path listed more than once is written when any of its entries applies.
      const previous = found.get(path);
      if (!previous) found.set(path, { path, ifExists: condition === undefined ? [] : [condition] });
      else if (condition === undefined) previous.ifExists = [];
      else if (previous.ifExists.length) previous.ifExists.push(condition);
    }
    return [...found.values()];
  };
  const commands = merged.providerCommands === undefined ? {} : merged.providerCommands;
  if (!record(commands) || Object.values(commands).some(command => typeof command !== "string" || command === "")) {
    throw new Error("Invalid target configuration: providerCommands");
  }
  return { skills: entries("skillFolders"), instructions: entries("instructionFiles"), commands: { ...commands } as Record<string, string> };
}

/** The targets `enable` writes now: the unconditional ones, and the conditional ones whose ifExists path exists. */
function applicable(list: Target[]) {
  return list.filter(target => !target.ifExists.length || target.ifExists.some(path => existsSync(path)));
}

/** The targets every command and hook request carries: every path expanded, conditional or not, and the command each T3 driver runs. */
export function requestTargets() {
  const { skills, instructions, commands } = targets();
  return { skillFolders: skills.map(target => target.path), instructionFiles: instructions.map(target => target.path), providerCommands: commands };
}

/** The first parent of `path`, from the root down, that is a symlink or not a directory, or undefined when there is none. */
function unsafeParent(path: string): string | undefined {
  const parent = dirname(path);
  if (parent === path) return;
  const above = unsafeParent(parent);
  if (above !== undefined) return above;
  const stat = inspect(parent);
  if (stat && !stat.isDirectory()) return parent;
}

function inspectParents(path: string) {
  const parent = unsafeParent(path);
  if (parent !== undefined) throw new Error(parent + ": symlink or non-directory parent");
}

/**
 * Whether `enable` writes the target with these paths under it. A conditional target with a symlink or non-directory parent
 * is skipped with a warning; an unconditional one fails as before.
 */
function writable(target: Target, paths: string[], warn: (message: string) => void) {
  if (!target.ifExists.length) return true;
  const parent = paths.map(unsafeParent).find(path => path !== undefined);
  if (parent === undefined) return true;
  warn("Skipped conditional target " + target.path + ": " + parent + ": symlink or non-directory parent");
  return false;
}

function hash(data: Buffer) { return createHash("sha256").update(data).digest("hex"); }

function collectSkill(source: string, destination: string, writes: Map<string, { bytes: Buffer; mode: number }>, folders: Set<string>) {
  const stat = inspect(source);
  if (stat?.isDirectory()) {
    folders.add(destination);
    for (const child of readdirSync(source)) collectSkill(join(source, child), join(destination, child), writes, folders);
  } else if (stat?.isFile()) {
    writes.set(destination, { bytes: readFileSync(source), mode: stat.mode & 0o777 });
  } else {
    throw new Error(source + ": skills must contain regular files and directories");
  }
}

function activationPlan(plugin: Manifest, mode: Activation, warn: (message: string) => void) {
  const folders = new Set<string>();
  const writes = new Map<string, { bytes: Buffer; mode: number }>();
  const blocks: { path: string; text: string }[] = [];
  if (mode === "manual" || !plugin.skills.length) return { folders: [], writes, blocks };
  const paths = targets();
  for (const target of applicable(paths.skills)) {
    const root = target.path;
    if (!writable(target, plugin.skills.map(skill => join(root, skill.name)), warn)) continue;
    for (const skill of plugin.skills) {
      const destination = join(root, skill.name);
      inspectParents(destination);
      if (inspect(destination)) throw new Error(destination + ": skill already exists");
      collectSkill(skill.path, destination, writes, folders);
    }
  }
  if (mode === "always") {
    const text = "\n\n<!-- BEGIN t3-bridge:" + plugin.id + " -->\n" +
      "At the start of every conversation, load and follow the " + plugin.entrySkill + " skill.\n" +
      "<!-- END t3-bridge:" + plugin.id + " -->\n";
    for (const target of applicable(paths.instructions)) {
      const path = target.path;
      if (!writable(target, [path], warn)) continue;
      inspectParents(path);
      const current = inspect(path);
      if (current && !current.isFile()) throw new Error(path + ": expected a regular instruction file");
      if (current) accessSync(path, constants.W_OK);
      const original = current ? readFileSync(path) : Buffer.alloc(0);
      if (original.includes("<!-- BEGIN t3-bridge:" + plugin.id + " -->")) throw new Error(path + ": bridge marker already exists");
      blocks.push({ path, text });
    }
  }
  const addParents = (path: string) => {
    inspectParents(path);
    for (let dir = dirname(path); !inspect(dir); dir = dirname(dir)) folders.add(dir);
  };
  for (const path of [...folders, ...writes.keys(), ...blocks.map(block => block.path)]) addParents(path);
  for (const path of [...folders, ...writes.keys(), ...blocks.map(block => block.path)]) {
    if (contains(home, path) || contains(path, home)) throw new Error("Activation overlaps bridge state: " + path);
  }
  for (const block of blocks) {
    if (writes.has(block.path) || folders.has(block.path)) throw new Error("Overlapping skill and instruction targets: " + block.path);
  }
  return { folders: [...folders].sort((a, b) => a.length - b.length), writes, blocks };
}

function remove(item: Artifact, warn: (message: string) => void): boolean {
  inspectParents(item.path);
  const current = inspect(item.path);
  if (!current) return true;
  if (item.kind === "directory" && current.isDirectory()) {
    if (readdirSync(item.path).length) return false;
    rmdirSync(item.path);
    return true;
  }
  if (current.isFile()) {
    const bytes = readFileSync(item.path);
    if (item.kind === "empty-file") {
      if (bytes.length) return false;
      unlinkSync(item.path);
      return true;
    }
    if (item.kind === "file" && hash(bytes) === item.hash) {
      unlinkSync(item.path);
      return true;
    }
    if (item.kind === "block") {
      const block = item.text.slice(2);
      const [, , begin, , end] = item.text.split("\n");
      const marker = bytes.indexOf(begin);
      if (marker < 0 && !bytes.includes(end)) return true;
      if (marker >= 0 && (marker === 0 || bytes[marker - 1] === 10) &&
          bytes.indexOf(block, marker) === marker && bytes.indexOf(begin, marker + 1) < 0 &&
          bytes.indexOf(end) === bytes.lastIndexOf(end)) {
        accessSync(item.path, constants.W_OK);
        const start = marker >= 2 && bytes[marker - 2] === 10 ? marker - 2 : marker;
        const before = bytes.subarray(0, start);
        const after = bytes.subarray(marker + Buffer.byteLength(block));
        const separator = before.length && after.length && before.at(-1) !== 10 && after[0] !== 10
          ? Buffer.from("\n") : Buffer.alloc(0);
        atomic(item.path, Buffer.concat([before, separator, after]), current.mode & 0o777);
        return true;
      }
    }
  }
  warn("Preserved modified path " + item.path);
  return true;
}

function cleanup(state: Ledger, entries: Entry[], warn: (message: string) => void) {
  const errors: string[] = [];
  const attempt = (artifact: Artifact) => {
    try { return remove(artifact, warn); }
    catch (error) {
      errors.push(artifact.path + ": " + (error as Error).message);
      return false;
    }
  };
  for (const entry of entries) entry.status = "removing";
  save(state);
  for (const entry of entries) {
    entry.artifacts = entry.artifacts.filter(item => !attempt(item));
    if (!entry.artifacts.length) entry.status = "disabled";
  }
  // An activation can share directories and instruction files with another one.
  const inUse = (item: Artifact) => Object.values(state.plugins).some(entry =>
    entry.artifacts.some(artifact => contains(item.path, artifact.path)));
  state.containers = [...state.containers].reverse().filter(item => inUse(item) || !attempt(item)).reverse();
  save(state);
  if (errors.length) throw new Error("Cleanup incomplete, retry after correcting:\n" + errors.join("\n"));
}

/** A built-in plugin's folder inside the installed package, or undefined when `name` names none. */
function builtin(name: string) {
  const dir = join(builtins, name);
  return identifier.test(name) && inspect(join(dir, "plugin.json"))?.isFile() ? dir : undefined;
}

/**
 * What `enable` was given: an existing path, else the name of a built-in plugin, else the id of a plugin enabled before,
 * which is copied again from where it first came from.
 */
function origin(input: string, state: Ledger): { dir: string; source: string } {
  if (inspect(resolve(input))) {
    const dir = realpathSync(resolve(input));
    const made = Object.keys(state.plugins).some(id => bridgeCopy(id, state.plugins[id]) && contains(realpathSync(join(copies, id)), dir));
    if (made) throw new Error(dir + ": a copy made by t3-bridge; enable the plugin by its name or original path");
    return { dir, source: dir };
  }
  const named = builtin(input);
  if (named) return { dir: named, source: "builtin" };
  const known = Object.hasOwn(state.plugins, input) ? state.plugins[input] : undefined;
  if (!known) throw new Error("No plugin folder or built-in plugin named " + input);
  if (known.source === undefined) return { dir: known.dir, source: known.dir };
  if (known.source === "builtin") {
    const dir = builtin(input);
    if (!dir) throw new Error(input + " is no longer a built-in plugin");
    return { dir, source: "builtin" };
  }
  return { dir: known.source, source: known.source };
}

/** Replaces the copy of plugin `id` with the folder `dir`; links are copied as the files they point to. */
function copyPlugin(id: string, dir: string) {
  const copy = join(copies, id);
  mkdirSync(copies, { recursive: true, mode: 0o700 });
  rmSync(copy, { recursive: true, force: true });
  cpSync(dir, copy, { recursive: true, dereference: true, filter: path => path === dir || !path.endsWith(sep + ".git") });
  return copy;
}

/** Removes the copy of plugin `id`, and the copies folder once it is empty. */
function removeCopy(id: string) {
  rmSync(join(copies, id), { recursive: true, force: true });
  if (inspect(copies) && !readdirSync(copies).length) rmdirSync(copies);
}

/**
 * Whether `entry` runs from a copy that t3-bridge made: only entries with a `source` do. An entry without one was enabled by
 * path, by an earlier version or in place, and its folder is the author's own, even when it is `$T3_BRIDGE_HOME/plugins/<id>`.
 */
function bridgeCopy(id: string, entry: Entry | undefined) {
  const copy = join(copies, id);
  return entry?.source !== undefined && inspect(copy) !== undefined && (entry.dir === copy || entry.dir === realpathSync(copy));
}

/** Removes the copy that `entry` ran from once the plugin is disabled; a folder t3-bridge did not copy is never removed. */
function discardCopy(id: string, entry: Entry | undefined) {
  if (entry?.status === "disabled" && bridgeCopy(id, entry)) removeCopy(id);
}

/** After `disable` ran the plugin's own `plugin.disabled` hook from its copy, removes that copy. */
export function discard(id: string) {
  lock(stateParent(), () => {
    const state = ledger();
    discardCopy(id, state.plugins[id]);
  });
}

export function enable(input: string, override: Activation | undefined, warn: (message: string) => void) {
  let result: Manifest | undefined;
  lock(stateParent(), () => {
    const state = ledger();
    const from = origin(input, state);
    const original = loadManifest(from.dir);
    const previous = state.plugins[original.id];
    if (previous?.status === "enabled") {
      if ((previous.source ?? previous.dir) !== from.source || (override !== undefined && override !== previous.mode)) {
        throw new Error(original.id + " is enabled; disable it before changing its path or activation");
      }
      return;
    }
    if (previous && previous.status !== "disabled") cleanup(state, [previous], warn);
    // A folder that already is where the copy would go is enabled in place, as before copies, and never copied onto itself.
    const destination = join(copies, original.id);
    if (inspect(destination) && realpathSync(destination) === original.dir) {
      result = activate(state, original, undefined, override, warn);
      return;
    }
    const copy = copyPlugin(original.id, from.dir);
    try {
      const plugin = loadManifest(copy);
      if (plugin.id !== original.id) throw new Error(copy + ": plugin id changed while it was copied");
      result = activate(state, plugin, from.source, override, warn);
    } finally {
      // A failed activation that left artifacts to retry keeps the copy until then.
      const entry = state.plugins[original.id];
      if (!result && (entry?.status ?? "disabled") === "disabled") removeCopy(original.id);
    }
  });
  return result;
}

function activate(state: Ledger, plugin: Manifest, source: string | undefined, override: Activation | undefined, warn: (message: string) => void) {
  const mode = override ?? plugin.activation;
  if (plugin.skills.length && mode !== "auto" && !plugin.entrySkill) throw new Error(plugin.id + ": " + mode + " requires entrySkill");
  configuration(plugin, pluginSettings(plugin.id));
  const plan = activationPlan(plugin, mode, warn);
  const entry: Entry = { dir: plugin.dir, ...(source === undefined ? {} : { source }), mode, status: "enabling", artifacts: [] };
  state.plugins[plugin.id] = entry;
  save(state);
  const apply = (bucket: Artifact[], item: Artifact, write: () => void) => {
    bucket.push(item);
    save(state);
    write();
  };
  try {
    for (const path of plan.folders) apply(state.containers, { kind: "directory", path }, () => mkdirSync(path));
    for (const [path, { bytes, mode }] of plan.writes) {
      apply(entry.artifacts, { kind: "file", path, hash: hash(bytes) }, () => atomic(path, bytes, mode));
    }
    for (const block of plan.blocks) {
      const current = inspect(block.path);
      if (current && !current.isFile()) throw new Error(block.path + ": expected a regular instruction file");
      const original = current ? readFileSync(block.path) : Buffer.alloc(0);
      if (original.includes("<!-- BEGIN t3-bridge:" + plugin.id + " -->")) {
        throw new Error(block.path + ": bridge marker already exists");
      }
      if (!current && !state.containers.some(item => item.path === block.path)) {
        state.containers.push({ kind: "empty-file", path: block.path });
      }
      apply(entry.artifacts, { kind: "block", path: block.path, text: block.text }, () =>
        atomic(block.path, Buffer.concat([original, Buffer.from(block.text)]), current ? current.mode & 0o777 : 0o600));
    }
    entry.status = "enabled";
    save(state);
    return plugin;
  } catch (error) {
    try { cleanup(state, [entry], warn); }
    catch (cleanupError) { throw new Error((error as Error).message + "\n" + (cleanupError as Error).message); }
    throw error;
  }
}

export function disable(id: string, warn: (message: string) => void) {
  let directory: string | undefined;
  lock(stateParent(), () => {
    const state = ledger();
    const entry = state.plugins[id];
    if (!entry) throw new Error("Unknown plugin " + id);
    if (entry.status === "enabled") directory = entry.dir;
    cleanup(state, [entry], warn);
  });
  return directory;
}

export function status() {
  return Object.entries(ledger().plugins).flatMap(([id, entry]) =>
    entry.status === "disabled" ? [] : [{ id, dir: entry.dir, activation: entry.mode, status: entry.status }]);
}

export function enabled(warn?: (message: string) => void) {
  return status().filter(item => item.status === "enabled").flatMap(item => {
    try {
      const plugin = loadManifest(item.dir);
      if (plugin.id !== item.id) throw new Error(item.dir + ": plugin id changed since enable");
      return [{ ...item, plugin, config: configuration(plugin, pluginSettings(item.id)) }];
    } catch (error) {
      if (!warn) throw error;
      warn((error as Error).message);
      return [];
    }
  });
}

export async function uninstall(
  warn: (message: string) => void,
  onDisabled: (invocation: ReturnType<typeof enabled>[number]) => Promise<void>,
) {
  const releaseState = acquireLock(stateParent());
  try {
    if (!inspect(ledgerPath)) return;
    const releaseHome = acquireLock(home, true);
    try {
      const state = ledger();
      const invocations = enabled(warn);
      cleanup(state, Object.values(state.plugins), warn);
      await Promise.all(invocations.map(onDisabled));
      removeInstallation(state, warn);
    } finally {
      releaseHome();
    }
  } finally {
    releaseState();
  }
}

function removeInstallation(state: Ledger, warn: (message: string) => void) {
  for (const [id, entry] of Object.entries(state.plugins)) discardCopy(id, entry);
  for (const name of stateFiles) {
    const path = join(home, name);
    inspectParents(path);
    if (inspect(path)?.isFile()) unlinkSync(path);
  }
  unlinkSync(ledgerPath);
  if (!readdirSync(home).length) {
    if (state.createdHome) rmdirSync(home);
  } else warn("Preserved remaining contents in " + home);
}
