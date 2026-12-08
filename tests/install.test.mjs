import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const script = resolve("install.sh");

test("install.sh is valid POSIX sh", () => {
  const result = spawnSync("/bin/sh", ["-n", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("install.sh names what to install when a requirement is missing, before it downloads anything", t => {
  const root = mkdtempSync(join(tmpdir(), "bridge-install-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const bin = join(root, "bin");
  const home = join(root, "home");
  mkdirSync(bin);
  mkdirSync(home);
  const tool = (name, body) => writeFileSync(join(bin, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
  // Only these stand-ins are on PATH: a missing one is a missing requirement. git records that it was called.
  const machine = ({ system = "Linux", node = "24.1.0", without = [], env = {} } = {}) => {
    rmSync(bin, { recursive: true });
    mkdirSync(bin);
    const tools = {
      uname: "echo " + system,
      node: '[ "$1" = -p ] && echo ' + node.split(".")[0] + ' || echo v' + node,
      npm: "exit 0",
      git: 'echo "$*" >> "' + join(root, "git-calls") + '"',
      flock: "exit 0",
    };
    for (const [name, body] of Object.entries(tools)) if (!without.includes(name)) tool(name, body);
    rmSync(join(root, "git-calls"), { force: true });
    const result = spawnSync("/bin/sh", [script], { encoding: "utf8", env: { PATH: bin, HOME: home, ...env }, timeout: 15_000 });
    return { status: result.status, stderr: result.stderr, downloaded: spawnSync("/bin/test", ["-e", join(root, "git-calls")]).status === 0 };
  };
  const fails = (options, message) => {
    const result = machine(options);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.equal(result.downloaded, false);
  };
  fails({ system: "FreeBSD" }, /Linux and macOS only/);
  fails({ without: ["node"] }, /Node\.js 24 or later is required: install it from https:\/\/nodejs\.org/);
  fails({ node: "20.19.0" }, /Node\.js 24 or later is required, but node is v20\.19\.0/);
  fails({ without: ["npm"] }, /npm is required/);
  fails({ without: ["git"] }, /git is required/);
  fails({ without: ["flock"] }, /flock command is required: install util-linux/);
  fails({ system: "Darwin", without: ["flock"] }, /flock command is required: brew install flock/);
  fails({ env: { SUDO_USER: "someone" } }, /without sudo/);
});
