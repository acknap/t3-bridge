import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type Activation = "always" | "auto" | "manual";

export interface PluginEntry {
  /** Absolute path of the plugin folder. */
  path: string;
  /** Absolute project folders, or absent for global scope. */
  projects?: string[];
  /** The user's override of the plugin's declared activation. */
  activation?: Activation;
}

export interface Config {
  plugins: Record<string, PluginEntry>;
}

export type LedgerEntry =
  | { plugin: string; kind: "mkdir"; path: string }
  | { plugin: string; kind: "copy"; path: string }
  | { plugin: string; kind: "file"; path: string }
  | { plugin: string; kind: "text"; path: string; text: string };

export interface Ledger {
  entries: LedgerEntry[];
}

export class BridgeError extends Error {}

/** The user's home folder, honouring HOME so tests and other users can point it elsewhere. */
export function userHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME && env.HOME.length > 0 ? env.HOME : homedir();
}

export function bridgeHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.T3_BRIDGE_HOME && env.T3_BRIDGE_HOME.length > 0
    ? resolve(env.T3_BRIDGE_HOME)
    : join(userHome(env), ".t3-bridge");
}

/** Root of the installed package (holds config/, templates/, examples/). */
export function packageRoot(): string {
  // src/home.ts and dist/home.js both sit one level below the package root.
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** Write JSON through a temporary file and a rename, so a crash never leaves half a file. */
export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, path);
}

export function isInstalled(env: NodeJS.ProcessEnv = process.env): boolean {
  return existsSync(join(bridgeHome(env), "config.json"));
}

export function requireInstalled(env: NodeJS.ProcessEnv = process.env): void {
  if (!isInstalled(env)) {
    throw new BridgeError("t3-bridge is not installed. Run: t3-bridge install");
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  requireInstalled(env);
  return readJson<Config>(join(bridgeHome(env), "config.json"));
}

export function saveConfig(config: Config, env: NodeJS.ProcessEnv = process.env): void {
  writeJsonAtomic(join(bridgeHome(env), "config.json"), config);
}

export function loadLedger(env: NodeJS.ProcessEnv = process.env): Ledger {
  requireInstalled(env);
  return readJson<Ledger>(join(bridgeHome(env), "ledger.json"));
}

export function saveLedger(ledger: Ledger, env: NodeJS.ProcessEnv = process.env): void {
  writeJsonAtomic(join(bridgeHome(env), "ledger.json"), ledger);
}

/** Per-plugin folder for data a plugin wants to keep, for example a journal file. */
export function pluginDataDir(id: string, env: NodeJS.ProcessEnv = process.env): string {
  const dir = join(bridgeHome(env), "data", id);
  mkdirSync(dir, { recursive: true });
  return dir;
}
