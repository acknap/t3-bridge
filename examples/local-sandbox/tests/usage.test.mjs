// The usage source: the config key, the response T3 reads, the service that serves it and its entry in T3's settings.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseConfig } from "../lib/config.mjs";
import { usageResponse } from "../lib/usage.mjs";
import { writeJson } from "./harness.mjs";

const NOW = Date.UTC(2030, 0, 2, 3, 4, 5) / 1000;

/** A temporary folder that goes with the test. */
function folder(t) {
  const root = mkdtempSync(join(tmpdir(), "lsb-usage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** Plants the run record of `sb_<name>` and, unless `deadline` is null, its lease. */
function plant(home, name, deadline, { state = "active", leaseSeconds = 3600 } = {}) {
  const id = "sb_" + name.padEnd(10, "0"), data = join(home, "data", "local-sandbox");
  writeJson(join(data, "runs", id + ".json"), { version: 1, sandbox: id, instance: "sandbox-" + id, model: "model-a", state, lease: { leaseSeconds, renewBelowSeconds: 900, maxLifetimeSeconds: 43200 } });
  if (deadline !== null) writeJson(join(data, "leases", id + ".json"), { createdAt: NOW - 600, deadline });
  return id;
}

test("usagePort is a TCP port, 37731 by default", () => {
  assert.equal(parseConfig({}).usagePort, 37731);
  assert.equal(parseConfig({ usagePort: 65535 }).usagePort, 65535);
  for (const usagePort of [0, 65536, 1.5]) assert.throws(() => parseConfig({ usagePort }), /usagePort must be a TCP port number/, String(usagePort));
});

test("one account describes one sandbox: its id, model, provider instance and lease", t => {
  const home = folder(t);
  const id = plant(home, "a", NOW + 1800);
  assert.deepEqual(usageResponse(home, NOW), {
    version: 1,
    accounts: [{
      id, label: id + " · model-a", providerInstanceId: "sandbox-" + id,
      windows: [{ id: "lease", kind: "other", label: "Lease", usedPercent: 50, resetsAt: "2030-01-02T03:34:05Z" }],
    }],
  });
});

test("usedPercent is 0 for a fresh or renewed lease, 50 for a half-used one and 100 after the deadline, by the lease length of that run", t => {
  for (const [name, left, leaseSeconds, expected] of [
    ["fresh", 3600, 3600, 0], ["half", 1800, 3600, 50], ["ending", 0, 3600, 100], ["passed", -120, 3600, 100],
    ["longer", 7200, 3600, 0], ["short", 30, 120, 75],
  ]) {
    const home = folder(t);
    plant(home, name, NOW + left, { leaseSeconds });
    assert.equal(usageResponse(home, NOW).accounts[0].windows[0].usedPercent, expected, name);
  }
  // A renewal sets the deadline to leaseSeconds from now, long after the creation of the sandbox.
  const home = folder(t), later = NOW + 5000.25;
  plant(home, "renewed", later + 3600);
  assert.equal(usageResponse(home, later).accounts[0].windows[0].usedPercent, 0);
});

test("only starting and active sandboxes with a lease are listed, the earliest deadline first", t => {
  const home = folder(t);
  assert.equal(JSON.stringify(usageResponse(home, NOW)), '{"version":1,"accounts":[]}', "no data folder");
  for (const state of ["ended", "deleted", "rolled-back"]) plant(home, state.replace("-", ""), NOW + 60, { state });
  plant(home, "nolease", null);
  assert.equal(JSON.stringify(usageResponse(home, NOW)), '{"version":1,"accounts":[]}');
  const late = plant(home, "a", NOW + 3000), early = plant(home, "b", NOW + 100, { state: "starting" });
  assert.deepEqual(usageResponse(home, NOW).accounts.map(account => account.id), [early, late]);
});
