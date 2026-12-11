// The usage log $T3_BRIDGE_HOME/data/memroot/usage.jsonl: one JSON line per memroot.* call with
// the time, the command, ok, the error code, the number of memories a search returned, the kind,
// importance and confidence a successful save chose (with user_asked and supersedes when they
// apply) and the T3 thread id. Query text, memory content, paths and memory ids are never written.
// The file keeps the newest 10 000 lines and is private to the user (0600). memroot.stats summarizes it,
// including how many threads searched successfully at least once and at least twice.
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

/** The usage line of one call; `save` holds the values a successful memroot.save chose. */
export function usageEntry({ command, ok, error, hits, save, thread }) {
  const entry = { time: new Date().toISOString(), command, ok };
  if (!ok && error) entry.error = error;
  if (ok && Number.isInteger(hits)) entry.hits = hits;
  if (ok && save) {
    Object.assign(entry, { kind: save.kind, importance: save.importance, confidence: save.confidence });
    if (save.userAsked) entry.user_asked = true;
    if (save.supersedes) entry.supersedes = true;
  }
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

/** A successful save line that records the chosen values; lines written before they were recorded have none. */
const hasSaveValues = entry => entry.command === "memroot.save" && entry.ok === true && typeof entry.kind === "string" &&
  Number.isInteger(entry.importance) && typeof entry.confidence === "number" && Number.isFinite(entry.confidence);

/**
 * memroot.stats: calls per command and per day (UTC), the search hit share, saves, distinct threads,
 * and in save_values the kinds, importances and confidences (rounded to one decimal) saves chose.
 * searches.threads counts the distinct threads with at least one successful search, and
 * searches.repeat_threads those with at least two; lines without a thread are not counted.
 */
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
  const searchesByThread = new Map();
  const searches = { calls: 0, succeeded: 0, with_hits: 0 };
  const saveValues = { by_kind: {}, by_importance: {}, by_confidence: {}, user_asked: 0, supersedes: 0 };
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
        if (typeof entry.thread === "string") searchesByThread.set(entry.thread, (searchesByThread.get(entry.thread) ?? 0) + 1);
      }
    }
    if (entry.command === "memroot.save") entry.ok === true ? saves++ : savesFailed++;
    if (hasSaveValues(entry)) {
      count(saveValues.by_kind, entry.kind);
      count(saveValues.by_importance, String(entry.importance));
      count(saveValues.by_confidence, (Math.round(entry.confidence * 10) / 10).toFixed(1));
      if (entry.user_asked === true) saveValues.user_asked++;
      if (entry.supersedes === true) saveValues.supersedes++;
    }
  }
  const times = entries.map(entry => entry.time).sort();
  const searchCounts = [...searchesByThread.values()];
  return {
    log: file,
    calls: entries.length,
    failed,
    from: times[0] ?? null,
    to: times.at(-1) ?? null,
    by_command: byCommand,
    by_day: byDay,
    // hit_share: the share of successful searches that returned at least one memory.
    // threads and repeat_threads: the threads with at least one, and at least two, successful searches.
    searches: {
      ...searches,
      hit_share: searches.succeeded ? Math.round(searches.with_hits / searches.succeeded * 1000) / 1000 : null,
      threads: searchCounts.length,
      repeat_threads: searchCounts.filter(count => count >= 2).length,
    },
    saves,
    saves_failed: savesFailed,
    threads: threads.size,
    save_values: saveValues,
  };
}
