#!/usr/bin/env node
// The plugin.disabled hook. Hooks have a fixed 30 s timeout, and `disable` removes the plugin's copy right after this
// hook, so the hook copies the programs it needs to $T3_BRIDGE_HOME/data/local-sandbox/release/, starts a detached
// `release-all` from that copy, which stops every sandbox not yet released, removes leftovers and logs to
// $T3_BRIDGE_HOME/data/local-sandbox/release.log, and returns at once. Without a sandbox to stop, it removes the
// leftovers itself. It also removes the usage source from T3's settings; the service that serves it ends by itself.
import { spawn } from "node:child_process";
import { closeSync, cpSync, openSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bridgeHome, dataDir, ensureDir, isPluginCheck } from "../lib/common.mjs";
import { removeLeftovers } from "../lib/leftovers.mjs";
import { allRuns, RELEASED } from "../lib/runs.mjs";
import { removeUsageSource } from "../lib/settings.mjs";

process.umask(0o077);
const respond = response => process.stdout.write(JSON.stringify(response) + "\n", () => process.exit(0));

try {
  readFileSync(0, "utf8");
  const home = bridgeHome();
  const pending = isPluginCheck() ? [] : allRuns(home).filter(record => !RELEASED.has(record.state)).map(record => record.sandbox);
  if (!isPluginCheck()) {
    // The sandboxes are stopped also when this fails.
    try { removeUsageSource(home); }
    catch (error) { process.stderr.write("Warning: the usage source was not removed: " + error.message + "\n"); }
  }
  if (!pending.length) {
    if (!isPluginCheck()) removeLeftovers(home);
    respond({ ok: true, output: { releasing: [] } });
  } else {
    const plugin = dirname(dirname(fileURLToPath(import.meta.url)));
    const release = ensureDir(join(dataDir(home), "release"));
    for (const folder of ["bin", "lib", "sandbox"]) cpSync(join(plugin, folder), join(release, folder), { recursive: true, force: true, dereference: true });
    const log = openSync(join(dataDir(home), "release.log"), "a", 0o600);
    const child = spawn(process.execPath, [join(release, "bin", "local-sandbox.mjs"), "release-all"], {
      detached: true, stdio: ["ignore", log, log], cwd: "/", env: { ...process.env, T3_BRIDGE_HOME: home },
    });
    child.unref();
    closeSync(log);
    respond({ ok: true, output: { releasing: pending, log: join(dataDir(home), "release.log") } });
  }
} catch (error) {
  respond({ ok: false, error: { message: error.message } });
}
