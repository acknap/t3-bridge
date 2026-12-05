import { accessSync, constants, mkdirSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { atomic, atomicJson, contains, inspect, json, acquireLock, lock, record } from "./files.js";
import { activation, configuration, identifier, loadManifest, type Activation, type Manifest, type Setting } from "./manifest.js";

export const home = resolve(process.env.T3_BRIDGE_HOME ?? join(homedir(), ".t3-bridge"));
const ledgerPath = join(home, "ledger.json");
const configPath = join(home, "config.json");

type Artifact =
  | { kind: "file"; path: string; hash: string }
  | { kind: "block"; path: string; text: string }
  | { kind: "empty-file"; path: string }
  | { kind: "directory"; path: string };
type Entry = { dir: string; mode: Activation; status: "enabling" | "enabled" | "removing" | "disabled"; artifacts: Artifact[] };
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
        typeof entry.status !== "string") return fail("plugins." + id);
    plugins[id] = {
      dir: entry.dir,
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

function targets() {
  const defaults = json(fileURLToPath(new URL("../config/targets.default.json", import.meta.url)));
  const override = inspect(join(home, "targets.json")) ? json(join(home, "targets.json")) : {};
  if (!record(defaults) || !record(override)) throw new Error("Invalid target configuration");
  const merged = { ...defaults, ...override };
  const paths = (key: string) => {
    const value = merged[key];
    if (!Array.isArray(value) || value.some(entry => typeof entry !== "string")) {
      throw new Error("Invalid target configuration: " + key);
    }
    return [...new Set(value.map(targetPath))];
  };
  return { skills: paths("skillFolders"), instructions: paths("instructionFiles") };
}

function inspectParents(path: string) {
  const parent = dirname(path);
  if (parent === path) return;
  inspectParents(parent);
  const stat = inspect(parent);
  if (stat && !stat.isDirectory()) throw new Error(parent + ": symlink or non-directory parent");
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

function activationPlan(plugin: Manifest, mode: Activation) {
  const folders = new Set<string>();
  const writes = new Map<string, { bytes: Buffer; mode: number }>();
  const blocks: { path: string; text: string }[] = [];
  if (mode === "manual" || !plugin.skills.length) return { folders: [], writes, blocks };
  const paths = targets();
  for (const root of paths.skills) {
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
    for (const path of paths.instructions) {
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

export function enable(input: string, override: Activation | undefined, warn: (message: string) => void) {
  let result: Manifest | undefined;
  lock(stateParent(), () => {
    const state = ledger();
    const known = Object.hasOwn(state.plugins, input) && !inspect(resolve(input)) ? state.plugins[input] : undefined;
    const plugin = loadManifest(known?.dir ?? resolve(input));
    const previous = state.plugins[plugin.id];
    if (previous?.status === "enabled") {
      if (previous.dir !== plugin.dir || (override !== undefined && override !== previous.mode)) {
        throw new Error(plugin.id + " is enabled; disable it before changing its path or activation");
      }
      return;
    }
    if (previous && previous.status !== "disabled") cleanup(state, [previous], warn);
    const mode = override ?? plugin.activation;
    if (plugin.skills.length && mode !== "auto" && !plugin.entrySkill) throw new Error(plugin.id + ": " + mode + " requires entrySkill");
    configuration(plugin, pluginSettings(plugin.id));
    const plan = activationPlan(plugin, mode);
    const entry: Entry = { dir: plugin.dir, mode, status: "enabling", artifacts: [] };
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
      result = plugin;
    } catch (error) {
      try { cleanup(state, [entry], warn); }
      catch (cleanupError) { throw new Error((error as Error).message + "\n" + (cleanupError as Error).message); }
      throw error;
    }
  });
  return result;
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
