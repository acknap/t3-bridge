#!/usr/bin/env node
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const request = JSON.parse(readFileSync(0, 'utf8'));
const directory = join(process.env.T3_BRIDGE_HOME, 'data', 'journal');
const path = join(directory, 'journal.tsv');
if (request.type === 'hook' && request.name === 'run.finished') {
  const { threadId, outcome, occurredAt } = request.event;
  const time = new Date(occurredAt).toISOString();
  const fields = [time, threadId, outcome].map(field => String(field).replace(/[\r\n\t]/g, ' '));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await appendFile(path, fields.join('\t') + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ ok: true }));
} else if (request.type === 'command' && request.name === 'journal.show') {
  const data = await readFile(path, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const output = data.trimEnd().split('\n').slice(-20).join('\n') || 'No journal entries yet.';
  console.log(JSON.stringify({ ok: true, output }));
} else {
  console.log(JSON.stringify({ ok: false, error: { message: 'Unexpected journal request' } }));
}
