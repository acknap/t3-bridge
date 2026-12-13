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
