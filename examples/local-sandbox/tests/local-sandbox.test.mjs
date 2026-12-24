import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { dockerCalls, hostCalls } from "./fakes.mjs";
import { collect, harness, MEMINFO, plugin, SOURCE, writeJson } from "./harness.mjs";

// Prerequisites, engine and status --------------------------------------------------------------------------------

/** The four lines `host-setup.mjs check` prints on this fake machine. */
async function check(h) {
  const result = await collect(process.execPath, [join(plugin, "bin", "host-setup.mjs"), "check"], { env: h.env });
  return { code: result.code, lines: result.stdout.toString("utf8").trimEnd().split("\n"), stderr: result.stderr };
}

test("each missing prerequisite gives a line with the command that fixes it, and start fails with that same line", async t => {
  const h = await harness(t);
  const ok = await check(h);
  assert.deepEqual(ok.lines, ["Docker: ok", "Host setup: ok", "Image: ok", "Template: ok"], ok.stderr);
  assert.equal(ok.code, 0);
  const install = join(plugin, "bin", "host-setup.mjs") + " install";
  const group = readFileSync(join(h.hostRoot, "etc", "group"), "utf8");
  const move = path => { renameSync(path, path + ".away"); return () => renameSync(path + ".away", path); };
  const file = (path, text) => { writeFileSync(path, text); return () => rmSync(path); };
  const cases = {
    "Docker is not installed": [0, () => move(join(h.tools, "docker")), /^Docker: .*not installed.* Run: .*get\.docker\.com.*usermod -aG docker/],
    "the user may not use Docker": [0, () => { const undo = file(join(h.dockerRoot, "denied"), ""); writeFileSync(join(h.hostRoot, "etc", "group"), "docker:x:999:someone\n"); return () => { undo(); writeFileSync(join(h.hostRoot, "etc", "group"), group); }; }, /^Docker: .* Run: sudo usermod -aG docker /],
    "the daemon is down": [0, () => file(join(h.dockerRoot, "down"), ""), /^Docker: .* Run: sudo systemctl enable --now docker$/],
    "a unit is missing": [1, () => move(join(h.hostRoot, "etc", "systemd", "system", "t3-sandbox-reaper.timer")), new RegExp("^Host setup: .*t3-sandbox-reaper\\.timer.* Run: " + install + "$")],
    "the firewall is not active": [1, () => move(join(h.hostRoot, "units.json")), new RegExp("^Host setup: .* Run: " + install + "$")],
    "the network is missing": [1, () => move(join(h.dockerRoot, "networks.json")), new RegExp("^Host setup: .*network.* Run: " + install + "$")],
    "the image is missing": [2, () => move(join(h.dockerRoot, "images.json")), new RegExp("^Image: .*t3-sandbox:latest.* Run: " + install + "$")],
    "the template is missing": [3, () => { rmSync(join(h.data, "template"), { recursive: true }); return () => { mkdirSync(join(h.data, "template")); writeFileSync(join(h.data, "template", "x"), ""); }; }, new RegExp("^Template: .* Run: " + join(plugin, "bin", "template.mjs") + "$")],
  };
  for (const [name, [index, prepare, pattern]] of Object.entries(cases)) {
    const undo = prepare();
    const path = h.env.PATH;
    // Without a docker anywhere: only the fake tools, which include Node, are on PATH.
    if (name === "Docker is not installed") h.env.PATH = h.tools;
    const { code, lines } = await check(h);
    const response = await h.command("local-sandbox.start", { target: SOURCE });
    h.env.PATH = path;
    undo();
    assert.equal(code, 1, name);
    assert.equal(lines.length, 4, name + ": " + lines.join("\n"));
    assert.match(lines[index], pattern, name);
    for (const line of lines) assert.ok(/: ok$/.test(line) || / Run: \S/.test(line), name + ": " + line);
    assert.equal(response.ok, false, name);
    assert.equal(response.error.message, lines.find(line => !line.endsWith(": ok")), name);
  }
  assert.equal(dockerCalls(h.dockerRoot).some(call => call.args[0] === "create"), false);
  assert.equal(existsSync(join(h.data, "runs")), false, "nothing was recorded");
});

test("a configured image that is missing is named with the command that gets it", async t => {
  const h = await harness(t);
  writeJson(join(h.bridge, "config.json"), { plugins: { "local-sandbox": { image: "registry.example/custom:1" } } });
  const { lines } = await check(h);
  assert.match(lines[2], /^Image: .*registry\.example\/custom:1.* Run: docker pull registry\.example\/custom:1$/);
  const response = await h.command("local-sandbox.start", { target: SOURCE }, { image: "registry.example/custom:1" });
  assert.equal(response.error.message, lines[2]);
});

test("local-sandbox.status prints the host's memory, swap, load, CPUs, Docker's disk and the active sandboxes", async t => {
  const h = await harness(t);
  writeFileSync(join(h.dockerRoot, "root-dir"), h.root);
  const response = await h.command("local-sandbox.status");
  assert.equal(response.ok, true, JSON.stringify(response));
  const disk = statfsSync(h.root);
  const { memory, swap, load1, cpus: count, disk: found, activeSandboxes } = response.output;
  assert.deepEqual(memory, { totalMiB: Math.round(MEMINFO.MemTotal / 1024), availableMiB: Math.round(MEMINFO.MemAvailable / 1024) });
  assert.deepEqual(swap, { freeMiB: Math.round(MEMINFO.SwapFree / 1024) });
  assert.equal(load1, 1.25);
  assert.equal(count, cpus().length);
  assert.equal(found.path, h.root);
  assert.equal(found.totalMiB, Math.round(disk.blocks * disk.bsize / 2 ** 20));
  assert.ok(Math.abs(found.freeMiB - disk.bavail * disk.bsize / 2 ** 20) < 200);
  assert.equal(activeSandboxes, 0);
});

test("a Docker call denied by the socket is repeated through sg docker only when the group file lists the user", async t => {
  const h = await harness(t);
  writeFileSync(join(h.dockerRoot, "denied"), "");
  const response = await h.command("local-sandbox.status");
  assert.equal(response.ok, true, JSON.stringify(response));
  const calls = dockerCalls(h.dockerRoot);
  assert.equal(calls[0].sg, false);
  assert.ok(calls.length > 1 && calls.slice(1).every(call => call.sg), "after the first denial every call goes through sg");
  assert.deepEqual(calls[1].args, calls[0].args, "the denied call was repeated with the same arguments");
  assert.ok(hostCalls(h.hostRoot).every(call => call.startsWith("sg docker -c ")));
  writeFileSync(join(h.hostRoot, "etc", "group"), "docker:x:999:someone\n");
  const before = hostCalls(h.hostRoot).length;
  const refused = await h.command("local-sandbox.status");
  assert.equal(refused.ok, false);
  assert.match(refused.error.message, /^Docker: .*usermod/);
  assert.equal(hostCalls(h.hostRoot).length, before);
});
