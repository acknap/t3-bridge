import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli, snapshotObject, tempDir } from "./helpers/cli.ts";
import { fakeHome, installedEnv } from "./helpers/plugins.ts";

// Finding 2 of repair round 7 (decision 6; plan step 1.7: only enabled plugins supply commands). Wherever
// t3-bridge reloads a manifest from the folder it recorded for a plugin id, the manifest there must have that
// id; otherwise nothing from that folder is used and the message names the recorded folder and both ids.

function ok(result: { status: number | null; stdout: string; stderr: string }) {
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

/** A scaffolded plugin whose `<id>.hello` command appends a line to `marker` each time it runs. */
function markedPlugin(parent: string, id: string, marker: string): string {
  ok(runCli(["plugin", "new", id, "--dir", parent]));
  const dir = join(parent, id);
  writeFileSync(
    join(dir, "bin", "hello.mjs"),
    [
      "#!/usr/bin/env node",
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(`${id}.hello ran\n`)});`,
      `process.stdout.write(JSON.stringify({ ok: true, output: ${JSON.stringify(`hello from ${id}`)} }) + "\\n");`,
      "",
    ].join("\n"),
  );
  return dir;
}

/**
 * The reported state: `second` enabled and disabled, `first` enabled; then `first`'s folder moved aside and
 * `second`'s folder moved into its place. Returns the paths involved.
 */
function swapped() {
  const parent = tempDir("t3b-plugins-");
  const marker = join(tempDir("t3b-marker-"), "ran");
  const first = markedPlugin(parent, "first", marker);
  const second = markedPlugin(parent, "second", marker);
  const home = fakeHome();
  const env = installedEnv(home);
  ok(runCli(["enable", second], { env }));
  ok(runCli(["disable", "second"], { env }));
  ok(runCli(["enable", first], { env }));
  const firstAside = join(tempDir("t3b-aside-"), "first");
  renameSync(first, firstAside);
  renameSync(second, first); // `first`'s recorded folder now holds `second`
  return { home, env, marker, stored: first, firstAside };
}

const mismatch = (stored: string, id: string, found: string) => `t3-bridge recorded ${stored} for plugin "${id}", but it now holds plugin "${found}"`;

test("the reported case: a disabled plugin moved into an enabled plugin's folder supplies no command, and its executable never runs", () => {
  const { env, marker, stored } = swapped();
  const list = ok(runCli(["list"], { env }));
  assert.match(list.stdout, /^first\t/m);
  assert.match(list.stdout, /^Disabled: second$/m);

  const result = runCli(["call", "second.hello"], { env });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /command "second\.hello" not found in any enabled plugin/);
  assert.ok(result.stderr.includes(mismatch(stored, "first", "second")), result.stderr);
  assert.equal(existsSync(marker), false, "the replacement's executable was never invoked");
});

test("the enabled plugin's own command is unavailable too while its folder holds another plugin, and works again once it is back", () => {
  const { env, marker, stored, firstAside } = swapped();
  const missing = runCli(["call", "first.hello"], { env });
  assert.equal(missing.status, 1);
  assert.ok(missing.stderr.includes(mismatch(stored, "first", "second")), missing.stderr);
  assert.equal(existsSync(marker), false);

  renameSync(stored, join(tempDir("t3b-aside-"), "second"));
  renameSync(firstAside, stored);
  assert.equal(ok(runCli(["call", "first.hello"], { env })).stdout, "hello from first\n");
  assert.equal(readFileSync(marker, "utf8"), "first.hello ran\n");
});

test("a correctly matched enabled plugin still works beside a mismatched one", () => {
  const { env, marker } = swapped();
  const parent = tempDir("t3b-plugins-");
  ok(runCli(["enable", markedPlugin(parent, "third", marker)], { env }));
  assert.equal(ok(runCli(["call", "third.hello"], { env })).stdout, "hello from third\n");
  assert.equal(readFileSync(marker, "utf8"), "third.hello ran\n", "only the matched plugin's executable ran");
});

test("two enabled plugins whose folders were swapped: neither supplies a command", () => {
  const parent = tempDir("t3b-plugins-");
  const marker = join(tempDir("t3b-marker-"), "ran");
  const first = markedPlugin(parent, "first", marker);
  const second = markedPlugin(parent, "second", marker);
  const env = installedEnv(fakeHome());
  ok(runCli(["enable", first], { env }));
  ok(runCli(["enable", second], { env }));
  const temp = join(parent, "temp");
  renameSync(first, temp);
  renameSync(second, first);
  renameSync(temp, second);
  for (const [name, stored, id, found] of [
    ["first.hello", second, "second", "first"],
    ["second.hello", first, "first", "second"],
  ] as const) {
    const result = runCli(["call", name], { env });
    assert.equal(result.status, 1, `${name}: ${result.stdout}`);
    assert.ok(result.stderr.includes(mismatch(stored, id, found)), `${name}: ${result.stderr}`);
  }
  assert.equal(existsSync(marker), false);
});

test("enable <id> refuses a recorded folder that now holds another plugin and changes nothing, whether the id is enabled or not", () => {
  for (const state of ["enabled", "disabled"] as const) {
    const { home, env, marker, stored } = swapped();
    if (state === "disabled") ok(runCli(["disable", "first"], { env }));
    const bridge = env.T3_BRIDGE_HOME!;
    const before = { home: snapshotObject(home), bridge: snapshotObject(bridge), plugin: snapshotObject(stored) };

    const result = runCli(["enable", "first"], { env });
    assert.equal(result.status, 1, `${state}: ${result.stdout}`);
    assert.ok(result.stderr.includes(mismatch(stored, "first", "second")), `${state}: ${result.stderr}`);
    assert.deepEqual(
      { home: snapshotObject(home), bridge: snapshotObject(bridge), plugin: snapshotObject(stored) },
      before,
      `${state}: nothing changed`,
    );
    assert.equal(existsSync(marker), false);
    const list = ok(runCli(["list"], { env }));
    assert.doesNotMatch(list.stdout, /^second\t/m, `${state}: second is not enabled`);
  }
});

test("enable <path> of the folder now holding the other plugin enables that plugin by its own id", () => {
  const { env, stored } = swapped();
  ok(runCli(["enable", stored], { env }));
  const list = ok(runCli(["list"], { env }));
  assert.match(list.stdout, /^second\t/m);
  assert.equal(ok(runCli(["call", "second.hello"], { env })).stdout, "hello from second\n");
});

test("list, disable and uninstall work from the records alone: they never load or run the plugin now in the folder", () => {
  for (const command of ["disable", "uninstall"] as const) {
    const parent = tempDir("t3b-plugins-");
    const marker = join(tempDir("t3b-marker-"), "ran");
    const first = markedPlugin(parent, "first", marker);
    const second = markedPlugin(parent, "second", marker);
    const home = fakeHome();
    const before = snapshotObject(home);
    const env = installedEnv(home);
    ok(runCli(["enable", second], { env }));
    ok(runCli(["disable", "second"], { env }));
    ok(runCli(["enable", first], { env }));
    renameSync(first, join(tempDir("t3b-aside-"), "first"));
    renameSync(second, first);
    const plugin = snapshotObject(first);

    assert.match(ok(runCli(["list"], { env })).stdout, new RegExp(`^first\\t.*\\t${first.replace(/[.]/g, "\\.")}$`, "m"));
    ok(runCli(command === "disable" ? ["disable", "first"] : ["uninstall"], { env }));
    assert.deepEqual(snapshotObject(home), before, `${command}: exactly what enabling first added is removed`);
    assert.deepEqual(snapshotObject(first), plugin, `${command}: the folder now holding second is unchanged`);
    assert.equal(existsSync(marker), false, `${command}: no executable ran`);
  }
});
