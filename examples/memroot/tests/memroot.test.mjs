import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { normalizeRemote } from "../lib/project.mjs";
import { startFakeMemroot } from "./memroot-fake-server.mjs";
import { ordinaryTexts, secretSamples } from "./memroot-samples.mjs";

const cli = resolve("dist/cli.js");
const plugin = resolve("examples/memroot");
const hasScript = spawnSync("script", ["--version"]).status === 0 || process.platform === "darwin";
/** The kind, importance and confidence every memroot.save needs. */
const CHOSEN = { kind: "fix", importance: 2, confidence: 0.5 };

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
  delete env.T3CODE_THREAD_ID;
  const run = (args, options = {}) => {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...env, ...options.env }, input: options.input, timeout: 30_000 });
    if (result.error) throw result.error;
    return result;
  };
  // Commands run asynchronously so that the fake server in this process can answer them.
  const runAsync = (args, cwd = root, extraEnv = {}) => new Promise((resolveRun, reject) => {
    execFile(process.execPath, [cli, ...args], { encoding: "utf8", cwd, env: { ...env, PWD: cwd, ...extraEnv }, timeout: 30_000 }, (error, stdout, stderr) => {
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
  const call = async (name, input, cwd, extraEnv) => {
    const result = await runAsync(["call", name, ...(input === undefined ? [] : [JSON.stringify(input)])], cwd, extraEnv);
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

const PROJECT_PROMPT = /Enter the number of a project/g;

/**
 * Runs memroot.login in a pseudo-terminal; `answer(url, write)` completes the browser step, and each
 * project prompt after it gets the next line of `projects` (none once they run out).
 */
async function loginInTerminal(ctx, answer, projects = ["Default project"]) {
  const command = [process.execPath, cli, "call", "memroot.login"].map(part => "'" + part + "'").join(" ");
  const args = process.platform === "darwin" ? ["-q", "/dev/null", "sh", "-c", command] : ["-qec", command, "/dev/null"];
  const child = spawn("script", args, { env: { ...ctx.env, T3_BRIDGE_TIMEOUT_MS: "20000" }, stdio: ["pipe", "pipe", "pipe"] });
  let output = "";
  let answered = false;
  let prompts = 0;
  const write = line => child.stdin.write(line + "\r");
  const done = new Promise(resolveDone => child.on("close", code => resolveDone(code)));
  await new Promise((resolveUrl, reject) => {
    const timer = setTimeout(() => reject(new Error("no authorization URL in: " + output)), 15_000);
    const read = chunk => {
      output += chunk.toString("utf8");
      const match = /(http:\/\/127\.0\.0\.1:\d+\/authorize\?\S+)/.exec(output);
      if (match && !answered) {
        answered = true;
        clearTimeout(timer);
        Promise.resolve(answer(match[1], write)).then(resolveUrl, reject);
      }
      for (const count = (output.match(PROJECT_PROMPT) ?? []).length; prompts < count; prompts++) {
        if (prompts < projects.length) write(projects[prompts]);
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    done.then(() => { if (!answered) { clearTimeout(timer); resolveUrl(); } });
  });
  const code = await done;
  child.stdin.destroy();
  return { code, output, prompts };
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
    const input = { "memroot.search": { query: "x" }, "memroot.save": { title: "t", lesson: "l", ...CHOSEN } }[name];
    const result = await ctx.call(name, input);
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
  // The login created and selected the project named at its prompt.
  const selected = JSON.parse(readFileSync(join(ctx.data, "settings.json"), "utf8")).defaultProject;
  const status = await ctx.call("memroot.status");
  assert.equal(status.ok, true, status.message);
  assert.deepEqual(status.output, { connected: true, account: "test@example.com", resolved_project: { id: selected, source: "global", name: "Default project" } });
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

/** The project the login output names, from the command's JSON line. */
const loginProject = output => JSON.parse(/\{"loggedIn":true.*\}/.exec(output)[0]).project;
const defaultProject = ctx => JSON.parse(readFileSync(join(ctx.data, "settings.json"), "utf8")).defaultProject;

async function loginWithProjects(t, projects) {
  const fake = await startFakeMemroot();
  t.after(fake.close);
  fake.state.projects.push({ project_id: "p-alpha", name: "Alpha" }, { project_id: "p-beta", name: "Beta" });
  return { ...setup(t, fake.base), fake };
}

test("memroot: after sign-in, login lists the projects and a number selects one as the global default", { skip: !hasScript }, async t => {
  const ctx = await loginWithProjects(t);
  const { code, output, prompts } = await loginInTerminal(ctx, approveOnLoopback, ["2"]);
  assert.equal(code, 0, output);
  assert.equal(prompts, 1);
  assert.match(output, /1\. Alpha/);
  assert.match(output, /2\. Beta/);
  assert.match(output, /memroot uses the project Beta/);
  assert.deepEqual(loginProject(output), { id: "p-beta", name: "Beta", created: false });
  assert.equal(defaultProject(ctx), "p-beta");
  assert.equal(ctx.fake.state.calls.filter(call => call.name === "projects_create").length, 0);
  const status = await ctx.call("memroot.status");
  assert.deepEqual(status.output.resolved_project, { id: "p-beta", source: "global", name: "Beta" });
  for (const token of [tokensOf(ctx).access_token, tokensOf(ctx).refresh_token]) assert.ok(!output.includes(token));
});

test("memroot: at the login prompt a new name creates the project and selects it", { skip: !hasScript }, async t => {
  const ctx = await loginWithProjects(t);
  const { code, output } = await loginInTerminal(ctx, approveOnLoopback, ["Gamma"]);
  assert.equal(code, 0, output);
  const project = loginProject(output);
  assert.equal(project.name, "Gamma");
  assert.equal(project.created, true);
  const creates = ctx.fake.state.calls.filter(call => call.name === "projects_create");
  assert.equal(creates.length, 1);
  assert.equal(creates[0].arguments.name, "Gamma");
  assert.ok(creates[0].arguments.idempotency_key.length >= 16);
  assert.equal(defaultProject(ctx), project.id);
  assert.match(output, /memroot uses the project Gamma/);
  assert.deepEqual((await ctx.call("memroot.status")).output.resolved_project, { id: project.id, source: "global", name: "Gamma" });
});

test("memroot: at the login prompt empty input keeps the current project", { skip: !hasScript }, async t => {
  const ctx = await loginWithProjects(t);
  assert.equal((await ctx.call("memroot.project-use", { project: "p-alpha" })).ok, true);
  const { code, output, prompts } = await loginInTerminal(ctx, approveOnLoopback, [""]);
  assert.equal(code, 0, output);
  assert.equal(prompts, 1);
  assert.match(output, /1\. Alpha \(current\)/);
  assert.match(output, /press Enter to keep Alpha/);
  assert.deepEqual(loginProject(output), { id: "p-alpha", name: "Alpha", created: false });
  assert.equal(defaultProject(ctx), "p-alpha");
});

test("memroot: at the login prompt empty input without a current project asks again", { skip: !hasScript }, async t => {
  const ctx = await loginWithProjects(t);
  const { code, output, prompts } = await loginInTerminal(ctx, approveOnLoopback, ["", "7", "1"]);
  assert.equal(code, 0, output);
  assert.equal(prompts, 3);
  assert.doesNotMatch(output, /press Enter to keep/);
  assert.match(output, /No project is selected yet/);
  assert.match(output, /There is no project number 7/);
  assert.deepEqual(loginProject(output), { id: "p-alpha", name: "Alpha", created: false });
  assert.equal(defaultProject(ctx), "p-alpha");
  assert.equal(ctx.fake.state.calls.filter(call => call.name === "projects_create").length, 0);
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

test("memroot: the other tool commands pass their input through and fill the default project from the tool schema", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const expect = async (name, input, tool) => {
    const result = await ctx.call(name, input);
    assert.equal(result.ok, true, name + ": " + result.message);
    assert.deepEqual(ctx.fake.state.calls.at(-1), { name: tool, arguments: input ?? {} }, name);
    return result.output;
  };
  await expect("memroot.projects", undefined, "projects_list");
  await expect("memroot.project-create", { name: "my-project" }, "projects_create");
  await expect("memroot.schema", {}, "memory_request_schema");
  // memroot.search and memroot.save build memroot's input from their short forms (tests below).
  await expect("memroot.archive", { memory_id: "m1" }, "memory_archive");
  await expect("memroot.restore", { memory_id: "m1" }, "memory_restore");
  await expect("memroot.feedback", { memory_id: "m1", helpful: true, projectIds: ["p-1"] }, "memory_feedback");

  // Outside any repository, project-use sets the global default.
  assert.deepEqual((await ctx.call("memroot.project-use", { project: "p-42" })).output, { scope: "global", project: "p-42" });
  assert.deepEqual((await ctx.call("memroot.project-use")).output, { resolved_project: { id: "p-42", source: "global" }, repository: null, global: "p-42" });
  await ctx.call("memroot.search", { query: "q" });
  assert.deepEqual(ctx.fake.state.calls.at(-1).arguments, { project_id: "p-42", retrieval_request: { schema_version: 1, query: "q", budget: { max_items: 5 } } });
  assert.equal((await ctx.call("memroot.save", { title: "t", lesson: "l", ...CHOSEN })).ok, true);
  assert.equal(ctx.fake.state.calls.at(-1).arguments.project_id, "p-42");
  await ctx.call("memroot.feedback", { memory_id: "m1" });
  assert.deepEqual(ctx.fake.state.calls.at(-1).arguments, { memory_id: "m1", projectIds: ["p-42"] });
  await ctx.call("memroot.search", { query: "q", project: "other" });
  assert.deepEqual(ctx.fake.state.calls.at(-1).arguments, { project_id: "other", retrieval_request: { schema_version: 1, query: "q", budget: { max_items: 5 } } });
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
  // The login's own project calls already renew such a short-lived token; count from here.
  const before = ctx.fake.state.grants.length;
  const result = await ctx.call("memroot.status");
  assert.equal(result.ok, true, result.message);
  assert.equal(ctx.fake.state.grants[0], "authorization_code");
  assert.deepEqual(ctx.fake.state.grants.slice(before), ["refresh_token"]);
  assert.notEqual(tokensOf(ctx).access_token, first);
  assert.ok(!result.raw.includes(tokensOf(ctx).access_token));
});

test("memroot: a token the server rejects is refreshed and the call retried", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  ctx.fake.state.access.clear();
  const result = await ctx.call("memroot.search", { query: "x", project: "p-1" });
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
    // Assembled at run time, so that this file holds no credential-shaped URL (lib/secrets.mjs).
    "https://user:" + "secret-token" + "@GitHub.COM/acknap/t3-bridge.git",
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

test("memroot: projects resolve: explicit, then the repository binding, then the global default", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const widget = repository(ctx, "widget", "https://user:secret@GitHub.com/acme/widget.git");
  const local = repository(ctx, "local");
  const lastArgs = () => ctx.fake.state.calls.at(-1).arguments;
  const lastProject = () => lastArgs().project_id;
  const status = async cwd => {
    const result = await ctx.call("memroot.status", undefined, cwd);
    assert.equal(result.ok, true, result.message);
    return result.output.resolved_project;
  };

  // With "repository": true, project-use binds the caller's repository; every worktree and subfolder shares the binding.
  assert.deepEqual((await ctx.call("memroot.project-use", { project: "p-widget", repository: true }, widget.main)).output,
    { scope: "repository", key: "github.com/acme/widget", project: "p-widget" });
  for (const cwd of [widget.main, widget.worktree, widget.nested]) {
    assert.deepEqual(await status(cwd), { id: "p-widget", source: "repository", key: "github.com/acme/widget", name: null }, cwd);
    assert.equal((await ctx.call("memroot.search", { query: "q" }, cwd)).ok, true);
    assert.equal(lastProject(), "p-widget", cwd);
  }

  // A repository without origin binds by the absolute path of its root, shared by its worktrees.
  const root = realpathSync(local.main);
  assert.deepEqual((await ctx.call("memroot.project-use", { project: "p-local", repository: true }, local.worktree)).output,
    { scope: "repository", key: root, project: "p-local" });
  assert.deepEqual(await status(local.main), { id: "p-local", source: "repository", key: root, name: null });
  assert.equal((await ctx.call("memroot.save", { title: "t", lesson: "l", ...CHOSEN }, local.nested)).ok, true);
  assert.equal(lastProject(), "p-local");

  // Without the flag, project-use sets the global default even inside a repository; the old "global": true is still accepted.
  assert.deepEqual((await ctx.call("memroot.project-use", { project: "p-global" }, widget.worktree)).output,
    { scope: "global", project: "p-global" });
  assert.deepEqual((await ctx.call("memroot.project-use", { project: "p-global", global: true }, widget.worktree)).output,
    { scope: "global", project: "p-global" });
  // The binding wins over the global default; outside a repository the default applies.
  assert.deepEqual(await status(widget.worktree), { id: "p-widget", source: "repository", key: "github.com/acme/widget", name: null });
  assert.deepEqual(await status(ctx.root), { id: "p-global", source: "global", name: null });
  await ctx.call("memroot.search", { query: "q" }, ctx.root);
  assert.equal(lastProject(), "p-global");

  // An explicit project in the input wins over the binding.
  await ctx.call("memroot.search", { query: "q", project: "p-explicit" }, widget.worktree);
  assert.equal(lastProject(), "p-explicit");
  // memroot.status uses the explicit project only locally: connection_status takes no arguments.
  const explicitStatus = await ctx.call("memroot.status", { project_id: "p-explicit" }, widget.worktree);
  assert.equal(explicitStatus.ok, true, explicitStatus.message);
  assert.deepEqual(explicitStatus.output.resolved_project, { id: "p-explicit", source: "explicit", name: null });
  assert.deepEqual(ctx.fake.state.calls.filter(call => call.name === "connection_status").at(-1).arguments, {});

  // project-use with {} shows the resolution; {"project": null, "repository": true} removes the repository's binding.
  assert.deepEqual((await ctx.call("memroot.project-use", {}, widget.nested)).output,
    { resolved_project: { id: "p-widget", source: "repository", key: "github.com/acme/widget" }, repository: { key: "github.com/acme/widget", project: "p-widget" }, global: "p-global" });
  assert.deepEqual((await ctx.call("memroot.project-use", { project: null, repository: true }, widget.worktree)).output,
    { scope: "repository", key: "github.com/acme/widget", project: null });
  assert.deepEqual(await status(widget.main), { id: "p-global", source: "global", name: null });
  assert.deepEqual(await status(local.main), { id: "p-local", source: "repository", key: root, name: null });
  assert.equal(JSON.parse(readFileSync(join(ctx.data, "bindings.json"), "utf8"))["github.com/acme/widget"], undefined);
});

test("memroot: project-use by name selects the project with that name or creates it, as the global default unless \"repository\": true", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const widget = repository(ctx, "widget", "git@github.com:acme/widget.git");
  ctx.fake.state.projects.push({ project_id: "p-existing", name: "Existing" }, { project_id: "p-similar", name: "Existing copy" });
  const creates = () => ctx.fake.state.calls.filter(call => call.name === "projects_create");
  const status = async cwd => {
    const result = await ctx.call("memroot.status", undefined, cwd);
    assert.equal(result.ok, true, result.message);
    return result.output.resolved_project;
  };
  const bindings = () => (existsSync(join(ctx.data, "bindings.json")) ? JSON.parse(readFileSync(join(ctx.data, "bindings.json"), "utf8")) : {});
  const before = creates().length;

  // An existing name, from inside a repository without the flag: the global default, no project created.
  const existing = await ctx.call("memroot.project-use", { name: "Existing" }, widget.worktree);
  assert.equal(existing.ok, true, existing.message);
  assert.deepEqual(existing.output, { scope: "global", project: "p-existing", name: "Existing", created: false });
  assert.equal(creates().length, before);
  assert.equal(bindings()["github.com/acme/widget"], undefined);
  assert.deepEqual(await status(widget.main), { id: "p-existing", source: "global", name: "Existing" });
  assert.deepEqual(await status(ctx.root), { id: "p-existing", source: "global", name: "Existing" });

  // A missing name creates the project with a key derived from the name, and selects it.
  const created = await ctx.call("memroot.project-use", { name: "Brand new" }, widget.worktree);
  assert.equal(created.ok, true, created.message);
  assert.equal(created.output.scope, "global");
  assert.equal(created.output.name, "Brand new");
  assert.equal(created.output.created, true);
  assert.equal(creates().length, before + 1);
  const { name, idempotency_key: key } = creates().at(-1).arguments;
  assert.equal(name, "Brand new");
  assert.ok(key.length >= 16 && key.length <= 128, key);
  assert.deepEqual(await status(widget.main), { id: created.output.project, source: "global", name: "Brand new" });
  assert.equal((await ctx.call("memroot.search", { query: "q" }, widget.nested)).ok, true);
  assert.equal(ctx.fake.state.calls.at(-1).arguments.project_id, created.output.project);
  // The same name again finds the project; no second one is created.
  assert.deepEqual((await ctx.call("memroot.project-use", { name: "Brand new" })).output, { scope: "global", project: created.output.project, name: "Brand new", created: false });
  assert.equal(creates().length, before + 1);
  assert.equal(ctx.fake.state.projects.filter(project => project.name === "Brand new").length, 1);
  // The key is the same for the same name, so a retried creation returns the first project.
  const listed = ctx.fake.state.projects;
  ctx.fake.state.projects = listed.filter(project => project.name !== "Brand new");
  assert.equal((await ctx.call("memroot.project-use", { name: "Brand new" })).output.project, created.output.project);
  assert.equal(creates().at(-1).arguments.idempotency_key, key);
  ctx.fake.state.projects = listed;

  // With "repository": true, the name binds the caller's repository and the global default stays.
  const bound = await ctx.call("memroot.project-use", { name: "Existing", repository: true }, widget.nested);
  assert.equal(bound.ok, true, bound.message);
  assert.deepEqual(bound.output, { scope: "repository", key: "github.com/acme/widget", project: "p-existing", name: "Existing", created: false });
  assert.deepEqual(await status(widget.main), { id: "p-existing", source: "repository", key: "github.com/acme/widget", name: "Existing" });
  assert.deepEqual(await status(ctx.root), { id: created.output.project, source: "global", name: "Brand new" });

  // Inputs that do not say what to do are refused before anything is sent.
  const calls = ctx.fake.state.calls.length;
  for (const [input, problem] of [
    [{ name: "Existing", project: "p-existing" }, /either/],
    [{ name: "" }, /name/],
    [{ name: 7 }, /name/],
    [{ name: "x".repeat(65) }, /64/],
    [{ project: "p-1", repository: "yes" }, /repository/],
    [{ project: "p-1", repository: true, global: true }, /repository/],
    [{ project: "p-1", repo: true }, /repo/],
  ]) {
    const result = await ctx.call("memroot.project-use", input, widget.main);
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.match(result.message, problem, JSON.stringify(input));
  }
  // Outside any repository there is nothing to bind.
  const outside = await ctx.call("memroot.project-use", { project: "p-1", repository: true });
  assert.equal(outside.ok, false);
  assert.match(outside.message, /git repository/);
  assert.equal(ctx.fake.state.calls.length, calls);
});

test("memroot: with no project, memory commands fail with a message naming memroot.login and memroot.project-use", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  // Login selects a project; removing the global default leaves none.
  assert.deepEqual((await ctx.call("memroot.project-use", { project: null })).output, { scope: "global", project: null });
  const widget = repository(ctx, "widget", "git@github.com:acme/widget.git");
  assert.deepEqual((await ctx.call("memroot.status", undefined, widget.worktree)).output.resolved_project, { id: null, source: "none" });
  for (const [name, input] of [["memroot.search", { query: "q" }], ["memroot.save", { title: "t", lesson: "l", ...CHOSEN }], ["memroot.feedback", { memory_id: "m1" }]]) {
    const calls = ctx.fake.state.calls.length;
    const result = await ctx.call(name, input, widget.worktree);
    assert.equal(result.ok, false, name);
    assert.match(result.message, /No memroot project is selected/, name);
    assert.match(result.message, /T3_BRIDGE_TIMEOUT_MS=600000 t3-bridge call memroot\.login/, name);
    assert.match(result.message, /t3-bridge call memroot\.project-use '\{"name": "<project name>"\}'/, name);
    assert.match(result.message, /do not choose or create a project/i, name);
    assert.match(result.message, /continue the task without memory/i, name);
    assert.doesNotMatch(result.message, /memroot\.project-create/, name);
    assert.equal(ctx.fake.state.calls.length, calls, name + " must not call the tool");
    assert.equal(usageLines(ctx).at(-1).error, "no_project", name);
  }
  // Tools that take no project still work.
  assert.equal((await ctx.call("memroot.schema", undefined, widget.worktree)).ok, true);
  assert.equal((await ctx.call("memroot.projects", undefined, widget.worktree)).ok, true);
  // An explicit project needs no selection.
  assert.equal((await ctx.call("memroot.search", { query: "q", project: "p-explicit" }, widget.worktree)).ok, true);
  // Outside a repository the message is the same.
  const outside = await ctx.call("memroot.search", { query: "q" });
  assert.equal(outside.ok, false);
  assert.match(outside.message, /memroot\.login[^]*memroot\.project-use/);
});

// Short forms, git context and the usage log (spec "memroot ergonomics and usage stats", v1).

const PROJECT = "00000000-0000-0000-0000-000000000001";
const KINDS = Object.fromEntries(["architecture_decision", "invariant", "convention", "bug", "root_cause", "fix", "failed_approach", "preference", "code_landmark", "ownership_boundary", "procedure"].map(kind => [kind, kind]));
KINDS.decision = "architecture_decision";
const usageLines = ctx => {
  const file = join(ctx.data, "usage.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
};

test("memroot: a short-form search sends memroot's retrieval_request with the query and paths", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const result = await ctx.call("memroot.search", { query: "deploy order of the database migration", paths: ["scripts/deploy.sh"], project: PROJECT });
  assert.equal(result.ok, true, result.message);
  // Outside any repository: no git context.
  assert.deepEqual(ctx.fake.state.calls.at(-1), {
    name: "memory_retrieve",
    arguments: { project_id: PROJECT, retrieval_request: { schema_version: 1, query: "deploy order of the database migration", context: { paths: ["scripts/deploy.sh"] }, budget: { max_items: 5 } } },
  });
  assert.deepEqual(result.output.pack, []);
});

test("memroot: a short-form save of each kind sends a valid memory_request", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const keys = new Set();
  for (const kind of Object.keys(KINDS)) {
    const input = { title: "Migrate before deploy " + kind, lesson: "Run the migration before the deploy.", project: PROJECT, ...CHOSEN, kind };
    if (kind === "fix") Object.assign(input, { why: "The deploy failed on a missing column.", paths: ["scripts/deploy.sh"] });
    const result = await ctx.call("memroot.save", input);
    // The fake server refuses a memory_request that does not match memroot's recorded schema.
    assert.equal(result.ok, true, kind + ": " + result.message);
    const { name, arguments: args } = ctx.fake.state.calls.at(-1);
    assert.equal(name, "memory_create");
    assert.deepEqual(Object.keys(args).sort(), ["idempotency_key", "memory_request", "project_id"]);
    assert.equal(args.project_id, PROJECT);
    assert.ok(args.idempotency_key.length >= 16 && args.idempotency_key.length <= 128);
    keys.add(args.idempotency_key);
    const request = args.memory_request;
    assert.equal(request.schema_version, 2);
    assert.deepEqual(request.memory, { kind: KINDS[kind], title: input.title, summary: input.lesson });
    assert.equal(request.assertions.length, 1);
    assert.equal(request.assertions[0].statement, input.lesson);
    assert.equal(request.evidence[0].kind, "agent_initiated");
    if (kind === "fix") {
      assert.match(request.evidence[0].summary, /missing column/);
      assert.match(request.evidence[0].summary, /scripts\/deploy\.sh/);
    }
    assert.equal(request.entities, undefined, "no git context outside a repository");
  }
  assert.equal(keys.size, 12, "each memory gets its own idempotency key");
  // The same save again sends the same key, so a retry does not store a second memory.
  await ctx.call("memroot.save", { title: "Migrate before deploy decision", lesson: "Run the migration before the deploy.", project: PROJECT, ...CHOSEN, kind: "decision" });
  assert.ok(keys.has(ctx.fake.state.calls.at(-1).arguments.idempotency_key));
});

test("memroot: inside a git repository search sends HEAD and changed paths, save also the branch, never file contents", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  await ctx.call("memroot.project-use", { project: PROJECT });
  const repo = join(ctx.root, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  git(repo, "init", "-q", "-b", "feature/context");
  git(repo, "remote", "add", "origin", "git@github.com:acme/widget.git");
  writeFileSync(join(repo, "src", "kept.txt"), "COMMITTED-CONTENT-7f3a\n");
  writeFileSync(join(repo, "src", "changed.txt"), "COMMITTED-CONTENT-8b2c\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const head = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "src", "changed.txt"), "MODIFIED-CONTENT-1d9e\n");
  mkdirSync(join(repo, "notes"));
  writeFileSync(join(repo, "notes", "new.txt"), "UNTRACKED-CONTENT-5c4a\n");
  const changed = ["notes/new.txt", "src/changed.txt"];

  // Called from a subfolder: paths are still relative to the repository root.
  const search = await ctx.call("memroot.search", { query: "widget build" }, join(repo, "src"));
  assert.equal(search.ok, true, search.message);
  const request = ctx.fake.state.calls.at(-1).arguments.retrieval_request;
  assert.deepEqual(request.git_state, { repository_entity_id: "github.com/acme/widget", commit_oid: head, changed_paths: changed });
  // No task given: no context.task, and no sentence about the branch.
  assert.equal(request.context, undefined);

  const save = await ctx.call("memroot.save", { title: "Widget build", lesson: "The widget builds with make.", paths: ["Makefile"], ...CHOSEN }, join(repo, "src"));
  assert.equal(save.ok, true, save.message);
  const entities = ctx.fake.state.calls.at(-1).arguments.memory_request.entities;
  const bySubtype = subtype => entities.filter(entity => entity.subtype === subtype).map(entity => entity.identity);
  assert.deepEqual(bySubtype("repository"), [{ normalized_remote_or_local_repository_identity: "github.com/acme/widget" }]);
  assert.deepEqual(bySubtype("branch").map(identity => identity.ref_name), ["feature/context"]);
  assert.deepEqual(bySubtype("commit").map(identity => identity.commit_oid), [head]);
  assert.deepEqual(bySubtype("file").map(identity => identity.normalized_posix_path).sort(), ["Makefile", ...changed]);

  const sent = JSON.stringify(ctx.fake.state.calls);
  for (const content of ["COMMITTED-CONTENT-7f3a", "COMMITTED-CONTENT-8b2c", "MODIFIED-CONTENT-1d9e", "UNTRACKED-CONTENT-5c4a"]) assert.ok(!sent.includes(content), content);
  assert.ok(!sent.includes("src/kept.txt"), "unchanged files are not sent");
});

test("memroot: outside a git repository no git context is sent", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const outside = join(ctx.root, "plain");
  mkdirSync(outside);
  writeFileSync(join(outside, "file.txt"), "x");
  assert.equal((await ctx.call("memroot.search", { query: "q", project: PROJECT }, outside)).ok, true);
  assert.deepEqual(ctx.fake.state.calls.at(-1).arguments.retrieval_request, { schema_version: 1, query: "q", budget: { max_items: 5 } });
  assert.equal((await ctx.call("memroot.save", { title: "t", lesson: "l", project: PROJECT, ...CHOSEN }, outside)).ok, true);
  const request = ctx.fake.state.calls.at(-1).arguments.memory_request;
  assert.equal(request.entities, undefined);
  assert.ok(!JSON.stringify(request).includes("file.txt"));
});

test("memroot: old nested inputs and unknown keys fail with a message that shows the short form", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const searchForm = /memroot\.search takes only[^]*\{"query": /;
  const saveForm = /memroot\.save takes only[^]*\{"title": [^]*"lesson": [^]*"kind": [^]*architecture_decision[^]*procedure[^]*"importance": [^]*"confidence": /;
  const cases = [
    ["memroot.search", { retrieval_request: { schema_version: 1, query: "q" } }, searchForm, /retrieval_request/],
    ["memroot.search", { query: "q", project_id: PROJECT }, searchForm, /project_id/],
    ["memroot.search", { query: "q", task: 3 }, searchForm, /task/],
    ["memroot.search", { query: "q", task: "" }, searchForm, /task/],
    ["memroot.search", { query: "q", task: ["x"] }, searchForm, /task/],
    ["memroot.search", {}, searchForm, /query/],
    ["memroot.search", { query: "" }, searchForm, /query/],
    ["memroot.search", { query: "q", paths: "src" }, searchForm, /paths/],
    ["memroot.save", { idempotency_key: "k".repeat(20), memory_request: { schema_version: 2 } }, saveForm, /memory_request/],
    ["memroot.save", { title: "t", lesson: "l", summary: "s" }, saveForm, /summary/],
    ["memroot.save", { title: "t" }, saveForm, /lesson/],
    ["memroot.save", { title: "t", lesson: "l", ...CHOSEN, kind: "gotcha" }, saveForm, /gotcha/],
    ["memroot.save", { title: "t", lesson: "l", ...CHOSEN, why: 3 }, saveForm, /why/],
  ];
  for (const [name, input, form, problem] of cases) {
    const calls = ctx.fake.state.calls.length;
    const result = await ctx.call(name, input);
    assert.equal(result.ok, false, name + " " + JSON.stringify(input));
    assert.match(result.message, form, JSON.stringify(input));
    assert.match(result.message, problem, JSON.stringify(input));
    assert.equal(ctx.fake.state.calls.length, calls, "nothing is sent for " + JSON.stringify(input));
  }
});

test("memroot: every call writes one private usage line without the query or memory text", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const thread = { T3CODE_THREAD_ID: "thread-1" };
  ctx.fake.state.pack = [{ memory_id: "m1" }, { memory_id: "m2" }];
  const before = usageLines(ctx).length;
  assert.equal((await ctx.call("memroot.search", { query: "SECRET-QUERY-6e1f", project: PROJECT }, undefined, thread)).ok, true);
  ctx.fake.state.pack = [];
  assert.equal((await ctx.call("memroot.search", { query: "SECRET-QUERY-6e1f", project: PROJECT })).ok, true);
  assert.equal((await ctx.call("memroot.save", { title: "SECRET-TITLE-2b7d", lesson: "SECRET-LESSON-9a0c", project: PROJECT, ...CHOSEN }, undefined, thread)).ok, true);
  assert.equal((await ctx.call("memroot.save", { title: "SECRET-TITLE-2b7d" }, undefined, thread)).ok, false);
  assert.equal((await ctx.call("memroot.archive", { memory_id: "missing" })).ok, false);
  assert.equal((await ctx.call("memroot.schema")).ok, true);

  const lines = usageLines(ctx).slice(before);
  assert.equal(lines.length, 6);
  for (const line of lines) assert.match(line.time, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  const strip = ({ time, ...rest }) => rest;
  assert.deepEqual(lines.map(strip), [
    { command: "memroot.search", ok: true, hits: 2, thread: "thread-1" },
    { command: "memroot.search", ok: true, hits: 0 },
    { command: "memroot.save", ok: true, kind: "fix", importance: 2, confidence: 0.5, thread: "thread-1" },
    { command: "memroot.save", ok: false, error: "invalid_input", thread: "thread-1" },
    { command: "memroot.archive", ok: false },
    { command: "memroot.schema", ok: true },
  ]);
  const text = readFileSync(join(ctx.data, "usage.jsonl"), "utf8");
  for (const secret of ["SECRET-QUERY-6e1f", "SECRET-TITLE-2b7d", "SECRET-LESSON-9a0c"]) assert.ok(!text.includes(secret), secret);
  assert.equal(statSync(join(ctx.data, "usage.jsonl")).mode & 0o777, 0o600);
});

test("memroot: memroot's own error code reaches the usage log", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  // A short form the plugin accepts but memroot refuses: a path memroot's schema does not allow.
  const result = await ctx.call("memroot.search", { query: "q", paths: ["/etc/passwd"], project: PROJECT });
  assert.equal(result.ok, false);
  assert.match(result.message, /invalid_request/);
  assert.deepEqual(usageLines(ctx).at(-1).error, "invalid_request");
});

test("memroot: the usage log keeps the newest 10 000 lines", async t => {
  const ctx = setup(t);
  mkdirSync(ctx.data, { recursive: true });
  const old = Array.from({ length: 10_001 }, (_, index) => JSON.stringify({ time: "2026-01-01T00:00:00.000Z", command: "memroot.search", ok: true, hits: 0, n: index }));
  writeFileSync(join(ctx.data, "usage.jsonl"), old.join("\n") + "\n", { mode: 0o600 });
  assert.equal((await ctx.call("memroot.stats")).ok, true);
  const lines = usageLines(ctx);
  assert.equal(lines.length, 10_000);
  assert.equal(lines[0].n, 2);
  assert.equal(lines.at(-1).command, "memroot.stats");
  assert.equal(statSync(join(ctx.data, "usage.jsonl")).mode & 0o777, 0o600);
});

test("memroot: memroot.stats counts calls, hits, saves and threads in the usage log", async t => {
  const ctx = setup(t);
  // Without a log, stats reports zero calls.
  const empty = await ctx.call("memroot.stats");
  assert.equal(empty.ok, true, empty.message);
  assert.equal(empty.output.calls, 0);
  assert.equal(empty.output.searches.threads, 0);
  assert.equal(empty.output.searches.repeat_threads, 0);
  const fixture = [
    { time: "2026-12-06T23:59:59.000Z", command: "memroot.search", ok: true, hits: 3, thread: "a" },
    { time: "2026-12-07T08:00:00.000Z", command: "memroot.search", ok: true, hits: 0, thread: "a" },
    { time: "2026-12-07T09:00:00.000Z", command: "memroot.search", ok: false, error: "rate_limited", thread: "b" },
    { time: "2026-12-07T10:00:00.000Z", command: "memroot.search", ok: true, hits: 1 },
    { time: "2026-12-07T11:00:00.000Z", command: "memroot.save", ok: true, thread: "b" },
    { time: "2026-12-07T12:00:00.000Z", command: "memroot.save", ok: false, error: "invalid_input", thread: "c" },
    { time: "2026-12-08T00:00:00.000Z", command: "memroot.save", ok: true },
    { time: "2026-12-08T01:00:00.000Z", command: "memroot.status", ok: true, thread: "a" },
  ];
  // The fixture replaces the log, including the line of the call above; stats counts the log as it was before its own call.
  writeFileSync(join(ctx.data, "usage.jsonl"), fixture.map(line => JSON.stringify(line)).join("\n") + "\n", { mode: 0o600 });
  const result = await ctx.call("memroot.stats");
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(result.output, {
    log: join(ctx.data, "usage.jsonl"),
    calls: 8,
    failed: 2,
    from: "2026-12-06T23:59:59.000Z",
    to: "2026-12-08T01:00:00.000Z",
    by_command: { "memroot.search": 4, "memroot.save": 3, "memroot.status": 1 },
    by_day: {
      "2026-12-06": { "memroot.search": 1 },
      "2026-12-07": { "memroot.search": 3, "memroot.save": 2 },
      "2026-12-08": { "memroot.save": 1, "memroot.status": 1 },
    },
    // Thread a searched successfully twice; thread b's only search failed; one search has no thread.
    searches: { calls: 4, succeeded: 3, with_hits: 2, hit_share: 0.667, threads: 1, repeat_threads: 1 },
    saves: 2,
    saves_failed: 1,
    threads: 3,
    // These older save lines carry no chosen values, so none is counted.
    save_values: { by_kind: {}, by_importance: {}, by_confidence: {}, user_asked: 0, supersedes: 0 },
  });
});

// Memory model and skill rules (spec "memroot plugin — memory model and skill rules", v1).

/** Sends one tools/call of `name` to the fake server directly, as memroot's MCP endpoint receives it. */
async function callFake(fake, name, args) {
  const token = "at-direct-" + Math.random().toString(16).slice(2);
  fake.state.access.set(token, Date.now() + 60_000);
  const post = (body, session) => fetch(fake.base + "/mcp", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json, text/event-stream", ...(session ? { "mcp-session-id": session } : {}) },
    body: JSON.stringify(body),
  });
  const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  const session = init.headers.get("mcp-session-id");
  const reply = await (await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, session)).text();
  const result = JSON.parse(/^data: (.*)$/m.exec(reply)[1]).result;
  return { isError: Boolean(result.isError), output: JSON.parse(result.content[0].text) };
}

/** A memory_request the recorded schema accepts, with one assertion of the given values and evidence kind. */
const directRequest = (confidence, importance, evidenceKind) => ({
  schema_version: 2,
  memory: { kind: "fix", title: "t", summary: "l" },
  assertions: [{
    ref: "a1", assertion_type: "descriptive", predicate: "has_property", statement: "l",
    subject: { context_entity: "project" }, object: { literal: { type: "string", value: "t" }, qualifier: "fix" },
    confidence, importance, git_applicability: { rule: "all_commits" }, evidence_refs: ["e1"],
  }],
  memory_relations: [],
  evidence: [{ ref: "e1", kind: evidenceKind, locator_version: 1, locator: {}, summary: "s" }],
});

test("memroot fake: memory_create returns a memory_id and applies memroot's caps for the two evidence kinds", async t => {
  const fake = await startFakeMemroot();
  t.after(fake.close);
  const create = request => callFake(fake, "memory_create", { project_id: PROJECT, idempotency_key: "k".repeat(20), memory_request: request });

  const agent = await create(directRequest(0.95, 5, "agent_initiated"));
  assert.equal(agent.isError, false, JSON.stringify(agent.output));
  assert.match(agent.output.memory_id, /^\S+$/);
  assert.deepEqual(agent.output.adjusted, [
    { path: "memory_request.assertions[0].confidence", from: 0.95, to: 0.8 },
    { path: "memory_request.assertions[0].importance", from: 5, to: 4 },
  ]);
  // The echo the other tests read stays.
  assert.equal(agent.output.tool, "memory_create");
  assert.equal(agent.output.arguments.memory_request.assertions[0].confidence, 0.95);

  const user = await create(directRequest(1, 5, "user_attestation"));
  assert.equal(user.isError, false, JSON.stringify(user.output));
  assert.match(user.output.memory_id, /^\S+$/);
  assert.notEqual(user.output.memory_id, agent.output.memory_id);
  assert.equal(user.output.adjusted, undefined);

  const within = await create(directRequest(0.8, 4, "agent_initiated"));
  assert.equal(within.output.adjusted, undefined);
  // Values outside memroot's ranges are still refused.
  assert.equal((await create(directRequest(1.2, 4, "user_attestation"))).isError, true);
  assert.equal((await create(directRequest(0.5, 6, "user_attestation"))).isError, true);
});

test("memroot: a save through the fake returns the memory_id", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const result = await ctx.call("memroot.save", { title: "t", lesson: "l", project: PROJECT, ...CHOSEN });
  assert.equal(result.ok, true, result.message);
  assert.match(result.output.memory_id, /^\S+$/);
});

// The scale lines of spec decision 4, verbatim.
const IMPORTANCE_SCALE = [
  "`1`: a detail that helps only next to this code.",
  "`2`: helps anyone who works on this component.",
  "`3`: shapes how a feature or module is built, or a mistake that is likely to be repeated.",
  "`4`: a rule or decision for the whole project, or a mistake that costs data, money or security.",
  "`5`: only with `user_asked`: the user called it critical.",
];
const CONFIDENCE_SCALE = [
  "`0.3`: inferred from reading code or documents; nothing was run.",
  "`0.5`: checked partly, or seen once.",
  "`0.7`: checked by running it (a test or a command) in this task.",
  "`0.8`: checked by running it, and the cause is understood from the code.",
  "`0.9` to `1.0`: only with `user_asked`: the user stated it.",
];
const MEMROOT_KINDS = ["architecture_decision", "invariant", "convention", "bug", "root_cause", "fix", "failed_approach", "preference", "code_landmark", "ownership_boundary", "procedure"];
const VALID_SAVE = { title: "Synthetic title", lesson: "Synthetic lesson.", kind: "fix", importance: 2, confidence: 0.5, project: PROJECT };
const memoryCreates = ctx => ctx.fake.state.calls.filter(call => call.name === "memory_create");

/** Runs memroot.save with `input` and asserts that it fails before anything is sent; returns the message. */
async function refusedSave(ctx, input) {
  const calls = ctx.fake.state.calls.length;
  const result = await ctx.call("memroot.save", input);
  assert.equal(result.ok, false, JSON.stringify(input));
  assert.equal(ctx.fake.state.calls.length, calls, "nothing is sent for " + JSON.stringify(input));
  return result.message;
}

test("memroot: a save without kind, importance or confidence fails before any call with the field's scale or the kinds", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const without = key => { const { [key]: _, ...rest } = VALID_SAVE; return rest; };
  const kindMessage = await refusedSave(ctx, without("kind"));
  assert.match(kindMessage, /"kind"/);
  for (const kind of MEMROOT_KINDS) assert.ok(kindMessage.includes(kind), kind);
  const importanceMessage = await refusedSave(ctx, without("importance"));
  assert.match(importanceMessage, /"importance"/);
  for (const line of IMPORTANCE_SCALE) assert.ok(importanceMessage.includes(line), line);
  const confidenceMessage = await refusedSave(ctx, without("confidence"));
  assert.match(confidenceMessage, /"confidence"/);
  for (const line of CONFIDENCE_SCALE) assert.ok(confidenceMessage.includes(line), line);
  assert.equal(memoryCreates(ctx).length, 0);
});

test("memroot: importance 5 and confidence 0.9 need user_asked, which sends user_attestation evidence", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const importance = await refusedSave(ctx, { ...VALID_SAVE, importance: 5 });
  assert.match(importance, /"importance"/);
  for (const line of IMPORTANCE_SCALE) assert.ok(importance.includes(line), line);
  const confidence = await refusedSave(ctx, { ...VALID_SAVE, confidence: 0.9 });
  assert.match(confidence, /"confidence"/);
  for (const line of CONFIDENCE_SCALE) assert.ok(confidence.includes(line), line);
  await refusedSave(ctx, { ...VALID_SAVE, importance: 5, user_asked: false });
  assert.equal(memoryCreates(ctx).length, 0);

  for (const values of [{ importance: 5 }, { confidence: 0.9 }, { importance: 5, confidence: 1.0 }]) {
    const result = await ctx.call("memroot.save", { ...VALID_SAVE, ...values, user_asked: true });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.output.adjusted, undefined);
    const request = memoryCreates(ctx).at(-1).arguments.memory_request;
    assert.deepEqual(request.evidence.map(item => item.kind), ["user_attestation"]);
    assert.equal(request.assertions[0].importance, values.importance ?? VALID_SAVE.importance);
    assert.equal(request.assertions[0].confidence, values.confidence ?? VALID_SAVE.confidence);
  }
  for (const user_asked of [undefined, false]) {
    const result = await ctx.call("memroot.save", { ...VALID_SAVE, ...(user_asked === undefined ? {} : { user_asked }) });
    assert.equal(result.ok, true, result.message);
    assert.deepEqual(memoryCreates(ctx).at(-1).arguments.memory_request.evidence.map(item => item.kind), ["agent_initiated"]);
  }
});

test("memroot: the chosen importance and confidence are the values of the request's assertion", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  for (const [importance, confidence] of [[1, 0.1], [3, 0.3], [4, 0.8], [2, 0.65]]) {
    const result = await ctx.call("memroot.save", { ...VALID_SAVE, importance, confidence });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.output.adjusted, undefined);
    const [assertion] = memoryCreates(ctx).at(-1).arguments.memory_request.assertions;
    assert.equal(assertion.importance, importance);
    assert.equal(assertion.confidence, confidence);
  }
});

test("memroot: each of memroot's eleven kinds is sent under its own name, decision as architecture_decision", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  for (const kind of [...MEMROOT_KINDS, "decision"]) {
    const result = await ctx.call("memroot.save", { ...VALID_SAVE, title: "Kind " + kind, kind });
    assert.equal(result.ok, true, kind + ": " + result.message);
    assert.equal(memoryCreates(ctx).at(-1).arguments.memory_request.memory.kind, kind === "decision" ? "architecture_decision" : kind);
  }
  const unknown = await refusedSave(ctx, { ...VALID_SAVE, kind: "lesson" });
  assert.match(unknown, /"kind"/);
  assert.match(unknown, /lesson/);
  for (const kind of MEMROOT_KINDS) assert.ok(unknown.includes(kind), kind);
});

test("memroot: values of the wrong type or out of range fail before any call", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  for (const [values, field] of [
    [{ importance: 2.5 }, "importance"],
    [{ importance: "3" }, "importance"],
    [{ importance: 0 }, "importance"],
    [{ importance: 6, user_asked: true }, "importance"],
    [{ confidence: 0 }, "confidence"],
    [{ confidence: 0.05 }, "confidence"],
    [{ confidence: "0.5" }, "confidence"],
    [{ confidence: 1.1, user_asked: true }, "confidence"],
    [{ confidence: Number.NaN }, "confidence"],
    [{ user_asked: "yes" }, "user_asked"],
    [{ kind: 3 }, "kind"],
  ]) {
    const message = await refusedSave(ctx, { ...VALID_SAVE, ...values });
    assert.match(message, new RegExp('"' + field + '"'), JSON.stringify(values));
  }
  assert.equal(memoryCreates(ctx).length, 0);
});

test("memroot: supersedes sends a supersedes relation to that memory, and without it memory_relations stays empty", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const target = "mem-older-" + "x".repeat(10);
  const replaced = await ctx.call("memroot.save", { ...VALID_SAVE, supersedes: target });
  assert.equal(replaced.ok, true, replaced.message);
  assert.deepEqual(memoryCreates(ctx).at(-1).arguments.memory_request.memory_relations, [{ type: "supersedes", target_memory_id: target, evidence_refs: ["e1"] }]);
  const longest = await ctx.call("memroot.save", { ...VALID_SAVE, supersedes: "m".repeat(256) });
  assert.equal(longest.ok, true, longest.message);
  const plain = await ctx.call("memroot.save", VALID_SAVE);
  assert.equal(plain.ok, true, plain.message);
  assert.deepEqual(memoryCreates(ctx).at(-1).arguments.memory_request.memory_relations, []);
  for (const supersedes of ["", "m".repeat(257), 42, null]) {
    assert.match(await refusedSave(ctx, { ...VALID_SAVE, supersedes }), /"supersedes"/, JSON.stringify(supersedes));
  }
});

test("memroot: search sends task as context.task, and no context.task without it, inside a git repository on a branch", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const repo = join(ctx.root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "feature/task-context");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  const task = "Fix the flaky login retry in the session module";
  const withTask = await ctx.call("memroot.search", { query: "login retry reuses expired session", task, paths: ["src/session.ts"], project: PROJECT }, repo);
  assert.equal(withTask.ok, true, withTask.message);
  assert.deepEqual(ctx.fake.state.calls.at(-1).arguments.retrieval_request.context, { task, paths: ["src/session.ts"] });
  const withoutTask = await ctx.call("memroot.search", { query: "login retry reuses expired session", project: PROJECT }, repo);
  assert.equal(withoutTask.ok, true, withoutTask.message);
  const request = ctx.fake.state.calls.at(-1).arguments.retrieval_request;
  assert.equal(request.context?.task, undefined);
  assert.ok(!JSON.stringify(request.context ?? {}).includes("feature/task-context"));
  assert.ok(request.git_state, "the git state is still sent");
});

test("memroot: the usage line of a save records the chosen values, and memroot.stats counts them in save_values", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const secrets = { title: "SECRET-TITLE-41aa", lesson: "SECRET-LESSON-52bb", why: "SECRET-WHY-63cc", paths: ["secret/PATH-74dd.ts"] };
  const target = "SECRET-TARGET-85ee";
  const saves = [
    { kind: "fix", importance: 2, confidence: 0.5 },
    { kind: "decision", importance: 4, confidence: 0.75 },
    { kind: "root_cause", importance: 5, confidence: 1.0, user_asked: true },
    { kind: "fix", importance: 3, confidence: 0.7, supersedes: target },
    { kind: "convention", importance: 2, confidence: 0.65, user_asked: false },
  ];
  // An older save line without the fields, as earlier versions wrote it, is not counted.
  mkdirSync(ctx.data, { recursive: true });
  writeFileSync(join(ctx.data, "usage.jsonl"), JSON.stringify({ time: "2026-12-01T00:00:00.000Z", command: "memroot.save", ok: true }) + "\n", { mode: 0o600 });
  const ids = [];
  for (const values of saves) {
    const result = await ctx.call("memroot.save", { ...secrets, ...values, project: PROJECT });
    assert.equal(result.ok, true, result.message);
    ids.push(result.output.memory_id);
  }
  assert.equal((await ctx.call("memroot.save", { ...secrets, kind: "bug", importance: 5, confidence: 0.5, project: PROJECT })).ok, false);

  const lines = usageLines(ctx);
  const strip = ({ time, ...rest }) => rest;
  assert.deepEqual(lines.slice(1).map(strip), [
    { command: "memroot.save", ok: true, kind: "fix", importance: 2, confidence: 0.5 },
    { command: "memroot.save", ok: true, kind: "architecture_decision", importance: 4, confidence: 0.75 },
    { command: "memroot.save", ok: true, kind: "root_cause", importance: 5, confidence: 1, user_asked: true },
    { command: "memroot.save", ok: true, kind: "fix", importance: 3, confidence: 0.7, supersedes: true },
    { command: "memroot.save", ok: true, kind: "convention", importance: 2, confidence: 0.65 },
    { command: "memroot.save", ok: false, error: "invalid_input" },
  ]);
  const text = readFileSync(join(ctx.data, "usage.jsonl"), "utf8");
  for (const secret of [secrets.title, secrets.lesson, secrets.why, secrets.paths[0], "PATH-74dd", target, ...ids]) assert.ok(!text.includes(secret), secret);

  const stats = await ctx.call("memroot.stats");
  assert.equal(stats.ok, true, stats.message);
  assert.deepEqual(stats.output.save_values, {
    by_kind: { fix: 2, architecture_decision: 1, root_cause: 1, convention: 1 },
    by_importance: { 2: 2, 3: 1, 4: 1, 5: 1 },
    by_confidence: { "0.5": 1, "0.8": 1, "1.0": 1, "0.7": 2 },
    user_asked: 1,
    supersedes: 1,
  });
  // The existing fields keep their meaning: five saves of this test and the older line succeeded, one failed.
  assert.equal(stats.output.saves, 6);
  assert.equal(stats.output.saves_failed, 1);
  assert.equal(stats.output.by_command["memroot.save"], 7);
});

// Search again, report what was read, reload hint, per-thread stats (spec "agents reload skills after compaction", v1).

const INSTRUCTION = "Search memroot again, not only at the start of a conversation: when a new request concerns something your earlier searches did not cover; after a command or test fails, before your first fix; before an action that cannot be undone. In your Memory line, name each memory you relied on and where it came from.";
const RELOAD_SENTENCE = "If the memroot skill's text is not in front of you (for example after the conversation was compacted), load the memroot skill again before the next memroot command.";

test("memroot: the manifest declares the standing instruction and version 0.4.0", async t => {
  const manifest = JSON.parse(readFileSync(join(plugin, "plugin.json"), "utf8"));
  assert.equal(manifest.version, "0.4.0");
  assert.equal(manifest.instruction, INSTRUCTION);
  const ctx = setup(t);
  const checked = ctx.run(["plugin", "check", plugin]);
  assert.equal(checked.status, 0, checked.stderr);
});

test("memroot: validation errors of search and save end with the sentence that tells the agent to load the skill again", async t => {
  const ctx = setup(t);
  const cases = [
    ["unknown key of save", "memroot.save", { content: "x" }],
    ["bad importance", "memroot.save", { title: "t", lesson: "l", kind: "fix", importance: "high", confidence: 0.5 }],
    ["bad confidence", "memroot.save", { title: "t", lesson: "l", kind: "fix", importance: 2, confidence: "high" }],
    ["unknown kind", "memroot.save", { title: "t", lesson: "l", kind: "gotcha", importance: 2, confidence: 0.5 }],
    ["missing kind", "memroot.save", { title: "t", lesson: "l", importance: 2, confidence: 0.5 }],
    ["unknown key of search", "memroot.search", { query: "q", bogus: 1 }],
    ["missing query", "memroot.search", {}],
    ["save input that is not an object", "memroot.save", [1]],
    ["search input that is not an object", "memroot.search", [1]],
  ];
  for (const [label, name, input] of cases) {
    const result = await ctx.call(name, input);
    assert.equal(result.ok, false, label);
    assert.ok(result.message.trimEnd().endsWith(RELOAD_SENTENCE), label + ": " + result.message);
    assert.equal(usageLines(ctx).at(-1).error, "invalid_input", label);
  }
  // The scale and the list of kinds still come before the sentence.
  const scale = await ctx.call("memroot.save", cases[1][2]);
  for (const line of IMPORTANCE_SCALE) assert.ok(scale.message.includes(line), line);
  // An error that is not about the input keeps its message without the sentence.
  const notLoggedIn = await ctx.call("memroot.search", { query: "q" });
  assert.equal(notLoggedIn.ok, false);
  assert.match(notLoggedIn.message, /memroot\.login/);
  assert.ok(!notLoggedIn.message.includes(RELOAD_SENTENCE), notLoggedIn.message);
});

test("memroot: memroot.stats counts the threads that searched and those that searched again", async t => {
  const ctx = setup(t);
  mkdirSync(ctx.data, { recursive: true });
  const fixture = [
    { time: "2026-12-10T08:00:00.000Z", command: "memroot.search", ok: true, hits: 1, thread: "a" },
    { time: "2026-12-10T08:05:00.000Z", command: "memroot.search", ok: true, hits: 0, thread: "a" },
    { time: "2026-12-10T09:00:00.000Z", command: "memroot.search", ok: true, hits: 2, thread: "b" },
    { time: "2026-12-10T10:00:00.000Z", command: "memroot.search", ok: false, error: "network", thread: "c" },
    { time: "2026-12-10T10:05:00.000Z", command: "memroot.search", ok: true, hits: 0, thread: "c" },
    { time: "2026-12-10T11:00:00.000Z", command: "memroot.save", ok: true, kind: "fix", importance: 2, confidence: 0.5, thread: "d" },
    { time: "2026-12-11T08:00:00.000Z", command: "memroot.search", ok: true, hits: 0 },
  ];
  writeFileSync(join(ctx.data, "usage.jsonl"), fixture.map(line => JSON.stringify(line)).join("\n") + "\n", { mode: 0o600 });
  const result = await ctx.call("memroot.stats");
  assert.equal(result.ok, true, result.message);
  assert.equal(result.output.searches.threads, 3);
  assert.equal(result.output.searches.repeat_threads, 1);
  assert.equal(result.output.threads, 4);
});

// --- The checks before a save: length limits (decision 5) and the secret check (decision 4) ----

const LENGTH_LIMITS = { title: 120, lesson: 500, why: 300 };
const codePoints = text => [...text].length;

/** Asserts the refusal of decision 4 for `field` and the sample's `value`. */
function assertSecretRefusal(message, field, value, label) {
  assert.ok(message.includes('"' + field + '"'), label + ": names the field " + field + ": " + message);
  assert.match(message, /looks like a secret \([a-z0-9-]+: /, label + ": names the kind of secret");
  assert.ok(!message.includes(value), label + ": the message does not hold the secret");
  assert.match(message, /Nothing was sent to memroot/, label);
  assert.match(message, /describe it in words/, label);
  assert.ok(message.trimEnd().endsWith(RELOAD_SENTENCE), label + ": ends with the reload hint");
}

test("memroot: a save with a sample secret in title, lesson, why or paths is refused before any call", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const samples = secretSamples();
  assert.ok(new Set(samples.map(sample => sample.kind)).size >= 12);
  const callsAfterLogin = ctx.fake.state.calls.length;
  const fields = ["title", "lesson", "why", "paths"];
  // Each sample goes into the next field in turn that its length allows.
  const fieldFor = (text, index) => fields.map((_, offset) => fields[(index + offset) % fields.length])
    .find(field => field === "paths" || codePoints(text) <= LENGTH_LIMITS[field]);
  const used = new Set();
  for (const [index, { kind, value, text }] of samples.entries()) {
    const field = fieldFor(text, index);
    used.add(field);
    const input = { ...VALID_SAVE, [field]: field === "paths" ? ["src/app.ts", text] : text };
    const message = await refusedSave(ctx, input);
    assertSecretRefusal(message, field === "paths" ? "paths[1]" : field, value, kind);
    // The start it shows is at most 4 characters of the value.
    const shown = /starting with "([^"]*)"/.exec(message)?.[1];
    assert.ok(shown !== undefined && codePoints(shown) <= 4 && value.startsWith(shown), kind + ": " + shown);
  }
  assert.deepEqual([...used].sort(), [...fields].sort(), "every field is checked");
  assert.equal(ctx.fake.state.calls.length, callsAfterLogin, "the fake server received no call");
  assert.equal(memoryCreates(ctx).length, 0);
});

test("memroot: a password in a URL with an empty user name is refused in lesson and in query before any call", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const { value, text } = secretSamples().find(({ kind }) => kind === "credentials in a URL with an empty user name");
  const calls = ctx.fake.state.calls.length;
  const saved = await refusedSave(ctx, { ...VALID_SAVE, lesson: "The worker connects to " + text + " after the fix." });
  assertSecretRefusal(saved, "lesson", value, "save");
  assert.match(saved, /url-credentials/);
  const search = await ctx.call("memroot.search", { query: "worker connects to " + text, project: PROJECT });
  assert.equal(search.ok, false, search.message);
  assertSecretRefusal(search.message, "query", value, "search");
  assert.match(search.message, /url-credentials/);
  assert.equal(ctx.fake.state.calls.length, calls, "the fake server received no call");
  assert.equal(memoryCreates(ctx).length, 0);
});

test("memroot: ordinary texts with hashes, ids, paths, test names, error codes, URLs and secret words are saved", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const texts = ordinaryTexts();
  assert.ok(texts.length >= 20);
  for (const [index, text] of texts.entries()) {
    const input = { ...VALID_SAVE, title: "Ordinary text " + index, lesson: text, why: text.slice(0, 300) };
    if (!/\s/.test(text)) input.paths = [text];
    if (codePoints(text) <= LENGTH_LIMITS.title) input.title = text;
    const result = await ctx.call("memroot.save", input);
    assert.equal(result.ok, true, text + ": " + result.message);
  }
  assert.equal(memoryCreates(ctx).length, texts.length);
});

test("memroot: title, lesson and why over their limits are refused with the field, its length and the limit; at the limit they are saved", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  for (const [field, limit] of Object.entries(LENGTH_LIMITS)) {
    // Counted in code points: an emoji is one character, two UTF-16 units.
    const at = "\u{1F600}".repeat(10) + "x".repeat(limit - 10);
    const saved = await ctx.call("memroot.save", { ...VALID_SAVE, [field]: at });
    assert.equal(saved.ok, true, field + " at the limit: " + saved.message);
    const message = await refusedSave(ctx, { ...VALID_SAVE, [field]: at + "y" });
    assert.ok(message.includes('"' + field + '"'), message);
    assert.ok(message.includes("" + (limit + 1)), field + ": the actual length: " + message);
    assert.ok(message.includes("" + limit), field + ": the limit: " + message);
    assert.ok(message.trimEnd().endsWith(RELOAD_SENTENCE), field);
  }
});

test("memroot: the save checks run in order: shape, then length, then secrets", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const [sample] = secretSamples();
  const shape = await refusedSave(ctx, { ...VALID_SAVE, kind: "gotcha", title: "x".repeat(200) + sample.value });
  assert.match(shape, /"kind"/);
  const length = await refusedSave(ctx, { ...VALID_SAVE, title: "x".repeat(200) + sample.value });
  assert.match(length, /"title" is 2\d\d characters long/);
  assert.ok(!length.includes(sample.value));
  const secret = await refusedSave(ctx, { ...VALID_SAVE, title: sample.value });
  assertSecretRefusal(secret, "title", sample.value, "secret");
});

test("memroot: a save refused for a secret leaves no part of it in the usage log", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  for (const { value, text } of secretSamples()) {
    await refusedSave(ctx, { ...VALID_SAVE, lesson: "Seen in the log: " + text });
    assert.deepEqual((({ time, ...rest }) => rest)(usageLines(ctx).at(-1)), { command: "memroot.save", ok: false, error: "invalid_input" });
    // The line holds only these four fields, so no part of the sample; and the file holds none of it.
    const log = readFileSync(join(ctx.data, "usage.jsonl"), "utf8");
    assert.ok(!log.includes(value), "the log holds the sample");
  }
});

// --- memroot.search: limit, secret check, compact output and reminder (decisions 1 to 4) ------

const REMINDER = "Search again after a command or test fails, when the work moves to another part of the code, and before an action that cannot be undone. Rate the memories you used with memroot.feedback.";

/** A search result in the shape memroot returns. */
function result(id, { summary, statements = [summary], evidence = [] }) {
  return {
    memory_id: id,
    kind: "fix",
    title: "Title of " + id,
    summary,
    assertions: statements.map((statement, index) => ({
      statement,
      predicate: "has_property",
      confidence: 0.7,
      evidence: (evidence[index] ?? []).map(text => ({ kind: "agent_initiated", summary: text })),
    })),
  };
}

test("memroot: a search asks for 5 results by default and for the given limit from 1 to 20", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const budget = () => ctx.fake.state.calls.at(-1).arguments.retrieval_request.budget;
  assert.equal((await ctx.call("memroot.search", { query: "q", project: PROJECT })).ok, true);
  assert.deepEqual(budget(), { max_items: 5 });
  for (const limit of [1, 12, 20]) {
    const search = await ctx.call("memroot.search", { query: "q", project: PROJECT, limit });
    assert.equal(search.ok, true, limit + ": " + search.message);
    assert.deepEqual(budget(), { max_items: limit });
  }
});

test("memroot: a search with a limit that is not an integer from 1 to 20 is refused before any call", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  for (const limit of [0, 21, 2.5, "5", -1, null, true]) {
    const calls = ctx.fake.state.calls.length;
    const search = await ctx.call("memroot.search", { query: "q", project: PROJECT, limit });
    assert.equal(search.ok, false, JSON.stringify(limit));
    assert.match(search.message, /"limit" must be an integer from 1 to 20/, JSON.stringify(limit));
    assert.ok(search.message.trimEnd().endsWith(RELOAD_SENTENCE));
    assert.equal(ctx.fake.state.calls.length, calls, "nothing is sent for limit " + JSON.stringify(limit));
  }
});

test("memroot: a search with a sample secret in query, task or paths is refused before any call", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  const samples = secretSamples();
  for (const { kind, value, text } of samples) {
    for (const field of ["query", "task", "paths"]) {
      const input = { query: "deploy order", project: PROJECT, [field]: field === "paths" ? ["src/app.ts", text] : "Seen: " + text };
      const calls = ctx.fake.state.calls.length;
      const search = await ctx.call("memroot.search", input);
      assert.equal(search.ok, false, kind + " in " + field);
      assert.equal(ctx.fake.state.calls.length, calls, "nothing is sent for " + kind + " in " + field);
      assertSecretRefusal(search.message, field === "paths" ? "paths[1]" : field, value, kind + " in " + field);
      assert.match(search.message, /memroot\.search takes only this form/);
    }
  }
});

test("memroot: a search prints each memory once with memory_id, kind, title, lesson and why", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  ctx.fake.state.pack = [
    // A memory saved by this plugin: the summary and the one statement are the same text.
    result("m-same", { summary: "Run the migration before the deploy.", evidence: [["The deploy failed on a missing column. Files: scripts/deploy.sh."]] }),
    // Statements that differ from the summary, one repeating it, and evidence repeated across them.
    result("m-differ", {
      summary: "Refresh the session before a retry.",
      statements: ["Refresh the session before a retry.", "refreshSession must run before the login retry.", "The retry reused the expired token."],
      evidence: [["Traced in auth/session.ts."], ["Traced in auth/session.ts.", "Reproduced with the expired-token fixture."], []],
    }),
    result("m-none", { summary: "A memory without evidence.", statements: [] }),
  ];
  const search = await ctx.call("memroot.search", { query: "deploy and retry", project: PROJECT });
  assert.equal(search.ok, true, search.message);
  assert.deepEqual(search.output.pack, [
    { memory_id: "m-same", kind: "fix", title: "Title of m-same", lesson: "Run the migration before the deploy.", why: "The deploy failed on a missing column. Files: scripts/deploy.sh." },
    {
      memory_id: "m-differ", kind: "fix", title: "Title of m-differ",
      lesson: "Refresh the session before a retry.\nrefreshSession must run before the login retry.\nThe retry reused the expired token.",
      why: "Traced in auth/session.ts.\nReproduced with the expired-token fixture.",
    },
    { memory_id: "m-none", kind: "fix", title: "Title of m-none", lesson: "A memory without evidence.", why: "" },
  ]);
  for (const entry of search.output.pack) assert.deepEqual(Object.keys(entry), ["memory_id", "kind", "title", "lesson", "why"]);
  // No text is printed twice.
  const printed = JSON.stringify(search.output);
  for (const text of ["Run the migration before the deploy.", "Refresh the session before a retry.", "Traced in auth/session.ts.", "The deploy failed on a missing column."]) {
    assert.equal(printed.split(text).length - 1, 1, text);
  }
  assert.equal(search.output.reminder, REMINDER);
  assert.deepEqual(usageLines(ctx).at(-1).hits, 3);
});

test("memroot: every search output carries the reminder, with results and without", { skip: !hasScript }, async t => {
  const ctx = await loggedIn(t);
  ctx.fake.state.pack = [result("m1", { summary: "A lesson." })];
  const found = await ctx.call("memroot.search", { query: "q", project: PROJECT });
  assert.equal(found.ok, true, found.message);
  assert.equal(found.output.reminder, REMINDER);
  ctx.fake.state.pack = [];
  const empty = await ctx.call("memroot.search", { query: "q", project: PROJECT });
  assert.equal(empty.ok, true, empty.message);
  assert.equal(empty.output.status, "no_relevant_memories", "the service's own fields stay");
  assert.equal(empty.output.reminder, REMINDER);
});

test("memroot: the skill and the README describe the search fields, limit, secret check and length limits", () => {
  const skill = readFileSync(join(plugin, "skills", "memroot", "SKILL.md"), "utf8");
  const readme = readFileSync(join(plugin, "README.md"), "utf8");
  for (const [name, text] of [["skill", skill], ["README", readme]]) {
    assert.match(text, /`memory_id`, `kind`, `title`, `lesson` and `why`/, name + ": the five fields");
    assert.match(text, /`limit`[^\n]*1 to 20[^\n]*5/, name + ": limit and its default");
    assert.match(text, /`reminder`/, name + ": the reminder");
    assert.match(text, /secret/i, name);
    assert.match(text, /nothing was sent/i, name + ": what a refusal means");
    assert.match(text, /describe it in words/, name + ": what to do after a refusal");
    for (const limit of ["120", "500", "300"]) assert.ok(text.includes(limit), name + ": the limit " + limit);
  }
  assert.match(skill, /one lesson or one decision per memory/i);
  assert.match(skill, /addresses, host names, ports/);
  assert.match(skill, /outdated or wrong[^\n]*`supersedes`[^\n]*archive[^\n]*`less_important`/);
  assert.ok(readme.includes("vendor/gitleaks"), "README names the embedded rules");
});
