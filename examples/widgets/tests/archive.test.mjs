import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { openArchive } from "../desktop/t3-widgets.mjs";
import { app, inner, temporary } from "./harness.mjs";

const client = {
  "index.html": "<!doctype html>",
  "assets/deep/nested.js": "nested",
  "empty.txt": "",
  "assets/large.bin": randomBytes(2 * 1024 * 1024),
  "assets/font.woff2": randomBytes(100),
};

test("the archive reader lists exactly the client's files and reads each one byte for byte, also the unpacked one", async t => {
  const { archive } = await app(temporary(t), client);
  const opened = openArchive(archive);
  assert.deepEqual([...opened.files.keys()].filter(path => path.startsWith(inner)).sort(), Object.keys(client).map(path => inner + path).sort());
  for (const [path, content] of Object.entries(client)) assert.ok(opened.read(inner + path).equals(Buffer.from(content)), path);
  assert.ok(existsSync(join(archive + ".unpacked", inner, "assets/font.woff2")));
  writeFileSync(join(archive + ".unpacked", inner, "assets/font.woff2"), "from beside the archive");
  assert.equal(opened.read(inner + "assets/font.woff2").toString(), "from beside the archive");
});

test("a truncated archive gives an error that names it, wherever it was cut", async t => {
  const { archive } = await app(temporary(t), client);
  const whole = readFileSync(archive);
  const headerEnd = 8 + whole.readUInt32LE(4);
  for (const length of [whole.length - 1, headerEnd, headerEnd - 1, 40, 10, 0]) {
    truncateSync(archive, length);
    assert.throws(() => openArchive(archive), error => error.message.includes(archive), String(length));
    writeFileSync(archive, whole);
  }
});
