import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { credential } from "./auth.js";
import { atomicJson, inspect, json, record } from "./files.js";
import { diagnostic, dispatch } from "./hooks.js";
import { home } from "./state.js";

const wireVersion = "2026-07-28";
const moments = {
  "thread.run_settled": "run.finished",
  "thread.needs_input": "input.needed",
} as const;
type Milestone = keyof typeof moments;

async function poll(url: URL, name: Milestone, cursor: string | null, signal: AbortSignal) {
  const bearer = credential(url);
  if (!bearer) throw new Error("No outside MCP credential for " + url.href + ". Run t3-bridge auth.");
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    headers: {
      "Accept": "application/json, text/event-stream",
      "Content-Type": "application/json",
      "Authorization": "Bearer " + bearer,
      "Mcp-Method": "events/poll",
      "Mcp-Name": name,
      "Mcp-Protocol-Version": wireVersion,
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "events/poll",
      params: {
        name, cursor, arguments: { includeSubagentChildren: true },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": wireVersion,
          "io.modelcontextprotocol/clientInfo": { name: "t3-bridge", version: "0.1.0" },
          "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
        },
      },
    }),
  });
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    throw new Error("Outside MCP credential rejected. Run t3-bridge auth again.");
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("T3 MCP returned HTTP " + response.status);
  }
  const body: unknown = await response.json();
  if (!record(body)) throw new Error("Invalid T3 MCP response");
  if (record(body.error)) throw new Error("T3 MCP " + name + ": " + String(body.error.message));
  const page = body.result;
  if (!record(page) || !Array.isArray(page.events) || typeof page.cursor !== "string" || typeof page.hasMore !== "boolean") {
    throw new Error("Invalid events/poll result for " + name);
  }
  return { cursor: page.cursor, events: page.events as unknown[], hasMore: page.hasMore, truncated: page.truncated === true };
}

function bridgeEvent(name: Milestone, item: unknown) {
  const data = record(item) ? item.data : undefined;
  if (!record(data) || data.type !== name || typeof data.threadId !== "string" ||
      typeof data.projectId !== "string" || typeof data.occurredAt !== "string") {
    throw new Error("Invalid " + name + " occurrence");
  }
  const fields = { threadId: data.threadId, projectId: data.projectId, runId: data.runId ?? null, occurredAt: data.occurredAt };
  return name === "thread.run_settled"
    ? { ...fields, outcome: data.outcome }
    : { ...fields, requestId: data.requestId, kind: data.kind };
}

export async function watchEvents(url: URL, signal: AbortSignal) {
  const file = join(home, "cursor.json");
  const saved = inspect(file) ? json(file) : undefined;
  const cursors: Partial<Record<Milestone, string>> = {};
  if (saved !== undefined) {
    if (!record(saved) || typeof saved.endpoint !== "string" || !record(saved.cursors)) throw new Error(file + ": invalid cursor state");
    if (saved.endpoint === url.href) {
      for (const name of Object.keys(moments) as Milestone[]) {
        const value = saved.cursors[name];
        if (typeof value === "string") cursors[name] = value;
        else if (value !== undefined) throw new Error(file + ": invalid cursor for " + name);
      }
    }
  }

  await Promise.all((Object.keys(moments) as Milestone[]).map(async name => {
    let lastError: string | undefined;
    while (!signal.aborted) {
      let wait = 1000;
      try {
        const previous = cursors[name] ?? null;
        const page = await poll(url, name, previous, signal);
        if (page.truncated) diagnostic("T3 may have dropped older events for " + name);
        for (const item of page.events) {
          if (signal.aborted) return;
          let event;
          try { event = bridgeEvent(name, item); }
          catch (error) {
            diagnostic((error as Error).message);
            continue;
          }
          await dispatch(moments[name], event);
        }
        if (signal.aborted) return;
        if (page.cursor !== previous) {
          atomicJson(file, { endpoint: url.href, cursors: { ...cursors, [name]: page.cursor } });
          cursors[name] = page.cursor;
        }
        lastError = undefined;
        if (page.hasMore && page.cursor !== previous) wait = 0;
      } catch (error) {
        if (signal.aborted) return;
        const message = (error as Error).message;
        if (lastError !== message) diagnostic(message);
        lastError = message;
        wait = 3000;
      }
      await delay(wait, undefined, { signal }).catch(error => {
        if (!signal.aborted) throw error;
      });
    }
  }));
}
