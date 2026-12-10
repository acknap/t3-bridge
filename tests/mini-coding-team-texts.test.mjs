import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const skills = new URL("../examples/mini-coding-team/skills/", import.meta.url);
const read = path => readFileSync(new URL(path, skills), "utf8");

const headerLines = [
  "TEAM ROLE: <role>",
  "Before anything else, load and follow the `mini-coding-team-<role>` skill. If you cannot load it, stop and reply with exactly these two lines and then one sentence saying what failed: `ROLE: <role>` and `STATUS: BLOCKED`.",
  "Then load and follow every other skill that this machine's instruction file tells every conversation to load. Where one of them differs from your role, your role wins.",
];

const workerSentence =
  "After this skill, load and follow every other skill that the machine's instruction file tells every conversation to load: the user-level file your agent reads in every conversation, not the project's. Where one of them differs from your role, your role wins: you still never start, spawn or delegate to other agents.";

const entrySentence =
  "Whichever you are, after your role skill load and follow every other skill that the machine's instruction file tells every conversation to load (the user-level file your agent reads in every conversation, not the project's): the plugins enabled on this machine give their rules there.";

const leadSentence =
  "Also load and follow every other skill that the machine's instruction file tells every conversation to load. When such a skill gives a rule for a step of your work (for example, where a worker runs), follow it for that step; the limits of your role stay in force: you never read or change the project yourself, a change needs a spec the owner approved, and only the owner merges.";

const workerRoles = ["scout", "researcher", "executor", "reviewer", "arbiter"];

// The body of a SKILL.md: everything after its front matter.
function body(text) {
  const match = text.match(/^---\n[\s\S]*?\n---\n/);
  assert.ok(match, "SKILL.md has front matter");
  return text.slice(match[0].length);
}

test("the lead's T3.md gives the three brief header lines on consecutive lines, in order", () => {
  const lines = read("mini-coding-team-lead/T3.md").split("\n").map(line => line.trim());
  const start = lines.indexOf(headerLines[0]);
  assert.notEqual(start, -1, "T3.md holds the first header line");
  assert.deepEqual(lines.slice(start, start + 3), headerLines);
});

test("the lead's T3.md and briefing.md both contain the third header line", () => {
  for (const file of ["mini-coding-team-lead/T3.md", "mini-coding-team-lead/skills/briefing.md"]) {
    assert.ok(read(file).includes(headerLines[2]), `${file} contains the third header line`);
  }
});

test("each worker role skill contains the sentence on loading the other skills, in its body", () => {
  for (const role of workerRoles) {
    const file = `mini-coding-team-${role}/SKILL.md`;
    assert.ok(body(read(file)).includes(workerSentence), `${file} contains the worker sentence`);
  }
});

test("the entry skill ends with the sentence on loading the other skills", () => {
  const paragraphs = read("mini-coding-team/SKILL.md").trim().split(/\n\s*\n/);
  assert.equal(paragraphs.at(-1), entrySentence);
});

test("the lead skill contains the sentence on loading the other skills, in its body", () => {
  assert.ok(body(read("mini-coding-team-lead/SKILL.md")).includes(leadSentence));
});
