import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { scheduledAt } from '../dist/serve.js';

const cli = new URL('../dist/cli.js', import.meta.url).pathname;
const example = new URL('../examples/journal', import.meta.url).pathname;
const exec = promisify(execFile);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'bridge-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = {
    ...process.env, HOME: root, CODEX_HOME: join(root, 'second'),
    T3_BRIDGE_HOME: join(root, 'bridge'), T3_BRIDGE_TIMEOUT_MS: '1000',
  };
  delete env.T3_BRIDGE_MCP_TOKEN;
  const command = (...args) => exec(process.execPath, [cli, ...args], { cwd: root, env });
  const start = (...args) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: root, env });
    const close = once(child, 'close');
    let stderr = '';
    let stdout = '';
    child.stderr.on('data', data => { stderr += data; });
    child.stdout.on('data', data => { stdout += data; });
    const stop = async () => {
      child.kill('SIGTERM');
      const [code] = await close;
      return { code, stderr, stdout };
    };
    t.after(stop);
    return { stop, stdout: () => stdout, stderr: () => stderr, close };
  };
  return { root, env, command, start };
}

test('install and uninstall leave unrelated T3 and user files byte-identical', async t => {
  const { root, env, command } = await fixture(t);
  const folders = ['.t3', '.claude', '.agents', 'second'];
  for (const folder of folders) {
    await mkdir(join(root, folder));
    await writeFile(join(root, folder, 'existing'), Buffer.from([0, 0xff, 10]));
  }
  await command('install');
  await command('install');
  assert.equal((await command('list')).stdout, '');
  for (const folder of folders) {
    assert.deepEqual(await readdir(join(root, folder)), ['existing']);
    assert.deepEqual(await readFile(join(root, folder, 'existing')), Buffer.from([0, 0xff, 10]));
  }
  await command('uninstall');
  await assert.rejects(stat(env.T3_BRIDGE_HOME), { code: 'ENOENT' });
  assert.deepEqual((await readdir(root)).sort(), folders.sort());
});

test('ten independent plugins can be enabled and called', async t => {
  const { root, command } = await fixture(t);
  await command('install');
  for (let index = 0; index < 10; index++) {
    await command('plugin', 'new', 'plugin-' + index);
    await command('enable', join(root, 'plugin-' + index));
  }
  assert.equal((await command('list')).stdout.trim().split('\n').length, 10);
  assert.equal((await command('call', 'plugin-8.hello', '{}')).stdout.trim(), 'Hello from plugin-8!');
  await command('disable', 'plugin-8');
  await assert.rejects(command('call', 'plugin-8.hello'), /Command not found/);
  await command('uninstall');
});

test('activation modes restore binary instruction bytes and preserve new user text', async t => {
  const { root, command } = await fixture(t);
  const first = join(root, '.claude', 'CLAUDE.md');
  const second = join(root, 'second', 'AGENTS.md');
  await mkdir(join(root, '.claude'));
  const original = Buffer.from([0xff, 0x0d, 0x0a, 0x61]);
  await writeFile(first, original);
  await command('install');
  await command('plugin', 'new', 'sample');
  for (const mode of ['manual', 'auto', 'always']) {
    await command('enable', './sample', '--activation', mode);
    const copied = join(root, '.agents', 'skills', 'sample', 'SKILL.md');
    if (mode === 'manual') await assert.rejects(stat(copied), { code: 'ENOENT' });
    else assert.match(await readFile(copied, 'utf8'), /name: sample/);
    if (mode === 'always') assert.match(await readFile(second, 'utf8'), /t3-bridge:sample:start/);
    else await assert.rejects(stat(second), { code: 'ENOENT' });
    await command('disable', 'sample');
    assert.deepEqual(await readFile(first), original);
    await assert.rejects(stat(second), { code: 'ENOENT' });
    await assert.rejects(stat(copied), { code: 'ENOENT' });
  }

  await command('plugin', 'new', 'other');
  await command('enable', './sample', '--activation', 'always');
  await command('enable', './other', '--activation', 'always');
  await writeFile(first, '\nUser edit\r\n', { flag: 'a' });
  await command('disable', 'sample');
  assert.match(await readFile(second, 'utf8'), /t3-bridge:other:start/);
  await command('disable', 'other');
  assert.deepEqual(await readFile(first), Buffer.concat([original, Buffer.from('\nUser edit\r\n')]));
  await assert.rejects(stat(second), { code: 'ENOENT' });
});

test('activation rolls back after a colliding destination', async t => {
  const { root, command } = await fixture(t);
  await command('install');
  await command('plugin', 'new', 'sample');
  const collision = join(root, '.claude', 'skills', 'sample');
  await mkdir(collision, { recursive: true });
  await writeFile(join(collision, 'SKILL.md'), 'owned by user');
  await assert.rejects(command('enable', './sample'), /destination already exists/);
  assert.equal((await command('list')).stdout, '');
  assert.equal(await readFile(join(collision, 'SKILL.md'), 'utf8'), 'owned by user');
  await assert.rejects(stat(join(root, '.agents')), { code: 'ENOENT' });
});

test('checker validates examples, scaffold, manifests and executable responses', async t => {
  const { root, command } = await fixture(t);
  await command('plugin', 'new', 'sample');
  await command('plugin', 'check', example);
  await command('plugin', 'check', './sample');
  const path = join(root, 'sample', 'plugin.json');
  const baseline = JSON.parse(await readFile(path));
  const failures = [
    [{ ...baseline, id: undefined }, /id must be/],
    [{ ...baseline, apiVersion: 2 }, /apiVersion/],
    [{ ...baseline, unexpected: true }, /Unknown field/],
    [{ ...baseline, hooks: { 'fake.event': 'missing.sh' } }, /hooks.fake.event.*missing.sh/],
    [{ ...baseline, hooks: { schedule: [{ cron: 'invalid', run: 'hello.mjs' }] } }, /invalid cron/],
  ];
  for (const [manifest, error] of failures) {
    await writeFile(path, JSON.stringify(manifest));
    await assert.rejects(command('plugin', 'check', './sample'), error);
  }
  await writeFile(path, JSON.stringify(baseline));
  await writeFile(join(root, 'sample', 'hello.mjs'), '#!/usr/bin/env node\nconsole.log("broken");\n');
  await assert.rejects(command('plugin', 'check', './sample'), /invalid JSON response/);
});

async function hookPlugin(root, id, body, hooks) {
  const dir = join(root, id);
  await mkdir(dir);
  await writeFile(join(dir, 'hook.mjs'), '#!/usr/bin/env node\n' + body, { mode: 0o755 });
  await writeFile(join(dir, 'plugin.json'), JSON.stringify({
    id, apiVersion: 1, version: '0.1.0', description: id, hooks,
  }));
}
const recorder = `
import { appendFileSync, readFileSync } from 'node:fs';
const request = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(process.env.HOME + '/requests.ndjson', JSON.stringify(request) + '\\n');
console.log(JSON.stringify({ok:true}));
`;

test('emit and lifecycle deliver JSON and isolate failed and timed-out hooks', async t => {
  const { root, env, command } = await fixture(t);
  env.T3_BRIDGE_TIMEOUT_MS = '300';
  await command('install');
  const hooks = { 'example.test': 'hook.mjs' };
  await hookPlugin(root, 'bad', `process.exit(4);`, hooks);
  await hookPlugin(root, 'slow', `setInterval(() => {}, 1_000);`, hooks);
  await hookPlugin(root, 'one', recorder, { ...hooks, 'plugin.enabled': 'hook.mjs', 'plugin.disabled': 'hook.mjs' });
  await hookPlugin(root, 'two', recorder, hooks);
  for (const id of ['bad', 'slow', 'one', 'two']) await command('enable', './' + id);
  await command('emit', 'example.test', '{"hello":1}');
  await command('disable', 'one');
  const records = (await readFile(join(root, 'requests.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(records[0].name, 'plugin.enabled');
  assert.equal(records.at(-1).name, 'plugin.disabled');
  assert.deepEqual(records.slice(1, -1).map(record => record.plugin.id).sort(), ['one', 'two']);
  for (const record of records.slice(1, -1)) {
    assert.equal(record.apiVersion, 1);
    assert.deepEqual(record.event, { hello: 1 });
  }
  const logs = await readFile(join(env.T3_BRIDGE_HOME, 'logs', 'hooks.log'), 'utf8');
  assert.match(logs, /bad.*exited with 4/);
  assert.match(logs, /slow.*timed out/);
});

test('cron evaluates five-field schedules on minute boundaries', () => {
  const even = new Date(2026, 11, 5, 10, 2).getTime();
  assert.equal(scheduledAt('*/2 * * * *', even), true);
  assert.equal(scheduledAt('*/2 * * * *', even + 1000), false);
  assert.equal(scheduledAt('*/2 * * * *', even + 60_000), false);
});

test('manual run passes provider flags and embeds the skill in the T3 CLI prompt', async t => {
  const { root, env, command } = await fixture(t);
  const binary = join(root, 'fake-t3');
  await writeFile(binary, '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n', { mode: 0o755 });
  env.T3_BRIDGE_T3_BIN = binary;
  await command('install');
  await command('plugin', 'new', 'sample');
  await command('enable', './sample', '--activation', 'manual');
  const result = await command('run', '--plugin', 'sample', '--project', root,
    '--provider', 'p', '--model', 'm', '--option', 'effort=high', 'Do the job');
  const args = JSON.parse(result.stdout);
  assert.deepEqual(args.slice(0, -1),
    ['thread', 'start', '--provider', 'p', '--model', 'm', '--option', 'effort=high', '--', root]);
  assert.match(args.at(-1), /name: sample[\s\S]*Task:\nDo the job/);
});

async function until(check, timeout = 8_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error('Timed out waiting for fixture');
}

test('serve maps MCP events, persists cursors across restart and respects disable', async t => {
  const { root, env, command, start } = await fixture(t);
  const polls = [];
  let generation = 1;
  let publish = false;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const message = JSON.parse(raw);
    const { name, cursor } = message.params;
    polls.push({ name, cursor, auth: req.headers.authorization, header: req.headers['mcp-name'] });
    const next = `${generation}-${name}-${publish ? 'event' : 'start'}`;
    const run = name === 'thread.run_settled';
    const data = {
      threadId: 'live-thread', projectId: 'live-project', runId: 'live-run',
      occurredAt: '2026-12-05T00:00:00.000Z',
      ...(run ? { outcome: 'completed' } : { requestId: 'request', kind: 'question' }),
    };
    const events = publish && cursor !== next ? [{ data }] : [];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id,
      result: { cursor: next, events, truncated: generation === 2 && cursor?.startsWith('1-'), hasMore: false } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return promisify(server.close.bind(server))(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  env.T3_BRIDGE_MCP_TOKEN = 'fixture-token';
  await command('install');
  await command('enable', example);
  await hookPlugin(root, 'input', recorder, { 'input.needed': 'hook.mjs' });
  await command('enable', './input');
  const service = start('serve', '--t3-url', url);
  await until(() => polls.length >= 2);
  assert.deepEqual(polls.map(poll => poll.cursor), [null, null]);
  for (const poll of polls) {
    assert.equal(poll.header, poll.name);
    assert.equal(poll.auth, 'Bearer fixture-token');
  }
  publish = true;
  await until(async () => (await command('call', 'journal.show')).stdout.includes('live-thread'));
  await until(async () => (await readFile(join(root, 'requests.ndjson'), 'utf8').catch(() => '')).includes('request'));
  assert.equal((await service.stop()).code, 0);

  const firstLines = (await command('call', 'journal.show')).stdout;
  assert.equal(firstLines.trim().split('\n').length, 1);
  assert.match(firstLines, /2026-12-05T00:00:00.000Z\tlive-thread\tcompleted/);
  await command('disable', 'journal');
  generation = 2;
  const count = polls.length;
  const restarted = start('serve', '--t3-url', url);
  await until(() => polls.length >= count + 2);
  assert.match(polls[count].cursor, /^1-/);
  await until(() => restarted.stderr().includes('may have expired'));
  await restarted.stop();
  assert.equal(await readFile(join(env.T3_BRIDGE_HOME, 'data', 'journal', 'journal.tsv'), 'utf8'), firstLines);
});

test('auth registers a public client and exchanges a state-bound PKCE code', async t => {
  const { env, command, start } = await fixture(t);
  let redirect;
  let exchange;
  const server = createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let payload;
    switch (req.url) {
      case '/.well-known/oauth-protected-resource/mcp':
        payload = { resource: origin + '/mcp', authorization_servers: [origin] };
        break;
      case '/.well-known/oauth-authorization-server':
        payload = {
          issuer: origin, registration_endpoint: origin + '/register',
          authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token',
        };
        break;
      case '/register': {
        const registration = JSON.parse(raw);
        redirect = registration.redirect_uris[0];
        payload = { client_id: 'fixture-client' };
        break;
      }
      case '/token':
        exchange = new URLSearchParams(raw);
        payload = { access_token: 'fixture-token' };
        break;
      default:
        res.writeHead(404).end();
        return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return promisify(server.close.bind(server))(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  await command('install');
  const auth = start('auth', '--t3-url', origin);
  await until(() => auth.stdout().includes('/authorize?'));
  const approval = new URL(auth.stdout().split('\n').find(line => line.includes('/authorize?')));
  assert.equal(approval.searchParams.get('scope'), 'orchestration:read');
  assert.equal(approval.searchParams.get('code_challenge_method'), 'S256');
  assert.equal((await fetch(redirect + '?code=fixture&state=wrong')).status, 400);
  const callback = new URL(redirect);
  callback.searchParams.set('code', 'fixture-code');
  callback.searchParams.set('iss', origin);
  callback.searchParams.set('state', approval.searchParams.get('state'));
  assert.equal((await fetch(callback)).status, 200);
  assert.equal((await auth.close)[0], 0);
  assert.equal(exchange.get('code'), 'fixture-code');
  assert.equal(exchange.get('redirect_uri'), redirect);
  const { createHash } = await import('node:crypto');
  assert.equal(createHash('sha256').update(exchange.get('code_verifier')).digest('base64url'),
    approval.searchParams.get('code_challenge'));
  const authPath = join(env.T3_BRIDGE_HOME, 'mcp-auth.json');
  assert.deepEqual(JSON.parse(await readFile(authPath)), { resource: origin + '/mcp', token: 'fixture-token' });
  assert.equal((await stat(authPath)).mode & 0o777, 0o600);
});

test('a schedule dispatches its executable only at a matching minute', async t => {
  const { root, env, command } = await fixture(t);
  await command('install');
  await hookPlugin(root, 'scheduled', recorder, { schedule: [{ cron: '*/2 * * * *', run: 'hook.mjs' }] });
  await command('enable', './scheduled');
  const even = new Date(2026, 11, 5, 10, 2).getTime();
  const moduleUrl = new URL('../dist/serve.js', import.meta.url).href;
  await exec(process.execPath, ['--input-type=module', '-e',
    `import { dispatchSchedule } from ${JSON.stringify(moduleUrl)};
    await dispatchSchedule(${even});
    await dispatchSchedule(${even + 60_000});`], { env });
  const requests = (await readFile(join(root, 'requests.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].name, 'schedule');
  assert.deepEqual(requests[0].event, {
    cron: '*/2 * * * *', occurredAt: new Date(even).toISOString(),
  });
});
