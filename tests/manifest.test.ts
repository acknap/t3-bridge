import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadManifest, ManifestError } from "../src/manifest.ts";
import { fixtures, tempDir } from "./helpers/cli.ts";

const dir = (name: string) => join(fixtures, "manifest", name);

function assertManifestError(pluginDir: string, pattern: RegExp) {
  assert.throws(
    () => loadManifest(pluginDir),
    (error: unknown) => {
      assert.ok(error instanceof ManifestError, `expected ManifestError, got ${String(error)}`);
      assert.equal(error.path, join(pluginDir, "plugin.json"));
      assert.match(error.message, pattern);
      return true;
    },
  );
}

/** Writes a plugin.json with the given fields into a fresh temporary plugin folder. */
function tempPlugin(fields: Record<string, unknown>, files: Record<string, string> = {}): string {
  const root = tempDir("t3b-manifest-");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const base = { apiVersion: 1, id: "temp", version: "0.1.0", description: "Temporary." };
  writeFileSync(join(root, "plugin.json"), JSON.stringify({ ...base, ...fields }));
  return root;
}

test("a valid manifest loads with every part", () => {
  const manifest = loadManifest(dir("valid"));
  assert.equal(manifest.id, "valid");
  assert.equal(manifest.version, "1.2.3");
  assert.equal(manifest.activation, "always");
  assert.equal(manifest.entrySkill, "valid-skill");
  assert.equal(manifest.dir, dir("valid"));
  assert.deepEqual(manifest.skillNames, ["valid-skill"]);
  assert.deepEqual(Object.keys(manifest.commands), ["valid.echo"]);
  assert.equal(manifest.commands["valid.echo"]?.run, join(dir("valid"), "bin/echo.mjs"));
  assert.deepEqual(Object.keys(manifest.hooks).sort(), ["custom.event", "run.finished"]);
  assert.equal(manifest.schedule.length, 1);
  assert.equal(manifest.schedule[0]?.cron, "*/5 * * * *");
  assert.deepEqual(manifest.config.greeting, { type: "string", description: "Greeting word.", default: "hello" });
});

test("activation defaults to auto", () => {
  assert.equal(loadManifest(tempPlugin({})).activation, "auto");
});

test("a missing id names the field", () => assertManifestError(dir("missing-id"), /\bid: required field is missing/));

test("apiVersion 2 names the field and the supported version", () =>
  assertManifestError(dir("api-version-2"), /apiVersion: unsupported value 2 \(supported: 1\)/));

test("an unknown top-level key names the key", () => assertManifestError(dir("unknown-key"), /colour: unknown key/));

test("a command run path that does not exist names the field and the path", () =>
  assertManifestError(dir("missing-run"), /commands\.missing-run\.go\.run: file "bin\/missing\.mjs" does not exist/));

test("activation always without entrySkill names the field", () =>
  assertManifestError(dir("always-without-entry"), /entrySkill: required when activation is "always"/));

test("activation manual with skills also needs entrySkill", () =>
  assertManifestError(
    tempPlugin({ skills: "skills", activation: "manual" }, { "skills/a/SKILL.md": "x" }),
    /entrySkill: required when activation is "manual"/,
  ));

test("a missing plugin.json is a ManifestError", () => {
  const root = tempDir("t3b-manifest-");
  assertManifestError(root, /plugin\.json: file not found/);
});

test("invalid JSON is a ManifestError", () => {
  const root = tempDir("t3b-manifest-");
  writeFileSync(join(root, "plugin.json"), "{ not json");
  assertManifestError(root, /invalid JSON/);
});

test("field values are validated", () => {
  assertManifestError(tempPlugin({ id: "Bad_Id" }), /\bid: must match/);
  assertManifestError(tempPlugin({ version: "1.0" }), /version: must be a semantic version/);
  assertManifestError(tempPlugin({ description: "" }), /description: must be a non-empty string/);
  assertManifestError(tempPlugin({ activation: "sometimes" }), /activation: must be one of always, auto, manual/);
  assertManifestError(
    tempPlugin({ commands: { go: { run: "x.sh" } } }, { "x.sh": "" }),
    /commands\.go\.description: required field is missing/,
  );
  assertManifestError(tempPlugin({ hooks: { schedule: [{ cron: "", run: "x.sh" }] } }, { "x.sh": "" }), /hooks\.schedule\[0\]\.cron/);
  assertManifestError(tempPlugin({ config: { n: { type: "number", description: "N", default: "x" } } }), /config\.n\.default: must be a number/);
});

test("declared paths must stay inside the plugin folder", () => {
  assertManifestError(tempPlugin({ hooks: { "run.finished": "../outside.sh" } }), /hooks\.run\.finished: path "\.\.\/outside\.sh" is outside the plugin folder/);
});

test("the skills folder must hold <name>/SKILL.md entries", () => {
  assertManifestError(tempPlugin({ skills: "skills" }, { "skills/a/README.md": "x" }), /skills: "a" has no SKILL\.md/);
  assertManifestError(tempPlugin({ skills: "nope" }), /skills: folder "nope" does not exist/);
});

test("entrySkill must name a skill of the plugin", () => {
  assertManifestError(
    tempPlugin({ skills: "skills", entrySkill: "b" }, { "skills/a/SKILL.md": "x" }),
    /entrySkill: "b" is not a skill in the skills folder/,
  );
});

test("all problems are reported at once", () => {
  assertManifestError(tempPlugin({ id: undefined, version: undefined }), /\bid: required field is missing.*version: required field is missing/s);
});

test("commands, hooks and config options keep prototype names as their own keys; __proto__ is not a command or event name", () => {
  const root = tempDir("t3b-manifest-");
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "x.mjs"), "");
  const write = (body: string) =>
    writeFileSync(join(root, "plugin.json"), `{ "apiVersion": 1, "id": "temp", "version": "0.1.0", "description": "Temporary.", ${body} }`);
  write(`"commands": { "constructor": { "run": "bin/x.mjs", "description": "c" }, "toString": { "run": "bin/x.mjs", "description": "t" } },
         "hooks": { "constructor": "bin/x.mjs", "toString": "bin/x.mjs" },
         "config": { "__proto__": { "type": "string", "description": "p" }, "constructor": { "type": "number", "description": "c" },
                     "toString": { "type": "boolean", "description": "t" } }`);
  const manifest = loadManifest(root);
  assert.deepEqual(Object.keys(manifest.commands), ["constructor", "toString"]);
  assert.deepEqual(Object.keys(manifest.hooks), ["constructor", "toString"]);
  assert.deepEqual(Object.keys(manifest.config), ["__proto__", "constructor", "toString"]);
  assert.equal(manifest.config["__proto__"]?.type, "string");
  assert.equal(Object.hasOwn(manifest.commands, "hasOwnProperty"), false);
  assert.equal(manifest.commands["hasOwnProperty"], undefined);
  assert.equal(manifest.hooks["valueOf"], undefined);

  write(`"commands": { "__proto__": { "run": "bin/x.mjs", "description": "p" } }, "hooks": { "__proto__": "bin/x.mjs" }`);
  assertManifestError(root, /commands\.__proto__: command name must match .*hooks\.__proto__: event name must match/);
});
