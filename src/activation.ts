import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { type Activation, BridgeError, type Env, type Ledger, type LedgerItem, type PluginRecord } from "./home.ts";
import type { Manifest } from "./manifest.ts";
import { type Targets, globalLocations, projectLocations } from "./targets.ts";

export interface ApplyReport {
  activation: Activation;
  /** Paths created or changed, for the user to see. */
  changed: string[];
  /** Places t3-bridge deliberately left alone, with the reason. */
  skipped: { path: string; reason: string }[];
  items: LedgerItem[];
}

export const blockBegin = (id: string) => `<!-- BEGIN t3-bridge:${id} -->`;
export const blockEnd = (id: string) => `<!-- END t3-bridge:${id} -->`;

export function instructionBlock(id: string, entrySkill: string): string {
  return [
    blockBegin(id),
    `At the start of every conversation, load and follow the skill \`${entrySkill}\`.`,
    `It was installed by the t3-bridge plugin \`${id}\`; \`t3-bridge disable ${id}\` removes this block.`,
    blockEnd(id),
  ].join("\n");
}

/** Text that appends `body` to a file whose current content is `existing`, starting on its own line. */
function appendText(existing: string, body: string): string {
  if (existing === "") return `${body}\n`;
  return `${existing.endsWith("\n") ? "\n" : "\n\n"}${body}\n`;
}

const within = (parent: string, child: string) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

function git(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
}

function isTracked(root: string, file: string): boolean {
  return git(root, ["ls-files", "--error-unmatch", "--", relative(root, file)]) !== undefined;
}

function gitExcludeFile(root: string): string | undefined {
  if (git(root, ["rev-parse", "--is-inside-work-tree"]) !== "true") return undefined;
  const path = git(root, ["rev-parse", "--git-path", "info/exclude"]);
  return path === undefined ? undefined : resolve(root, path);
}

function gitRoot(dir: string): string | undefined {
  return git(dir, ["rev-parse", "--show-toplevel"]);
}

/** Create `dir` and record every directory level that did not exist before. */
function ensureDir(dir: string, items: LedgerItem[]): void {
  const missing: string[] = [];
  let current = resolve(dir);
  while (!existsSync(current)) {
    missing.unshift(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const path of missing) {
    mkdirSync(path);
    items.push({ kind: "created-dir", path });
  }
}

function insertIntoFile(path: string, body: string, items: LedgerItem[]): void {
  if (!existsSync(path)) {
    ensureDir(dirname(path), items);
    writeFileSync(path, "", { mode: 0o644 });
    items.push({ kind: "created-file", path });
  }
  const text = appendText(readFileSync(path, "utf8"), body);
  appendFileSync(path, text);
  items.push({ kind: "insert", path, text });
}

/**
 * Install a plugin's skills and instruction blocks according to its activation and scope.
 * Nothing is changed when a conflict is found; a failure part-way undoes what was done.
 */
export function applyPlugin(record: PluginRecord, manifest: Manifest, targets: Targets, ledger: Ledger, env: Env = process.env): ApplyReport {
  const activation = record.activation ?? manifest.activation;
  const report: ApplyReport = { activation, changed: [], skipped: [], items: [] };
  if (manifest.skills.length === 0 || activation === "manual") return report;

  const scopes =
    record.projects.length === 0
      ? [{ root: undefined as string | undefined, ...globalLocations(targets, env) }]
      : record.projects.map((project) => ({ root: project, ...projectLocations(targets, project, env) }));

  // Check everything before touching anything.
  const conflicts: string[] = [];
  for (const scope of scopes) {
    for (const folder of scope.skillFolders) {
      for (const skill of manifest.skills) {
        const dest = resolve(folder, skill.name);
        if (existsSync(dest)) conflicts.push(`${dest} already exists`);
      }
    }
    if (activation === "always") {
      for (const file of scope.instructionFiles) {
        if (existsSync(file) && readFileSync(file, "utf8").includes(blockBegin(manifest.id))) {
          conflicts.push(`${file} already contains a t3-bridge block for "${manifest.id}"`);
        }
      }
    }
  }
  if (conflicts.length > 0) {
    throw new BridgeError(`cannot enable "${manifest.id}": ${conflicts.join("; ")}. Nothing was changed.`);
  }

  const items = report.items;
  try {
    for (const scope of scopes) {
      const createdInProject: string[] = [];
      for (const folder of scope.skillFolders) {
        ensureDir(folder, items);
        for (const skill of manifest.skills) {
          const dest = resolve(folder, skill.name);
          cpSync(skill.dir, dest, { recursive: true, errorOnExist: true, force: false });
          items.push({ kind: "dir", path: dest });
          report.changed.push(dest);
          createdInProject.push(`${dest}${sep}`);
        }
      }
      if (activation === "always" && manifest.entrySkill !== undefined) {
        for (const file of scope.instructionFiles) {
          if (scope.root !== undefined && existsSync(file)) {
            const root = gitRoot(scope.root);
            if (root !== undefined && isTracked(root, file)) {
              report.skipped.push({ path: file, reason: "the file is tracked by Git, and t3-bridge never edits tracked files" });
              continue;
            }
          }
          const existed = existsSync(file);
          insertIntoFile(file, instructionBlock(manifest.id, manifest.entrySkill), items);
          report.changed.push(file);
          if (!existed) createdInProject.push(file);
        }
      }
      if (scope.root !== undefined && createdInProject.length > 0) {
        const root = gitRoot(scope.root);
        const exclude = root === undefined ? undefined : gitExcludeFile(root);
        if (root !== undefined && exclude !== undefined) {
          const lines = createdInProject.map((path) => `/${relative(root, path).split(sep).join("/")}${path.endsWith(sep) ? "/" : ""}`);
          insertIntoFile(exclude, [`# t3-bridge:${manifest.id}`, ...lines].join("\n"), items);
          report.changed.push(exclude);
        }
      }
    }
  } catch (error) {
    removeItems(manifest.id, items, ledger);
    throw error;
  }
  return report;
}

/**
 * Undo recorded changes, newest first. A created file or directory that still holds another plugin's
 * changes is handed over to that plugin; anything else that is not empty is left in place.
 */
export function removeItems(pluginId: string, items: LedgerItem[], ledger: Ledger): string[] {
  const warnings: string[] = [];
  const others = () =>
    Object.entries(ledger.plugins).filter(([id]) => id !== pluginId) as [string, LedgerItem[]][];
  for (const item of [...items].reverse()) {
    switch (item.kind) {
      case "dir":
        rmSync(item.path, { recursive: true, force: true });
        break;
      case "insert": {
        if (!existsSync(item.path)) break;
        const content = readFileSync(item.path, "utf8");
        const index = content.lastIndexOf(item.text);
        if (index === -1) {
          warnings.push(`${item.path}: the text t3-bridge added was changed by someone else and was left in place`);
          break;
        }
        writeFileSync(item.path, content.slice(0, index) + content.slice(index + item.text.length));
        break;
      }
      case "created-file": {
        if (!existsSync(item.path)) break;
        if (readFileSync(item.path, "utf8") === "") {
          unlinkSync(item.path);
          break;
        }
        const heir = others().find(([, list]) => list.some((other) => other.kind === "insert" && other.path === item.path));
        if (heir) heir[1].unshift(item);
        else warnings.push(`${item.path}: created by t3-bridge but now holds other content, so it was kept`);
        break;
      }
      case "created-dir": {
        if (!existsSync(item.path)) break;
        if (readdirSync(item.path).length === 0) {
          rmdirSync(item.path);
          break;
        }
        const heir = others().find(([, list]) => list.some((other) => other.kind !== "created-dir" && within(item.path, other.path)));
        if (heir) heir[1].unshift(item);
        break;
      }
    }
  }
  return warnings;
}
