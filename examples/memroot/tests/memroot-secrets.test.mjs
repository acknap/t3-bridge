import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const vendor = new URL("../vendor/gitleaks/", import.meta.url);
const rulesFile = () => JSON.parse(readFileSync(new URL("rules.json", vendor), "utf8"));
const notice = () => readFileSync(new URL("NOTICE.md", vendor), "utf8");

test("memroot vendor: every embedded gitleaks rule and allowlist expression compiles on this Node", () => {
  const data = rulesFile();
  assert.ok(data.rules.length > 200, "rules: " + data.rules.length);
  const expressions = [
    ...data.allowlists.flatMap(list => list.regexes ?? []),
    ...data.rules.flatMap(rule => [rule.regex, ...(rule.allowlists ?? []).flatMap(list => list.regexes ?? [])]),
  ];
  for (const source of expressions) assert.doesNotThrow(() => new RegExp(source, "g"), source);
  assert.equal(new Set(data.rules.map(rule => rule.id)).size, data.rules.length, "rule ids are unique");
});

test("memroot vendor: the note names the source, the commit and the counts of rules.json, and carries the licence", () => {
  const data = rulesFile();
  const text = notice();
  assert.match(data.source.commit, /^[0-9a-f]{40}$/);
  assert.ok(text.includes(data.source.repository), "source repository");
  assert.ok(text.includes(data.source.commit), "source commit");
  assert.ok(text.includes(data.source.sha256), "sha256 of the source file");
  const count = label => Number(new RegExp("^" + label + ": (\\d+)$", "m").exec(text)?.[1]);
  assert.equal(count("Rules in the source"), data.source.rules);
  assert.equal(count("Rules embedded"), data.rules.length);
  assert.equal(count("Rules left out"), data.omitted.length);
  assert.equal(data.rules.length + data.omitted.length, data.source.rules);
  for (const { id } of data.omitted) assert.ok(text.includes("`" + id + "`"), "the note lists the left-out rule " + id);
  const licence = readFileSync(new URL("LICENSE", vendor), "utf8");
  assert.match(licence, /^MIT License/);
  assert.match(licence, /Copyright \(c\) \d{4} /);
});

// --- The engine of lib/secrets.mjs ------------------------------------------------------------

const { findSecret } = await import("../lib/secrets.mjs");
const { ordinaryTexts, secretSamples } = await import("./memroot-samples.mjs");

test("memroot secrets: each kind of sample secret is reported with its rule, and only the start of the value", () => {
  const samples = secretSamples();
  assert.ok(new Set(samples.map(sample => sample.kind)).size >= 12, "at least 12 kinds");
  for (const { kind, value, text } of samples) {
    const found = findSecret(text);
    assert.ok(found, kind + " is reported");
    assert.match(found.rule, /^[a-z0-9-]+$/, kind);
    assert.equal(typeof found.description, "string", kind);
    assert.ok(found.start.length <= 4, kind + ": at most 4 characters, got " + found.start.length);
    assert.ok(!JSON.stringify(found).includes(value), kind + ": the finding does not hold the value");
    // Also inside a sentence.
    assert.ok(findSecret("We saw " + text + " in the log."), kind + " inside a sentence");
  }
});

test("memroot secrets: a password in a URL with an empty user name is reported as url-credentials", () => {
  const sample = secretSamples().find(({ kind }) => kind === "credentials in a URL with an empty user name");
  assert.ok(sample, "the sample exists");
  assert.match(sample.text, /^[a-z]+:\/\/:/, "the URL has no user name before the colon");
  const found = findSecret(sample.text);
  assert.equal(found?.rule, "url-credentials", JSON.stringify(found));
  assert.ok(found.start.length <= 4 && sample.value.startsWith(found.start), found.start);
  assert.equal(findSecret("We connect to " + sample.text + " after the fix.")?.rule, "url-credentials");
});

test("memroot secrets: ordinary texts are not reported", () => {
  const texts = ordinaryTexts();
  assert.ok(texts.length >= 20);
  for (const text of texts) assert.equal(findSecret(text), undefined, text);
});

test("memroot secrets: commit hashes, SHA-256 hashes and UUIDs are not reported, whatever their digits", async () => {
  const { randomBytes, randomUUID } = await import("node:crypto");
  for (let round = 0; round < 200; round++) {
    const commit = randomBytes(20).toString("hex");
    for (const text of [
      "Fixed by commit " + commit + ".",
      "Reverted " + commit.slice(0, 7) + " and " + commit.slice(7, 19) + ".",
      "The SHA-256 of the archive is " + randomBytes(32).toString("hex") + ".",
      "Request " + randomUUID() + " failed.",
    ]) assert.equal(findSecret(text), undefined, text);
  }
});

test("memroot secrets: placeholders in place of a value are not reported", () => {
  for (const text of [
    "postgres://deploy:${DB_PASSWORD}@db.internal.example:5432/app",
    "postgres://deploy:<password>@db.internal.example:5432/app",
    "Authorization: Bearer $TOKEN",
    "Authorization: Bearer <token>",
    'password = "********"',
  ]) assert.equal(findSecret(text), undefined, text);
});

test("memroot secrets: a long text is checked quickly", () => {
  const words = ["curl", "token", "key", "secret", "password", "-H", "Authorization:", "://", "@", "=", ":", "\n", "eyJ", "aaaa", "1234"];
  const text = Array.from({ length: 2000 }, (_, index) => words[(index * 7) % words.length]).join(" ");
  const started = process.hrtime.bigint();
  findSecret(text);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(ms < 2000, "took " + ms + " ms");
});
