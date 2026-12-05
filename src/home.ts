import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Activation } from './manifest.js';

export const home = resolve(process.env.T3_BRIDGE_HOME ?? join(homedir(), '.t3-bridge'));
export const stateFile = join(home, 'config.json');

export type Artifact =
  | { kind: 'skill'; path: string; hash: string }
  | { kind: 'instruction'; path: string; block: string };

export type Enabled = {
  id: string;
  dir: string;
  activation: Activation;
  artifacts: Artifact[];
};
export type State = { version: 1; enabled: Enabled[]; directories: string[]; instructions: string[] };

export function errorCode(error: unknown) {
  return (error as NodeJS.ErrnoException).code;
}

export async function readOptional(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

export async function readState(): Promise<State> {
  const raw = await readOptional(stateFile);
  if (!raw) throw new Error('Run t3-bridge install first');
  const state = JSON.parse(raw.toString()) as State;
  if (state.version !== 1) throw new Error('Unsupported bridge state version');
  return state;
}

export async function atomicWrite(path: string, value: string | Buffer, mode = 0o600) {
  const temporary = join(dirname(path), '.t3-bridge-' + randomUUID());
  try {
    await writeFile(temporary, value, { flag: 'wx', mode: 0o600 });
    await chmod(temporary, mode & 0o777);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function saveState(state: State) {
  return atomicWrite(stateFile, JSON.stringify(state, null, 2) + '\n');
}

export async function install() {
  await mkdir(home, { recursive: true, mode: 0o700 });
  await withLock('state', async () => {
    if (!await readOptional(stateFile)) {
      await saveState({ version: 1, enabled: [], directories: [], instructions: [] });
    }
  });
}

export async function withLock<T>(name: string, action: () => Promise<T>): Promise<T> {
  const path = join(home, name + '.lock');
  const lock = await open(path, 'wx', 0o600).catch((error: unknown) => {
    if (errorCode(error) === 'EEXIST') throw new Error(`Bridge ${name} lock exists: ${path}`);
    if (errorCode(error) === 'ENOENT') throw new Error('Run t3-bridge install first');
    throw error;
  });
  try {
    await lock.writeFile(String(process.pid));
    return await action();
  } finally {
    await lock.close();
    await rm(path);
  }
}

export async function ensureDirectory(path: string, created: string[]) {
  try {
    const info = await lstat(path);
    if (!info.isDirectory()) throw new Error(`Expected directory: ${path}`);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
    await ensureDirectory(dirname(path), created);
    await mkdir(path);
    created.push(path);
  }
}

export async function removeEmptyDirectory(path: string) {
  try {
    await rmdir(path);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return true;
    if (errorCode(error) !== 'ENOTEMPTY') throw error;
    return false;
  }
}
