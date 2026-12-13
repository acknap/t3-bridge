// The secret check of memroot.save and memroot.search: finds a recognisable secret in a text before
// anything leaves the machine. Best effort: a secret with no recognisable shape passes.
//
// The rules are the default rules of the gitleaks project, embedded as data in
// ../vendor/gitleaks/rules.json (see NOTICE.md there), and the plugin's own three rules below.
// The engine applies them as gitleaks does: the keyword pre-filter, the regular expression, the
// secret group, the entropy threshold, then the global allow-lists and the rule's allow-lists
// (regexTarget, condition, stop-words). A finding never holds more than the start of the secret.
import { readFileSync } from "node:fs";

/** The plugin's own rules, for shapes the gitleaks defaults do not cover on their own. */
const OWN_RULES = [
  {
    id: "url-credentials",
    description: "a password in a URL (scheme://user:password@host)",
    // The scheme, the user (which may be empty, as in scheme://:password@host), then the password
    // as group 1.
    regex: "\\b[A-Za-z][A-Za-z0-9+.-]{1,30}://[^\\s:/?#@\"'<>]*:([^\\s/?#@\"'<>]+)@[^\\s/?#@\"'<>]+",
    keywords: ["://"],
    // A word that names the value instead of holding it.
    allowlists: [{ regexes: ["^(?i:pass(?:word)?|passwd|pwd|secret|token|changeme|redacted)$"] }],
  },
  {
    id: "authorization-header",
    description: "a credential of an Authorization header (Bearer or Basic)",
    // After the header name, any credential (group 1); a bare "Bearer"/"Basic" only before a
    // token-like value of 16 or more characters with a digit (group 2), so prose passes.
    regex: "(?i:authorization)[\"']?[ \\t]*[:=][ \\t]*[\"']?(?i:bearer|basic)[ \\t]+([A-Za-z0-9._~+/-]{6,}=*)" +
      "|\\b(?i:bearer|basic)[ \\t]+(?=[A-Za-z._~+/-]*[0-9])([A-Za-z0-9._~+/-]{16,}=*)",
    keywords: ["bearer", "basic"],
  },
  {
    id: "private-key-header",
    description: "the header line of a private key block",
    regex: "(?i:-----BEGIN[ A-Z0-9_-]{0,100}PRIVATE KEY(?: BLOCK)?-----)",
    keywords: ["-----begin"],
  },
];

let compiled;

const compileList = list => ({
  condition: list.condition ?? "OR",
  regexTarget: list.regexTarget ?? "secret",
  regexes: (list.regexes ?? []).map(source => new RegExp(source)),
  stopwords: list.stopwords ?? [],
});

/** The rules and global allow-lists, compiled once per process. */
function rules() {
  if (compiled) return compiled;
  const data = JSON.parse(readFileSync(new URL("../vendor/gitleaks/rules.json", import.meta.url), "utf8"));
  compiled = {
    allowlists: data.allowlists.map(compileList),
    rules: [...data.rules, ...OWN_RULES].map(rule => ({
      id: rule.id,
      description: rule.description,
      all: new RegExp(rule.regex, "g"),
      one: new RegExp(rule.regex),
      secretGroup: rule.secretGroup ?? 0,
      entropy: rule.entropy ?? 0,
      keywords: rule.keywords ?? [],
      allowlists: (rule.allowlists ?? []).map(compileList),
    })),
  };
  return compiled;
}

/** Shannon entropy as gitleaks computes it: over the characters, divided by the UTF-8 length. */
function entropy(text) {
  if (!text) return 0;
  const counts = new Map();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  const size = Buffer.byteLength(text, "utf8");
  let sum = 0;
  for (const count of counts.values()) {
    const share = count / size;
    sum -= share * Math.log2(share);
  }
  return sum;
}

/** Whether one of `lists` allows the finding, as gitleaks' checkFindingAllowed decides. */
function allowed(lists, finding) {
  return lists.some(list => {
    const target = finding[list.regexTarget];
    const regexAllowed = target !== "" && list.regexes.some(regex => regex.test(target));
    const lower = finding.secret.toLowerCase();
    const stopword = finding.secret !== "" && list.stopwords.some(word => lower.includes(word));
    if (list.condition === "AND") {
      const checks = [];
      if (list.regexes.length) checks.push(regexAllowed);
      if (list.stopwords.length) checks.push(stopword);
      return checks.every(Boolean);
    }
    return regexAllowed || stopword;
  });
}

/** The line(s) of `text` around the match from `start` to `end`. */
function lineOf(text, start, end) {
  const from = text.lastIndexOf("\n", start - 1) + 1;
  const to = text.indexOf("\n", end);
  return text.slice(from, to < 0 ? text.length : to);
}

/** The secret of a match: the secretGroup, or the first non-empty group, or the whole match. */
function secretOf(rule, match) {
  const groups = rule.one.exec(match);
  if (!groups || groups.length < 2) return match;
  if (rule.secretGroup > 0) return groups.length > rule.secretGroup ? groups[rule.secretGroup] ?? "" : null;
  return groups.slice(1).find(group => group) ?? match;
}

/** The first characters of `secret` a message may show: at most 4, and never half of it. */
function startOf(secret) {
  const chars = [...secret];
  return chars.slice(0, Math.min(4, Math.floor(chars.length / 2))).join("");
}

/**
 * The first recognisable secret in `text`: { rule, description, start } with the rule's id and
 * description and at most the first 4 characters of the secret; undefined when there is none.
 */
export function findSecret(text) {
  if (typeof text !== "string" || !text) return undefined;
  const { allowlists, rules: list } = rules();
  const lower = text.toLowerCase();
  for (const rule of list) {
    if (rule.keywords.length && !rule.keywords.some(word => lower.includes(word))) continue;
    for (const found of text.matchAll(rule.all)) {
      const match = found[0].replace(/^\n+|\n+$/g, "");
      if (!match) continue;
      const start = found.index + found[0].indexOf(match);
      const secret = secretOf(rule, match);
      if (secret === null) continue;
      if (rule.entropy && entropy(secret) <= rule.entropy) continue;
      const finding = { secret, match, line: lineOf(text, start, start + match.length) };
      if (allowed(allowlists, finding) || allowed(rule.allowlists, finding)) continue;
      return { rule: rule.id, description: rule.description, start: startOf(secret) };
    }
  }
  return undefined;
}
