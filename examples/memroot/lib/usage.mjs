// The usage log $T3_BRIDGE_HOME/data/memroot/usage.jsonl: one JSON line per memroot.* call with
// the time, the command, ok, the error code, the number of memories a search returned and the T3
// thread id. Query text and memory content are never written. The file keeps the newest 10 000
// lines and is private to the user (0600). memroot.stats summarizes it.
import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const MAX_LINES = 10_000;

export const usageFile = bridgeHome => join(bridgeHome, "data", "memroot", "usage.jsonl");

function readLog(file) {
  try { return readFileSync(file, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

/** The usage line of one call. */
export function usageEntry({ command, ok, error, hits, thread }) {
  const entry = { time: new Date().toISOString(), command, ok };
  if (!ok && error) entry.error = error;
  if (ok && Number.isInteger(hits)) entry.hits = hits;
  if (thread) entry.thread = thread;
  return entry;
}

/** Appends `entry` to the log, keeping at most `max` lines. */
export function recordUsage(bridgeHome, entry, max = MAX_LINES) {
  const file = usageFile(bridgeHome);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const text = readLog(file);
  const line = JSON.stringify(entry);
  const lines = text.split("\n").filter(Boolean);
  if (lines.length < max) {
    appendFileSync(file, (text && !text.endsWith("\n") ? "\n" : "") + line + "\n", { mode: 0o600 });
  } else {
    const temporary = file + "." + process.pid + ".tmp";
    writeFileSync(temporary, [...lines.slice(lines.length - max + 1), line].join("\n") + "\n", { mode: 0o600 });
    renameSync(temporary, file);
  }
  chmodSync(file, 0o600);
}

/** The error code of a failed call: the plugin's own, memroot's, or one derived from the message. */
export function errorCode(error) {
  if (typeof error?.code === "string") return error.code;
  const message = String(error?.message ?? "");
  try {
    const code = JSON.parse(message)?.error?.code;
    if (typeof code === "string") return code;
  } catch {}
  if (/memroot\.login/.test(message)) return "login_required";
  if (/^No memroot project is selected/.test(message)) return "no_project";
  if (/^(Could not reach memroot|Timed out before contacting memroot)/.test(message)) return "network";
  return undefined;
}

/** memroot.stats: calls per command and per day (UTC), the search hit share, saves and distinct threads. */
export function usageStats(bridgeHome) {
  const file = usageFile(bridgeHome);
  const entries = [];
  for (const line of readLog(file).split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (typeof entry?.command === "string" && typeof entry.time === "string") entries.push(entry);
    } catch {}
  }
  const count = (object, key) => { object[key] = (object[key] ?? 0) + 1; };
  const byCommand = {};
  const byDay = {};
  const threads = new Set();
  const searches = { calls: 0, succeeded: 0, with_hits: 0 };
  let saves = 0;
  let savesFailed = 0;
  let failed = 0;
  for (const entry of entries) {
    count(byCommand, entry.command);
    count(byDay[entry.time.slice(0, 10)] ??= {}, entry.command);
    if (typeof entry.thread === "string") threads.add(entry.thread);
    if (entry.ok !== true) failed++;
    if (entry.command === "memroot.search") {
      searches.calls++;
      if (entry.ok === true) {
        searches.succeeded++;
        if (entry.hits > 0) searches.with_hits++;
      }
    }
    if (entry.command === "memroot.save") entry.ok === true ? saves++ : savesFailed++;
  }
  const times = entries.map(entry => entry.time).sort();
  return {
    log: file,
    calls: entries.length,
    failed,
    from: times[0] ?? null,
    to: times.at(-1) ?? null,
    by_command: byCommand,
    by_day: byDay,
    // hit_share: the share of successful searches that returned at least one memory.
    searches: { ...searches, hit_share: searches.succeeded ? Math.round(searches.with_hits / searches.succeeded * 1000) / 1000 : null },
    saves,
    saves_failed: savesFailed,
    threads: threads.size,
  };
}
