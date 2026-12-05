import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type Env = Record<string, string | undefined>;

/** Root of the installed package (works from both `src/` and `dist/`). */
export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export type Activation = "always" | "auto" | "manual";
export const ACTIVATIONS: readonly Activation[] = ["always", "auto", "manual"];

export type ConfigValue = string | number | boolean;

export interface PluginRecord {
  id: string;
  /** Absolute path of the plugin folder. */
  dir: string;
  enabled: boolean;
  /** User override of the plugin's declared activation. */
  activation?: Activation;
  /** Absolute project paths; empty means global scope. */
  projects: string[];
  /** Values for the plugin's declared config keys. */
  config: Record<string, ConfigValue>;
}

export interface Config {
  version: 1;
  plugins: Record<string, PluginRecord>;
}

/** One change t3-bridge made on disk, recorded so removal is exact. */
export type LedgerItem =
  | { kind: "dir"; path: string }
  | { kind: "created-dir"; path: string }
  | { kind: "created-file"; path: string }
  | { kind: "insert"; path: string; text: string };

export interface Ledger {
  version: 1;
  plugins: Record<string, LedgerItem[]>;
}

export function userHome(env: Env = process.env): string {
  const home = env.HOME;
  return home !== undefined && home !== "" ? home : homedir();
}

export function expandHome(path: string, env: Env = process.env): string {
  if (path === "~") return userHome(env);
  if (path.startsWith("~/")) return join(userHome(env), path.slice(2));
  return path;
}

export function bridgeHome(env: Env = process.env): string {
  const value = env.T3_BRIDGE_HOME;
  if (value !== undefined && value !== "") return resolve(expandHome(value, env));
  return join(userHome(env), ".t3-bridge");
}

export const configPath = (env: Env = process.env) => join(bridgeHome(env), "config.json");
export const ledgerPath = (env: Env = process.env) => join(bridgeHome(env), "ledger.json");
export const logsDir = (env: Env = process.env) => join(bridgeHome(env), "logs");
export const dataDir = (id: string, env: Env = process.env) => join(bridgeHome(env), "data", id);

export class BridgeError extends Error {}

export function isInstalled(env: Env = process.env): boolean {
  return existsSync(configPath(env));
}

export function requireInstalled(env: Env = process.env): void {
  if (!isInstalled(env)) {
    throw new BridgeError(`t3-bridge is not installed in ${bridgeHome(env)}. Run "t3-bridge install" first.`);
  }
}

/** Write a file through a temporary sibling and a rename, so readers never see half a file. */
export function writeFileAtomic(path: string, content: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, path);
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function readConfig(env: Env = process.env): Config {
  requireInstalled(env);
  const config = readJson<Config>(configPath(env));
  config.plugins ??= {};
  return config;
}

export function writeConfig(config: Config, env: Env = process.env): void {
  writeFileAtomic(configPath(env), `${JSON.stringify(config, null, 2)}\n`);
}

export function readLedger(env: Env = process.env): Ledger {
  const path = ledgerPath(env);
  if (!existsSync(path)) return { version: 1, plugins: {} };
  const ledger = readJson<Ledger>(path);
  ledger.plugins ??= {};
  return ledger;
}

export function writeLedger(ledger: Ledger, env: Env = process.env): void {
  writeFileAtomic(ledgerPath(env), `${JSON.stringify(ledger, null, 2)}\n`);
}

export function enabledPlugins(config: Config): PluginRecord[] {
  return Object.values(config.plugins)
    .filter((record) => record.enabled)
    .sort((a, b) => a.id.localeCompare(b.id));
}
