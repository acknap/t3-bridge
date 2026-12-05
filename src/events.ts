import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicWrite, home, readOptional } from './home.js';
import { dispatch, report } from './hooks.js';
import { object, string } from './manifest.js';
import { jsonResponse, protocolVersion, savedToken } from './mcp.js';

const streams = [
  { name: 'thread.run_settled', moment: 'run.finished', fields: ['outcome'] },
  { name: 'thread.needs_input', moment: 'input.needed', fields: ['requestId', 'kind'] },
];

function occurrence(value: unknown, fields: string[]) {
  const event = object(value, 'MCP event');
  const data = object(event.data, 'MCP event data');
  const payload: Record<string, unknown> = {
    occurredAt: string(data.occurredAt ?? data.at ?? event.timestamp, 'event timestamp'),
  };
  for (const field of ['threadId', 'projectId', ...fields]) {
    payload[field] = string(data[field], field);
  }
  if (data.runId != null) payload.runId = string(data.runId, 'runId');
  return payload;
}

export async function pollEvents(resource: string, signal: AbortSignal) {
  const cursorPath = join(home, 'cursor.json');
  const previous = await readOptional(cursorPath);
  const state = previous ? object(JSON.parse(previous.toString()), 'cursor state') : {};
  const cursors = state.resource === resource ? object(state.cursors, 'cursors') : {};
  let id = 0;
  let previousError: string | undefined;
  while (!signal.aborted) {
    try {
      const token = process.env.T3_BRIDGE_MCP_TOKEN || await savedToken(resource);
      if (!token) throw new Error('T3 events need authorization. Run t3-bridge auth for this T3 URL.');
      let backlog = false;
      for (const stream of streams) {
        const method = 'events/poll';
        const response = await fetch(resource, {
          method: 'POST', redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          headers: {
            Accept: 'application/json, text/event-stream',
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + token,
            'Mcp-Method': method,
            'Mcp-Name': stream.name,
            'Mcp-Protocol-Version': protocolVersion,
          },
          body: JSON.stringify({
            jsonrpc: '2.0', id: ++id, method,
            params: {
              name: stream.name,
              cursor: cursors[stream.name] ?? null,
              maxEvents: 50,
              _meta: {
                'io.modelcontextprotocol/protocolVersion': protocolVersion,
                'io.modelcontextprotocol/clientCapabilities': {
                  extensions: { 'io.modelcontextprotocol/events': {} },
                },
                'io.modelcontextprotocol/clientInfo': { name: 't3-bridge', version: '0.1.0' },
              },
            },
          }),
        });
        if (response.status === 401 || response.status === 403) {
          await response.body?.cancel();
          throw new Error(`T3 MCP denied event access (HTTP ${response.status}). Run t3-bridge auth again.`);
        }
        const body = await jsonResponse(response);
        if (body.id !== id) throw new Error('Unexpected MCP response id');
        if (body.error) throw new Error(`MCP ${stream.name}: ${JSON.stringify(body.error)}`);
        const result = object(body.result, 'event poll result');
        if (!Array.isArray(result.events)) throw new Error('MCP poll result has no events array');
        const cursor = string(result.cursor, 'MCP event cursor');
        if (result.truncated) await report(`Some T3 events may have expired: ${stream.name}`);
        for (const event of result.events) {
          let payload;
          try {
            payload = occurrence(event, stream.fields);
          } catch (error) {
            await report(error);
            continue;
          }
          await dispatch(stream.moment, payload);
        }
        cursors[stream.name] = cursor;
        await atomicWrite(cursorPath, JSON.stringify({ resource, cursors }) + '\n');
        backlog ||= result.hasMore === true;
      }
      previousError = undefined;
      if (!backlog) await delay(1_000, undefined, { signal });
    } catch (error) {
      if (signal.aborted) return;
      if (String(error) !== previousError) await report(error);
      previousError = String(error);
      await delay(2_000, undefined, { signal }).catch(() => undefined);
    }
  }
}
