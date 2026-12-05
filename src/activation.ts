import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { type Activation, BridgeError, type LedgerEntry, loadLedger, saveLedger } from "./home.ts";
import { type Plugin, skillNames } from "./manifest.ts";
import { loadTargets, type Targets } from "./targets.ts";

export const BEGIN = (id: string) => `<!-- BEGIN t3-bridge:${id} -->`;
export const END = (id: string) => `<!-- END t3-bridge:${id} -->`;

export function blockText(id: string, entrySkill: string): string {
  return [
    BEGIN(id),
    `At the start of every conversation, load and follow the skill \`${entrySkill}\` (added by the t3-bridge plugin \`${id}\`).`,
    END(id),
    "",
  ].join("\n");
}

/** The entry skill the activation needs: the declared one, or the only skill there is. */
export function entrySkillOf(plugin: Plugin, activation: Activation): string | undefined {
  if (activation === "auto") return undefined;
  const names = skillNames(plugin);
  if (names.length === 0) return undefined;
  if (plugin.manifest.entrySkill) return plugin.manifest.entrySkill;
  if (names.length === 1) return names[0];
  throw new BridgeError(
    `plugin ${plugin.manifest.id}: activation "${activation}" needs "entrySkill" in plugin.json (skills: ${names.join(", ")})`,
  );
}

export interface ApplyResult {
  /** Human-readable notes, for example an instruction file that was skipped. */
  notes: string[];
}

function isTracked(projectDir: string, path: string): boolean {
  try {
    execFileSync("git", ["-C", projectDir, "ls-files", "--error-unmatch", "--", relative(projectDir, path)], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function gitDir(projectDir: string): string | undefined {
  try {
    const out = execFileSync("git", ["-C", projectDir, "rev-parse", "--absolute-git-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.trim();
  } catch {
    return undefined;
  }
}

/**
 * Records every change it makes, so removal can undo exactly those changes later.
 * Nothing is written until `plan` has checked that every change is possible.
 */
class Changes {
  readonly entries: LedgerEntry[] = [];
  private readonly id: string;
  constructor(id: string) {
    this.id = id;
  }

  /** mkdir -p, recording each folder it had to create. */
  mkdirs(path: string): void {
    const missing: string[] = [];
    let current = resolve(path);
    while (!existsSync(current)) {
      missing.unshift(current);
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
    for (const dir of missing) {
      mkdirSync(dir);
      this.entries.push({ plugin: this.id, kind: "mkdir", path: dir });
    }
  }

  copyDir(from: string, to: string): void {
    this.mkdirs(dirname(to));
    cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
    this.entries.push({ plugin: this.id, kind: "copy", path: to });
  }

  /** Appends text to a file, creating the file (and its folders) when missing. */
  append(path: string, text: string): void {
    if (!existsSync(path)) {
      this.mkdirs(dirname(path));
      writeFileSync(path, text);
      this.entries.push({ plugin: this.id, kind: "file", path });
      return;
    }
    const current = readFileSync(path, "utf8");
    const added = current.length > 0 && !current.endsWith("\n") ? `\n${text}` : text;
    writeFileSync(path, current + added);
    this.entries.push({ plugin: this.id, kind: "text", path, text: added });
  }
}

export interface Scope {
  /** Absolute project folder, or undefined for the agents' user-level folders. */
  project?: string;
}

/**
 * Installs a plugin's skills and, for `always`, its instruction block. Returns the ledger entries it added.
 * Fails without changing anything when a target skill folder already exists.
 */
export function applyPlugin(
  plugin: Plugin,
  activation: Activation,
  scope: Scope,
  env: NodeJS.ProcessEnv = process.env,
  targets: Targets = loadTargets(env),
): { entries: LedgerEntry[]; notes: string[] } {
  const id = plugin.manifest.id;
  const notes: string[] = [];
  const names = activation === "manual" ? [] : skillNames(plugin);
  const entrySkill = entrySkillOf(plugin, activation);
  const project = scope.project;
  const skillFolders = project ? targets.projectSkillFolders.map((folder) => join(project, folder)) : targets.skillFolders;
  const instructionFiles = project
    ? targets.projectInstructionFiles.map((file) => join(project, file))
    : targets.instructionFiles;

  // Check first, write second: a conflict must leave everything untouched.
  for (const folder of skillFolders) {
    for (const name of names) {
      const destination = join(folder, name);
      if (existsSync(destination)) {
        throw new BridgeError(
          `plugin ${id}: skill "${name}" already exists at ${destination}; it was not added by this plugin, so nothing was changed`,
        );
      }
    }
  }
  const blockFiles: string[] = [];
  if (activation === "always" && entrySkill) {
    for (const file of instructionFiles) {
      if (existsSync(file) && readFileSync(file, "utf8").includes(BEGIN(id))) {
        throw new BridgeError(`plugin ${id}: ${file} already holds a t3-bridge block for this plugin; nothing was changed`);
      }
      if (project && existsSync(file) && isTracked(project, file)) {
        notes.push(`skipped ${file}: it is tracked by Git, and t3-bridge never edits tracked files ("always" is not delivered there)`);
        continue;
      }
      blockFiles.push(file);
    }
  }

  const changes = new Changes(id);
  const source = plugin.manifest.skills ? join(plugin.dir, plugin.manifest.skills) : "";
  for (const folder of skillFolders) {
    for (const name of names) changes.copyDir(join(source, name), join(folder, name));
  }
  if (entrySkill) for (const file of blockFiles) changes.append(file, blockText(id, entrySkill));

  if (project && changes.entries.length > 0) {
    const git = gitDir(project);
    if (git) {
      // Exclude the top-most paths t3-bridge created, so nothing it added shows up in `git status`.
      const created = changes.entries.filter((entry) => entry.kind !== "text").map((entry) => entry.path);
      const topMost = created.filter(
        (path) => !created.some((other) => other !== path && path.startsWith(other + sep)),
      );
      const lines = topMost.map((path) => `/${relative(project, path).split(sep).join("/")}`);
      if (lines.length > 0) {
        changes.append(join(git, "info", "exclude"), `${lines.join("\n")}\n`);
      }
    } else {
      notes.push(`${project} is not a Git repository; created files are not excluded from Git`);
    }
  }
  return { entries: changes.entries, notes };
}

/** Undoes ledger entries in reverse order. Returns notes about anything that could not be undone exactly. */
export function undo(entries: LedgerEntry[]): string[] {
  const notes: string[] = [];
  for (const entry of [...entries].reverse()) {
    switch (entry.kind) {
      case "copy":
        rmSync(entry.path, { recursive: true, force: true });
        break;
      case "file":
        rmSync(entry.path, { force: true });
        break;
      case "text": {
        if (!existsSync(entry.path)) {
          notes.push(`${entry.path} no longer exists; nothing to remove`);
          break;
        }
        const current = readFileSync(entry.path, "utf8");
        const at = current.lastIndexOf(entry.text);
        if (at === -1) {
          notes.push(`${entry.path}: the text t3-bridge added was changed by someone else; left as is`);
          break;
        }
        writeFileSync(entry.path, current.slice(0, at) + current.slice(at + entry.text.length));
        break;
      }
      case "mkdir":
        if (existsSync(entry.path) && readdirSync(entry.path).length === 0) rmdirSync(entry.path);
        break;
    }
  }
  return notes;
}

export function recordEntries(entries: LedgerEntry[], env: NodeJS.ProcessEnv = process.env): void {
  const ledger = loadLedger(env);
  ledger.entries.push(...entries);
  saveLedger(ledger, env);
}

/** Removes everything the ledger says was added for this plugin. */
export function removePlugin(id: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const ledger = loadLedger(env);
  const mine = ledger.entries.filter((entry) => entry.plugin === id);
  const notes = undo(mine);
  ledger.entries = ledger.entries.filter((entry) => entry.plugin !== id);
  saveLedger(ledger, env);
  return notes;
}
