// T3's view of a run's sessions. Its state database, next to its settings (<T3 home>/userdata/statev2.sqlite), is
// read only, never written: no T3 RPC lists the sessions of an instance across threads.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { delay, exists, setting } from "./common.mjs";
import { rpc } from "./t3.mjs";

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

/** The title and status `t3 thread show <thread> --json` reports, or null when they cannot be read. */
export function showThread(thread, timeoutMs = 20_000) {
  return new Promise(resolve => {
    const child = spawn("t3", ["thread", "show", thread, "--json"], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, timeoutMs);
    child.stdout.on("data", data => { out += data; });
    child.on("error", () => { clearTimeout(timer); resolve(null); });
    child.on("close", code => {
      clearTimeout(timer);
      try {
        const { title, status } = JSON.parse(out).thread;
        resolve(code === 0 && typeof status === "string" && status ? { title: typeof title === "string" ? title : null, status } : null);
      } catch { resolve(null); }
    });
  });
}

/** A thread's status as `showThread` reads it, or null. */
export const threadStatus = async thread => (await showThread(thread))?.status ?? null;

/** Whether a thread's status means that a turn of it runs. */
export const isRunning = status => status === "running";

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
    if (isRunning(status)) return true;
    if (status === null) unknown = true;
  }
  return unknown ? null : false;
}

const SETTLED = new Set(["stopped", "error"]);

/** The status of each effect in `ids` that T3 recorded in its effect outbox: {effectId: status}. */
async function effects(path, ids) {
  return reading(path, db => {
    const found = {};
    const query = db.prepare(`SELECT status FROM ${OUTBOX} WHERE effect_id = ?`);
    for (const id of ids) {
      const row = query.get(id);
      if (row) found[id] = row.status;
    }
    return found;
  });
}

/**
 * Detaches every thread from each live session of the run's provider instance, before its provider processes end,
 * so T3 records no provider error on a thread whose turn completed, and waits until T3's effect outbox shows each
 * detach succeeded. Only sessions of exactly this instance are touched; one T3 already marked stopped or error is
 * left as it is. Returns warnings: a problem here never holds up the release.
 */
export async function detachSessions(record) {
  const path = databasePath(record.settingsPath);
  if (!exists(path)) return [];
  const live = (await bindings(record.instance, path)).filter(row => !SETTLED.has(row.status));
  if (!live.length) return [];
  const ops = live.map(row => ({ threadId: row.thread, providerSessionId: row.session, commandId: randomUUID() }));
  const results = await rpc(record.t3Port, ["orchestration:read", "orchestration:operate"], ops.map(op => ["orchestration.dispatchCommand", {
    type: "provider-session.detach", commandId: op.commandId, threadId: op.threadId, providerSessionId: op.providerSessionId, reason: "client-requested",
  }]));
  const warnings = [];
  const waiting = new Map();
  ops.forEach((op, index) => {
    if (results[index].ok) waiting.set("effect:" + op.commandId + ":provider-session.detach:" + op.providerSessionId, op);
    else warnings.push("T3 did not take the detach of session " + op.providerSessionId + " from thread " + op.threadId + " (" + results[index].error + ")");
  });
  const deadline = Date.now() + setting("DETACH_WAIT", 30_000);
  while (waiting.size) {
    const seen = await effects(path, [...waiting.keys()]);
    for (const [id, status] of Object.entries(seen)) {
      if (status === "succeeded") waiting.delete(id);
      else if (status === "failed") { warnings.push("T3's detach of session " + waiting.get(id).providerSessionId + " from thread " + waiting.get(id).threadId + " failed"); waiting.delete(id); }
    }
    if (!waiting.size || Date.now() >= deadline) break;
    await delay(200);
  }
  for (const op of waiting.values()) warnings.push("T3 did not finish the detach of session " + op.providerSessionId + " from thread " + op.threadId + " in time");
  return warnings.map(warning => warning + "; T3 may show a provider error on that thread; its transcript is unaffected");
}
