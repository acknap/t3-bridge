// T3's view of a run's sessions. Its state database, next to its settings (<T3 home>/userdata/statev2.sqlite), is
// read only, never written: no T3 RPC lists the sessions of an instance across threads.
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { exists } from "./common.mjs";

export const SESSIONS = "orchestration_v2_projection_provider_sessions";
export const BINDINGS = "orchestration_v2_projection_provider_session_bindings";
export const OUTBOX = "orchestration_v2_effect_outbox";

export const databasePath = settingsPath => join(dirname(settingsPath), "statev2.sqlite");

/** Runs `fn` with a read-only connection to T3's database; throws when it does not exist or cannot be read. */
export async function reading(path, fn) {
  if (!exists(path)) throw new Error("T3's database " + path + " does not exist");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try { return fn(db); }
  finally { db.close(); }
}

/** Every thread binding of a session of exactly provider instance `instance`: [{thread, session, status}]. */
export async function bindings(instance, path) {
  return reading(path, db => db.prepare(
    `SELECT b.thread_id AS thread, s.provider_session_id AS session, s.status AS status FROM ${BINDINGS} b ` +
    `JOIN ${SESSIONS} s ON s.provider_session_id = b.provider_session_id WHERE s.provider_instance_id = ? ORDER BY 1, 2`,
  ).all(instance).map(row => ({ thread: row.thread, session: row.session, status: row.status })));
}

/** `t3 thread show <thread> --json`'s status, or null when it cannot be read. */
export function threadStatus(thread, timeoutMs = 20_000) {
  return new Promise(resolve => {
    const child = spawn("t3", ["thread", "show", thread, "--json"], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, timeoutMs);
    child.stdout.on("data", data => { out += data; });
    child.on("error", () => { clearTimeout(timer); resolve(null); });
    child.on("close", code => {
      clearTimeout(timer);
      try {
        const status = JSON.parse(out).thread.status;
        resolve(code === 0 && typeof status === "string" && status ? status : null);
      } catch { resolve(null); }
    });
  });
}

/**
 * Whether a turn of the run runs in T3: true when a thread bound to a session of `instance` has status `running`,
 * false when every bound thread reports another status or none is bound, null when that cannot be told.
 */
export async function turnRunning(instance, settingsPath) {
  let threads;
  try { threads = [...new Set((await bindings(instance, databasePath(settingsPath))).map(row => row.thread))]; }
  catch { return null; }
  let unknown = false;
  for (const thread of threads) {
    const status = await threadStatus(thread);
    if (status === "running") return true;
    if (status === null) unknown = true;
  }
  return unknown ? null : false;
}
