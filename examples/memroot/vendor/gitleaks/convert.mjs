#!/usr/bin/env node
// Converts the default rules of the gitleaks project (config/gitleaks.toml, Go RE2 regular
// expressions) into rules.json for lib/secrets.mjs. A development tool: the plugin never runs it.
//
//   node convert.mjs <path to gitleaks.toml> <full source commit> > rules.json
//
// The rewrite is mechanical and fails loudly on any construct it does not know (see translate()).
// The rule features kept: regex, secretGroup, entropy, keywords, and the allowlists (global and per
// rule) with their regexes, regexTarget, condition and stopwords. See NOTICE.md.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

// --- A parser for the TOML subset the gitleaks configuration uses ------------------------------

/** Parses `text`: comments, [table], [[array.of.tables]], key = string | number | boolean | array. */
export function parseToml(text) {
  const root = {};
  let current = root;
  let i = 0;
  const error = message => { throw new Error(message + " at offset " + i + ": " + JSON.stringify(text.slice(i, i + 40))); };
  const skipSpace = newlines => {
    for (;;) {
      while (i < text.length && (text[i] === " " || text[i] === "\t" || (newlines && (text[i] === "\n" || text[i] === "\r")))) i++;
      if (text[i] === "#") { while (i < text.length && text[i] !== "\n") i++; continue; }
      return;
    }
  };
  const key = () => {
    const match = /^[A-Za-z0-9_-]+/.exec(text.slice(i));
    if (!match) error("expected a key");
    i += match[0].length;
    return match[0];
  };
  const basicString = () => {
    i++;
    let out = "";
    while (text[i] !== '"') {
      if (i >= text.length || text[i] === "\n") error("unterminated string");
      if (text[i] === "\\") {
        const next = text[i + 1];
        const simple = { '"': '"', "\\": "\\", n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" }[next];
        if (simple !== undefined) { out += simple; i += 2; continue; }
        if (next === "u" || next === "U") {
          const size = next === "u" ? 4 : 8;
          const hex = text.slice(i + 2, i + 2 + size);
          if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== size) error("bad unicode escape");
          out += String.fromCodePoint(parseInt(hex, 16));
          i += 2 + size;
          continue;
        }
        error("unknown escape");
      }
      out += text[i++];
    }
    i++;
    return out;
  };
  const value = () => {
    if (text.startsWith("'''", i)) {
      const end = text.indexOf("'''", i + 3);
      if (end < 0) error("unterminated literal string");
      let out = text.slice(i + 3, end);
      if (out.startsWith("\n")) out = out.slice(1);
      i = end + 3;
      return out;
    }
    if (text[i] === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0 || text.slice(i, end).includes("\n")) error("unterminated literal string");
      const out = text.slice(i + 1, end);
      i = end + 1;
      return out;
    }
    if (text.startsWith('"""', i)) error("multi-line basic strings are not supported");
    if (text[i] === '"') return basicString();
    if (text[i] === "[") {
      i++;
      const items = [];
      for (;;) {
        skipSpace(true);
        if (text[i] === "]") { i++; return items; }
        items.push(value());
        skipSpace(true);
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; return items; }
        error("expected , or ]");
      }
    }
    const literal = /^(?:true|false|[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i));
    if (!literal) error("expected a value");
    i += literal[0].length;
    return literal[0] === "true" ? true : literal[0] === "false" ? false : Number(literal[0]);
  };
  const table = (path, array) => {
    let node = root;
    path.forEach((part, index) => {
      const last = index === path.length - 1;
      if (last && array) {
        node[part] ??= [];
        if (!Array.isArray(node[part])) error("not an array of tables: " + part);
        node[part].push({});
        node = node[part].at(-1);
        return;
      }
      node[part] ??= {};
      node = Array.isArray(node[part]) ? node[part].at(-1) : node[part];
    });
    return node;
  };
  for (;;) {
    skipSpace(true);
    if (i >= text.length) return root;
    if (text[i] === "[") {
      const array = text[i + 1] === "[";
      i += array ? 2 : 1;
      const path = [key()];
      while (text[i] === ".") { i++; path.push(key()); }
      if (!text.startsWith(array ? "]]" : "]", i)) error("expected the end of a table header");
      i += array ? 2 : 1;
      current = table(path, array);
      continue;
    }
    const name = key();
    skipSpace(false);
    if (text[i] !== "=") error("expected =");
    i++;
    skipSpace(false);
    if (Object.hasOwn(current, name)) error("duplicate key " + name);
    current[name] = value();
    skipSpace(false);
    if (i < text.length && text[i] !== "\n" && text[i] !== "\r") error("expected the end of the line");
  }
}

// --- Go RE2 syntax to JavaScript ----------------------------------------------------------------

const POSIX = {
  alnum: "0-9A-Za-z", alpha: "A-Za-z", ascii: "\\x00-\\x7F", blank: "\\t ", cntrl: "\\x00-\\x1F\\x7F", digit: "0-9",
  graph: "!-~", lower: "a-z", print: " -~", punct: "!-\\/:-@\\[-`{-~", space: "\\t\\n\\v\\f\\r ", upper: "A-Z",
  word: "0-9A-Za-z_", xdigit: "0-9A-Fa-f",
};

/**
 * The JavaScript source of Go RE2 pattern `go`, with the same meaning, for RegExp without flags:
 * - an inline flag group `(?i)` sets the flags up to the end of its group, also across `|`: it
 *   becomes `(?i:` closed before each `|` and at the end of the group, and reopened after each `|`;
 * - `\z` (end of text) becomes `(?![\s\S])`, `\A` becomes `(?<![\s\S])`;
 * - `(?P<name>` becomes `(?<name>`;
 * - a POSIX class `[:alnum:]` inside a bracket becomes its ASCII ranges;
 * - a `]` right after `[` or `[^` (a literal in Go, the end of an empty class in JavaScript) becomes `\]`.
 * Anything else that RE2 and JavaScript read differently throws.
 */
export function translate(go) {
  let out = "";
  // One entry per open group: the inline flag groups opened in it, as their flag strings.
  const groups = [[]];
  let i = 0;
  const fail = message => { throw new Error(message + " at " + i + " in " + go); };
  const close = () => groups.at(-1).map(() => ")").join("");
  const reopen = () => groups.at(-1).map(flags => "(?" + flags + ":").join("");
  const checkFlags = flags => { if (!/^[ims]*(?:-[ims]+)?$/.test(flags) || flags === "") fail("unsupported inline flags " + flags); };
  while (i < go.length) {
    const c = go[i];
    if (c === "\\") {
      const next = go[i + 1];
      if (next === undefined) fail("trailing backslash");
      if (next === "z") { out += "(?![\\s\\S])"; i += 2; continue; }
      if (next === "A") { out += "(?<![\\s\\S])"; i += 2; continue; }
      if ("pPQEC0123456789".includes(next) || (next === "x" && go[i + 2] === "{")) fail("unsupported escape \\" + next);
      out += c + next;
      i += 2;
      continue;
    }
    if (c === "[") {
      out += "[";
      i++;
      if (go[i] === "^") { out += "^"; i++; }
      if (go[i] === "]") { out += "\\]"; i++; }
      while (go[i] !== "]") {
        if (i >= go.length) fail("unterminated class");
        if (go[i] === "\\") {
          const next = go[i + 1];
          if ("pPQEC0123456789".includes(next) || (next === "x" && go[i + 2] === "{")) fail("unsupported escape \\" + next);
          out += go[i] + next;
          i += 2;
          continue;
        }
        if (go.startsWith("[:", i)) {
          const match = /^\[:(\^?)([a-z]+):\]/.exec(go.slice(i));
          if (!match || match[1] || !POSIX[match[2]]) fail("unsupported POSIX class");
          out += POSIX[match[2]];
          i += match[0].length;
          continue;
        }
        if (go[i] === "[") { out += "\\["; i++; continue; }
        out += go[i++];
      }
      out += "]";
      i++;
      continue;
    }
    if (c === "(") {
      const flagSet = /^\(\?([a-zA-Z-]*)\)/.exec(go.slice(i));
      if (flagSet) {
        checkFlags(flagSet[1]);
        out += "(?" + flagSet[1] + ":";
        groups.at(-1).push(flagSet[1]);
        i += flagSet[0].length;
        continue;
      }
      const named = /^\(\?P<([A-Za-z_][A-Za-z0-9_]*)>/.exec(go.slice(i));
      if (named) { out += "(?<" + named[1] + ">"; i += named[0].length; groups.push([]); continue; }
      const flagGroup = /^\(\?([a-zA-Z-]*):/.exec(go.slice(i));
      if (flagGroup) {
        if (flagGroup[1]) checkFlags(flagGroup[1]);
        out += flagGroup[0];
        i += flagGroup[0].length;
        groups.push([]);
        continue;
      }
      if (go[i + 1] === "?") fail("unsupported group syntax");
      out += "(";
      i++;
      groups.push([]);
      continue;
    }
    if (c === ")") {
      if (groups.length === 1) fail("unbalanced )");
      out += close() + ")";
      groups.pop();
      i++;
      continue;
    }
    if (c === "|") {
      out += close() + "|" + reopen();
      i++;
      continue;
    }
    out += c;
    i++;
  }
  if (groups.length !== 1) fail("unbalanced (");
  return out + close();
}

// --- The conversion -----------------------------------------------------------------------------

const asList = value => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

/**
 * The allowlist as the plugin's engine reads it, or null when it can never apply to a text:
 * the engine checks texts that have no file path and no commit, so a path or commit check is
 * never true. Under the OR condition such checks are dropped; under AND they make the list inert.
 */
function allowlist(source, where) {
  const known = new Set(["description", "condition", "regexTarget", "regexes", "stopwords", "paths", "commits"]);
  for (const key of Object.keys(source)) if (!known.has(key)) throw new Error("unknown allowlist key " + key + " in " + where);
  const and = source.condition === "AND";
  if (source.condition !== undefined && !["AND", "OR"].includes(source.condition)) throw new Error("unknown condition in " + where);
  if (and && (asList(source.paths).length || asList(source.commits).length)) return null;
  const regexes = asList(source.regexes).map(translate);
  const stopwords = [...new Set(asList(source.stopwords).map(word => word.toLowerCase()))];
  if (!regexes.length && !stopwords.length) return null;
  for (const regex of regexes) new RegExp(regex);
  const list = {};
  if (and) list.condition = "AND";
  if (source.regexTarget && source.regexTarget !== "secret") {
    if (!["match", "line"].includes(source.regexTarget)) throw new Error("unknown regexTarget in " + where);
    list.regexTarget = source.regexTarget;
  }
  if (regexes.length) list.regexes = regexes;
  if (stopwords.length) list.stopwords = stopwords;
  return list;
}

export function convert(toml, commit) {
  const config = parseToml(toml);
  const globalLists = [...asList(config.allowlist), ...asList(config.allowlists)].map((list, index) => allowlist(list, "global allowlist " + index)).filter(Boolean);
  const rules = [];
  const omitted = [];
  const known = new Set(["id", "description", "regex", "secretGroup", "entropy", "keywords", "path", "allowlists", "tags"]);
  for (const rule of config.rules) {
    for (const key of Object.keys(rule)) if (!known.has(key)) throw new Error("unknown rule key " + key + " in " + rule.id);
    if (rule.path !== undefined) {
      omitted.push({ id: rule.id, reason: rule.regex === undefined
        ? "a rule on file names only (path, no regex): the plugin checks texts, which have no file name"
        : "applies only to files whose name matches its path (" + rule.path + "): the plugin checks texts, which have no file name, so under gitleaks' rules it never applies" });
      continue;
    }
    let regex;
    try {
      regex = translate(rule.regex);
      new RegExp(regex);
    } catch (failure) {
      omitted.push({ id: rule.id, reason: "its regular expression cannot be expressed for Node: " + failure.message });
      continue;
    }
    const out = { id: rule.id, description: rule.description, regex };
    if (rule.secretGroup) out.secretGroup = rule.secretGroup;
    if (rule.entropy) out.entropy = rule.entropy;
    if (rule.keywords?.length) out.keywords = rule.keywords.map(word => word.toLowerCase());
    const lists = asList(rule.allowlists).map((list, index) => allowlist(list, rule.id + " allowlist " + index)).filter(Boolean);
    if (lists.length) out.allowlists = lists;
    rules.push(out);
  }
  return {
    source: {
      repository: "https://github.com/gitleaks/gitleaks",
      file: "config/gitleaks.toml",
      commit,
      sha256: createHash("sha256").update(toml).digest("hex"),
      rules: config.rules.length,
    },
    allowlists: globalLists,
    rules,
    omitted,
  };
}

if (import.meta.url === new URL(process.argv[1], "file:").href) {
  const [file, commit] = process.argv.slice(2);
  if (!file || !/^[0-9a-f]{40}$/.test(commit ?? "")) {
    process.stderr.write("usage: node convert.mjs <gitleaks.toml> <full 40-character source commit>\n");
    process.exit(2);
  }
  process.stdout.write(JSON.stringify(convert(readFileSync(file, "utf8"), commit), null, 1) + "\n");
}
