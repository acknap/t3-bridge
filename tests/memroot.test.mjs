import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { normalizeRemote } from "../examples/memroot/lib/project.mjs";
import { startFakeMemroot } from "./memroot-fake-server.mjs";

const cli = resolve("dist/cli.js");
const plugin = resolve("examples/memroot");
const hasScript = spawnSync("script", ["--version"]).status === 0 || process.platform === "darwin";

/** A temporary HOME and bridge home with the memroot plugin enabled and pointed at `base`. */
function setup(t, base = "http://127.0.0.1:9") {
  const root = mkdtempSync(join(tmpdir(), "memroot-test-"));
  const home = join(root, "home");
  const state = join(home, "bridge");
  mkdirSync(state, { recursive: true });
  t.after(() => rmSync(root, { force: true, recursive: true }));
  // PWD is the caller's directory; by default it is outside any git repository.
  const env = { ...process.env, HOME: home, CODEX_HOME: join(home, "alt"), T3_BRIDGE_HOME: state, PWD: root };
  delete env.T3_BRIDGE_TIMEOUT_MS;
  delete env.T3_BRIDGE_MCP_TOKEN;
  const run = (args, options = {}) => {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...env, ...options.env }, input: options.input, timeout: 30_000 });
    if (result.error) throw result.error;
    return result;
  };
  // Commands run asynchronously so that the fake server in this process can answer them.
  const runAsync = (args, cwd = root) => new Promise((resolveRun, reject) => {
    execFile(process.execPath, [cli, ...args], { encoding: "utf8", cwd, env: { ...env, PWD: cwd }, timeout: 30_000 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolveRun({ status: error ? error.code : 0, stdout, stderr });
    });
  });
  const configure = settings => writeFileSync(join(state, "config.json"), JSON.stringify({ plugins: { memroot: { baseUrl: base, callbackPort: 0, ...settings } } }));
  assert.equal(run(["install"]).status, 0);
  configure({});
  const enabled = run(["enable", plugin]);
  assert.equal(enabled.status, 0, enabled.stderr);
  const data = join(state, "data", "memroot");
  /** Runs a command from directory `cwd`: the parsed output on success, otherwise the error text. */
  const call = async (name, input, cwd) => {
    const result = await runAsync(["call", name, ...(input === undefined ? [] : [JSON.stringify(input)])], cwd);
    if (result.status !== 0) return { ok: false, message: result.stderr, stdout: result.stdout };
    return { ok: true, output: result.stdout.trim() ? JSON.parse(result.stdout) : undefined, raw: result.stdout + result.stderr };
  };
  /** Sends a request to the plugin's executable directly, as the bridge does, and returns its raw response. */
  const direct = (name, input = {}) => {
    const request = { apiVersion: 1, type: "command", name, plugin: { id: "memroot", dir: plugin, config: { baseUrl: base, callbackPort: 0 } }, input };
    const result = spawnSync(join(plugin, "bin", "memroot.mjs"), { input: JSON.stringify(request), env: { ...env, T3_BRIDGE_HOME: state }, encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  return { root, home, state, env, data, run, call, direct, configure };
}

/** Runs memroot.login in a pseudo-terminal; `answer(url, write)` completes the browser step. */
async function loginInTerminal(ctx, answer) {
  const command = [process.execPath, cli, "call", "memroot.login"].map(part => "'" + part + "'").join(" ");
  const args = process.platform === "darwin" ? ["-q", "/dev/null", "sh", "-c", command] : ["-qec", command, "/dev/null"];
  const child = spawn("script", args, { env: { ...ctx.env, T3_BRIDGE_TIMEOUT_MS: "20000" }, stdio: ["pipe", "pipe", "pipe"] });
  let output = "";
  let answered = false;
  const done = new Promise(resolveDone => child.on("close", code => resolveDone(code)));
  await new Promise((resolveUrl, reject) => {
    const timer = setTimeout(() => reject(new Error("no authorization URL in: " + output)), 15_000);
    const read = chunk => {
      output += chunk.toString("utf8");
      const match = /(http:\/\/127\.0\.0\.1:\d+\/authorize\?\S+)/.exec(output);
      if (match && !answered) {
        answered = true;
        clearTimeout(timer);
        Promise.resolve(answer(match[1], line => child.stdin.write(line + "\r"))).then(resolveUrl, reject);
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    done.then(() => { if (!answered) { clearTimeout(timer); resolveUrl(); } });
  });
  const code = await done;
  child.stdin.destroy();
  return { code, output };
}

/** The approval step of a browser on this machine: follows the redirect to the loopback listener. */
async function approveOnLoopback(url) {
  const approved = await fetch(url, { redirect: "manual" });
  const callback = approved.headers.get("location");
  assert.match(callback, /^http:\/\/127\.0\.0\.1:\d+\/callback\?/);
  const page = await fetch(callback);
  assert.equal(page.status, 200);
}

async function loggedIn(t, options) {
  const fake = await startFakeMemroot(options);
  t.after(fake.close);
  const ctx = setup(t, fake.base);
  const { code, output } = await loginInTerminal(ctx, approveOnLoopback);
  assert.equal(code, 0, output);
  return { ...ctx, fake, loginOutput: output };
}

const filesIn = dir => readdirSync(dir).map(name => join(dir, name));
const tokensOf = ctx => JSON.parse(readFileSync(join(ctx.data, "tokens.json"), "utf8"));

test("memroot: without a token, tool commands fail with a message naming memroot.login", async t => {
  const ctx = setup(t);
  for (const name of ["memroot.status", "memroot.search", "memroot.save", "memroot.projects"]) {
    const result = await ctx.call(name, name === "memroot.search" ? { query: "x" } : undefined);
    assert.equal(result.ok, false, name);
    assert.match(result.message, /memroot\.login/, name);
  }
  const raw = ctx.direct("memroot.status");
  assert.equal(raw.ok, false);
  assert.match(raw.error.message, /memroot\.login/);
});

test("memroot: plugin check passes without network or a login", async t => {
  const result = spawnSync(process.execPath, [cli, "plugin", "check", plugin], { encoding: "utf8", env: { ...process.env, T3_BRIDGE_TIMEOUT_MS: "10000" }, timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
});

test("memroot: login without a terminal fails fast and says how to run it", async t => {
  const ctx = setup(t);
  const started = Date.now();
  const result = await ctx.call("memroot.login");
  assert.equal(result.ok, false);
  assert.match(result.message, /terminal/);
  assert.match(result.message, /T3_BRIDGE_TIMEOUT_MS=600000 t3-bridge call memroot\.login/);
  assert.ok(Date.now() - started < 10_000);
});

test("memroot: login through the loopback redirect stores private tokens and prints none", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  assert.match(ctx.loginOutput, /"loggedIn":true/);
  const files = filesIn(ctx.data);
  assert.ok(files.some(file => file.endsWith("tokens.json")));
  assert.ok(files.some(file => file.endsWith("client.json")));
  for (const file of files) assert.equal(statSync(file).mode & 0o777, 0o600, file);
  assert.equal(statSync(ctx.data).mode & 0o777, 0o700);
  const tokens = tokensOf(ctx);
  assert.ok(tokens.access_token && tokens.refresh_token);
  assert.ok(!ctx.loginOutput.includes(tokens.access_token));
  assert.ok(!ctx.loginOutput.includes(tokens.refresh_token));
  assert.deepEqual(ctx.fake.state.grants, ["authorization_code"]);
  const status = await ctx.call("memroot.status");
  assert.equal(status.ok, true, status.message);
  assert.deepEqual(status.output, { connected: true, account: "test@example.com", resolved_project: { id: null, source: "none" } });
  assert.ok(!status.raw.includes(tokensOf(ctx).access_token));
});

test("memroot: login accepts the redirect URL pasted into the terminal and reuses the registered client", { skip: !hasScript }, async t => {
  const fake = await startFakeMemroot();
  t.after(fake.close);
  const ctx = setup(t, fake.base);
  const paste = async (url, write) => {
    const approved = await fetch(url, { redirect: "manual" });
    // A browser on another computer cannot reach the listener: the user copies the final URL instead.
    write(approved.headers.get("location"));
  };
  const first = await loginInTerminal(ctx, paste);
  assert.equal(first.code, 0, first.output);
  assert.match(first.output, /"loggedIn":true/);
  const second = await loginInTerminal(ctx, paste);
  assert.equal(second.code, 0, second.output);
  assert.equal(fake.state.grants.filter(grant => grant === "authorization_code").length, 2);
  // Port 0 picks a new port, so a new redirect URI is registered; a fixed port reuses the client.
  const port = 40000 + Math.floor(Math.random() * 20000);
  ctx.configure({ callbackPort: port });
  await loginInTerminal(ctx, paste);
  const registered = fake.state.registrations;
  const again = await loginInTerminal(ctx, paste);
  assert.equal(again.code, 0, again.output);
  assert.equal(fake.state.registrations, registered);
});

test("memroot: a pasted URL with the wrong state is refused", { skip: !hasScript }, async t => {
  const fake = await startFakeMemroot();
  t.after(fake.close);
  const ctx = setup(t, fake.base);
  const result = await loginInTerminal(ctx, async (url, write) => {
    const approved = new URL((await fetch(url, { redirect: "manual" })).headers.get("location"));
    approved.searchParams.set("state", "forged");
    write(approved.href);
  });
  assert.notEqual(result.code, 0);
  assert.match(result.output, /state/i);
  assert.equal(existsSync(join(ctx.data, "tokens.json")), false);
});

test("memroot: tool commands pass their input through and fill the default project from the tool schema", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const expect = async (name, input, tool) => {
    const result = await ctx.call(name, input);
    assert.equal(result.ok, true, name + ": " + result.message);
    assert.deepEqual(ctx.fake.state.calls.at(-1), { name: tool, arguments: input ?? {} }, name);
    return result.output;
  };
  await expect("memroot.projects", undefined, "projects_list");
  await expect("memroot.project-create", { name: "t3-bridge-test" }, "projects_create");
  await expect("memroot.schema", {}, "memory_request_schema");
  // An explicit project passes through as given (with none, decision 11 makes these fail).
  await expect("memroot.search", { query: "flaky test", project_id: "p-1" }, "memory_retrieve");
  await expect("memroot.save", { content: "a decision", project: "p-1" }, "memory_create");
  await expect("memroot.archive", { memory_id: "m1" }, "memory_archive");
  await expect("memroot.restore", { memory_id: "m1" }, "memory_restore");
  await expect("memroot.feedback", { memory_id: "m1", helpful: true, projectIds: ["p-1"] }, "memory_feedback");

  // Outside any repository, project-use sets the global default.
  assert.deepEqual((await ctx.call("memroot.project-use", { project: "p-42" })).output, { scope: "global", project: "p-42" });
  assert.deepEqual((await ctx.call("memroot.project-use")).output, { resolved_project: { id: "p-42", source: "global" }, repository: null, global: "p-42" });
  await ctx.call("memroot.search", { query: "q" });
  assert.deepEqual(ctx.fake.state.calls.at(-1).arguments, { query: "q", project_id: "p-42" });
  await ctx.call("memroot.save", { content: "c" });
  assert.deepEqual(ctx.fake.state.calls.at(-1).arguments, { content: "c", project: "p-42" });
  await ctx.call("memroot.feedback", { memory_id: "m1" });
  assert.deepEqual(ctx.fake.state.calls.at(-1).arguments, { memory_id: "m1", projectIds: ["p-42"] });
  await ctx.call("memroot.search", { query: "q", project_id: "other" });
  assert.deepEqual(ctx.fake.state.calls.at(-1).arguments, { query: "q", project_id: "other" });
  await ctx.call("memroot.schema");
  assert.deepEqual(ctx.fake.state.calls.at(-1).arguments, {});

  const failed = await ctx.call("memroot.archive", { memory_id: "missing" });
  assert.equal(failed.ok, false);
  assert.match(failed.message, /Memory not found/);
  assert.equal((await ctx.call("memroot.search", "not an object")).ok, false);
});

test("memroot: an expired token is refreshed once and the call succeeds", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t, { expiresIn: 1 });
  await new Promise(done => setTimeout(done, 1500));
  const first = tokensOf(ctx).access_token;
  const result = await ctx.call("memroot.status");
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(ctx.fake.state.grants, ["authorization_code", "refresh_token"]);
  assert.notEqual(tokensOf(ctx).access_token, first);
  assert.ok(!result.raw.includes(tokensOf(ctx).access_token));
});

test("memroot: a token the server rejects is refreshed and the call retried", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  ctx.fake.state.access.clear();
  const result = await ctx.call("memroot.search", { query: "x", project_id: "p-1" });
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(ctx.fake.state.grants, ["authorization_code", "refresh_token"]);
});

test("memroot: a failed refresh tells the user to run memroot.login", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  ctx.fake.state.access.clear();
  ctx.fake.state.failRefresh = true;
  const result = await ctx.call("memroot.status");
  assert.equal(result.ok, false);
  assert.match(result.message, /memroot\.login/);
  assert.ok(!result.message.includes(tokensOf(ctx).refresh_token));
});

test("memroot: an unreachable server gives a clear network error", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  await ctx.fake.close();
  const result = await ctx.call("memroot.status");
  assert.equal(result.ok, false);
  assert.match(result.message, /Could not reach memroot/);
});

test("memroot: logout removes the local tokens", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const result = await ctx.call("memroot.logout");
  assert.equal(result.ok, true, result.message);
  assert.equal(existsSync(join(ctx.data, "tokens.json")), false);
  assert.match((await ctx.call("memroot.status")).message, /memroot\.login/);
});

test("memroot: a plain-http address other than loopback is refused", async t => {
  const ctx = setup(t, "http://example.com");
  writeFileSync(join(ctx.state, "config.json"), JSON.stringify({ plugins: { memroot: { baseUrl: "http://example.com" } } }));
  const result = await ctx.call("memroot.status");
  assert.equal(result.ok, false);
  assert.match(result.message, /https/);
});

/** Runs git in `cwd` with a fixed identity and without the caller's repository variables. */
function git(cwd, ...args) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith("GIT_")) delete env[name];
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd, env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** A repository with one commit, an optional origin, and a second worktree with a subfolder. */
function repository(ctx, name, origin) {
  const main = join(ctx.root, name);
  mkdirSync(main);
  git(main, "init", "-q");
  if (origin) git(main, "remote", "add", "origin", origin);
  git(main, "commit", "-q", "--allow-empty", "-m", "init");
  const worktree = join(ctx.root, name + "-worktree");
  git(main, "worktree", "add", "-q", "--detach", worktree);
  const nested = join(worktree, "src", "deep");
  mkdirSync(nested, { recursive: true });
  return { main, worktree, nested };
}

test("memroot: origin remote URLs normalize to host and path", () => {
  const key = "github.com/acknap/t3-bridge";
  for (const url of [
    "https://github.com/acknap/t3-bridge.git",
    "https://github.com/acknap/t3-bridge",
    "https://github.com/acknap/t3-bridge/",
    "https://user:secret-token@GitHub.COM/acknap/t3-bridge.git",
    "http://user@github.com:8080/acknap/t3-bridge.git",
    "git@github.com:acknap/t3-bridge.git",
    "git@GITHUB.com:acknap/t3-bridge",
    "github.com:acknap/t3-bridge.git",
    "ssh://git@github.com/acknap/t3-bridge.git",
    "ssh://git@github.com:22/acknap/t3-bridge.git",
    "git+ssh://git@github.com/acknap/t3-bridge.git",
  ]) assert.equal(normalizeRemote(url, "/work"), key, url);
  assert.equal(normalizeRemote("/srv/git/widget.git", "/work"), "/srv/git/widget");
  assert.equal(normalizeRemote("../widget.git", "/work/app"), "/work/widget");
  assert.equal(normalizeRemote("file:///srv/git/widget.git", "/work"), "/srv/git/widget");
});

test("memroot: projects resolve per repository: explicit, then the repository binding, then the global default", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const widget = repository(ctx, "widget", "https://user:secret@GitHub.com/acme/widget.git");
  const local = repository(ctx, "local");
  const lastArgs = () => ctx.fake.state.calls.at(-1).arguments;
  const status = async cwd => {
    const result = await ctx.call("memroot.status", undefined, cwd);
    assert.equal(result.ok, true, result.message);
    return result.output.resolved_project;
  };

  // Bind from the main checkout; every worktree and subfolder of the repository shares the binding.
  assert.deepEqual((await ctx.call("memroot.project-use", { project: "p-widget" }, widget.main)).output,
    { scope: "repository", key: "github.com/acme/widget", project: "p-widget" });
  for (const cwd of [widget.main, widget.worktree, widget.nested]) {
    assert.deepEqual(await status(cwd), { id: "p-widget", source: "repository", key: "github.com/acme/widget" }, cwd);
    assert.equal((await ctx.call("memroot.search", { query: "q" }, cwd)).ok, true);
    assert.deepEqual(lastArgs(), { query: "q", project_id: "p-widget" }, cwd);
  }

  // A repository without origin binds by the absolute path of its root, shared by its worktrees.
  const root = realpathSync(local.main);
  assert.deepEqual((await ctx.call("memroot.project-use", { project: "p-local" }, local.worktree)).output,
    { scope: "repository", key: root, project: "p-local" });
  assert.deepEqual(await status(local.main), { id: "p-local", source: "repository", key: root });
  await ctx.call("memroot.save", { content: "c" }, local.nested);
  assert.deepEqual(lastArgs(), { content: "c", project: "p-local" });

  // With "global": true, project-use sets the global default even inside a repository.
  assert.deepEqual((await ctx.call("memroot.project-use", { project: "p-global", global: true }, widget.worktree)).output,
    { scope: "global", project: "p-global" });
  // The binding wins over the global default; outside a repository the default applies.
  assert.deepEqual(await status(widget.worktree), { id: "p-widget", source: "repository", key: "github.com/acme/widget" });
  assert.deepEqual(await status(ctx.root), { id: "p-global", source: "global" });
  await ctx.call("memroot.search", { query: "q" }, ctx.root);
  assert.deepEqual(lastArgs(), { query: "q", project_id: "p-global" });

  // An explicit project in the input wins over the binding.
  await ctx.call("memroot.search", { query: "q", project_id: "p-explicit" }, widget.worktree);
  assert.deepEqual(lastArgs(), { query: "q", project_id: "p-explicit" });
  // memroot.status uses the explicit project only locally: connection_status takes no arguments.
  const explicitStatus = await ctx.call("memroot.status", { project_id: "p-explicit" }, widget.worktree);
  assert.equal(explicitStatus.ok, true, explicitStatus.message);
  assert.deepEqual(explicitStatus.output.resolved_project, { id: "p-explicit", source: "explicit" });
  assert.deepEqual(lastArgs(), {});

  // project-use with {} shows the resolution; {"project": null} removes the repository's binding.
  assert.deepEqual((await ctx.call("memroot.project-use", {}, widget.nested)).output,
    { resolved_project: { id: "p-widget", source: "repository", key: "github.com/acme/widget" }, repository: { key: "github.com/acme/widget", project: "p-widget" }, global: "p-global" });
  assert.deepEqual((await ctx.call("memroot.project-use", { project: null }, widget.worktree)).output,
    { scope: "repository", key: "github.com/acme/widget", project: null });
  assert.deepEqual(await status(widget.main), { id: "p-global", source: "global" });
  assert.deepEqual(await status(local.main), { id: "p-local", source: "repository", key: root });
});

test("memroot: with no binding and no default, memory commands ask for a project", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const widget = repository(ctx, "widget", "git@github.com:acme/widget.git");
  assert.deepEqual((await ctx.call("memroot.status", undefined, widget.worktree)).output.resolved_project, { id: null, source: "none" });
  for (const [name, input] of [["memroot.search", { query: "q" }], ["memroot.save", { content: "c" }], ["memroot.feedback", { memory_id: "m1" }]]) {
    const calls = ctx.fake.state.calls.length;
    const result = await ctx.call(name, input, widget.worktree);
    assert.equal(result.ok, false, name);
    for (const command of ["memroot.projects", "memroot.project-create", "memroot.project-use"]) assert.match(result.message, new RegExp(command.replace(".", "\\.")), name);
    assert.match(result.message, /github\.com\/acme\/widget/);
    assert.match(result.message, /ask the user/i);
    assert.equal(ctx.fake.state.calls.length, calls, name + " must not call the tool");
  }
  // Tools that take no project still work.
  assert.equal((await ctx.call("memroot.schema", undefined, widget.worktree)).ok, true);
  assert.equal((await ctx.call("memroot.projects", undefined, widget.worktree)).ok, true);
  // An explicit project needs no binding.
  assert.equal((await ctx.call("memroot.search", { query: "q", project_id: "p-explicit" }, widget.worktree)).ok, true);
  // Outside a repository the message has no repository key but the same instructions.
  const outside = await ctx.call("memroot.search", { query: "q" });
  assert.equal(outside.ok, false);
  assert.match(outside.message, /memroot\.project-use/);
});
