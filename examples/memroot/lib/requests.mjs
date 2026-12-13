// The short forms of memroot.search and memroot.save, and the memroot inputs built from them:
// memory_retrieve's retrieval_request and memory_create's memory_request with its idempotency_key,
// in the shapes memroot's tools/list and memory_request_schema give (schema_version 2).
import { createHash } from "node:crypto";
import { findSecret } from "./secrets.mjs";

/** memroot's eleven memory kinds, under memroot's own names. */
export const MEMROOT_KINDS = ["architecture_decision", "invariant", "convention", "bug", "root_cause", "fix", "failed_approach", "preference", "code_landmark", "ownership_boundary", "procedure"];
/** The memroot kind of each accepted short-form kind: memroot's own names, and the alias decision. */
export const KINDS = { ...Object.fromEntries(MEMROOT_KINDS.map(kind => [kind, kind])), decision: "architecture_decision" };

/**
 * The two scales an agent chooses importance and confidence from. The skill and the README quote
 * these lines verbatim; the error messages of memroot.save print them.
 */
export const IMPORTANCE_SCALE = [
  "`1`: a detail that helps only next to this code.",
  "`2`: helps anyone who works on this component.",
  "`3`: shapes how a feature or module is built, or a mistake that is likely to be repeated.",
  "`4`: a rule or decision for the whole project, or a mistake that costs data, money or security.",
  "`5`: only with `user_asked`: the user called it critical.",
];
export const CONFIDENCE_SCALE = [
  "`0.3`: inferred from reading code or documents; nothing was run.",
  "`0.5`: checked partly, or seen once.",
  "`0.7`: checked by running it (a test or a command) in this task.",
  "`0.8`: checked by running it, and the cause is understood from the code.",
  "`0.9` to `1.0`: only with `user_asked`: the user stated it.",
];
/** The ranges of importance and confidence, without and with "user_asked": true. */
export const RANGES = {
  importance: { min: 1, max: 4, userMax: 5 },
  confidence: { min: 0.1, max: 0.8, userMax: 1.0 },
};

export const SEARCH_FORM = '{"query": "<one sentence naming the symptom, component and code identifiers>", ' +
  '"task": "<one sentence on the work you are doing>" (optional), ' +
  '"paths": ["<repository-relative path>"] (optional), "limit": <integer 1 to 20: the most memories to return, 5 when omitted> (optional), ' +
  '"project": "<project id>" (optional)}';
export const SAVE_FORM = '{"title": "<short title, at most 120 characters>", "lesson": "<the lesson in one or two sentences, at most 500 characters>", ' +
  '"kind": one of ' + MEMROOT_KINDS.map(kind => '"' + kind + '"').join(" | ") + ' (or "decision" for architecture_decision), ' +
  '"importance": <integer 1 to 4>, "confidence": <number 0.1 to 0.8>, ' +
  '"why": "<what the lesson rests on, at most 300 characters>" (optional), "paths": ["<repository-relative path>"] (optional), "project": "<project id>" (optional), ' +
  '"supersedes": "<memory_id of the memory this one replaces>" (optional), "user_asked": true (optional, only when the user explicitly asked to save this lesson; allows importance 5 and confidence up to 1.0)}';

/**
 * The last line of every validation error of memroot.search and memroot.save: after a compaction
 * the agent may no longer have the skill's text, so the error tells it to load the skill again.
 */
export const RELOAD_HINT = "If the memroot skill's text is not in front of you (for example after the conversation was compacted), load the memroot skill again before the next memroot command.";

const LIMITS = { changedPaths: 100, entities: 128, repositoryId: 256, memoryId: 256 };
/** The longest title, lesson and why a save accepts, in Unicode code points. */
export const TEXT_LIMITS = { title: 120, lesson: 500, why: 300 };

/** Refuses a save whose title, lesson or why is longer than its limit. */
function checkLengths(fail, save) {
  for (const [field, limit] of Object.entries(TEXT_LIMITS)) {
    const length = save[field] === undefined ? 0 : [...save[field]].length;
    if (length > limit) fail('"' + field + '" is ' + length + " characters long; the limit is " + limit + " characters. Shorten it");
  }
}

/**
 * Refuses the command when one of `fields` ([name, text] pairs) holds a recognisable secret
 * (lib/secrets.mjs). The message shows at most the first 4 characters of the secret.
 */
function checkSecrets(fail, fields) {
  for (const [field, text] of fields) {
    const found = findSecret(text);
    if (!found) continue;
    fail('"' + field + '" holds what looks like a secret (' + found.rule + ": " + found.description.replace(/\.$/, "") + '), starting with "' + found.start + '". ' +
      "Nothing was sent to memroot. Remove the value and describe it in words instead, for example \"the deploy password of the staging database\"");
  }
}

/** The [name, text] pairs of `paths` for checkSecrets: "paths[0]", "paths[1]", ... */
const pathFields = paths => (paths ?? []).map((path, index) => ["paths[" + index + "]", path]);

class InputError extends Error {
  code = "invalid_input";
}

function checker(command, form, input) {
  // `detail` (a scale or the list of kinds) follows the form on lines of its own; RELOAD_HINT is the last line.
  const fail = (problem, detail) => {
    throw new InputError(problem + ". " + command + " takes only this form: " + form + (detail ? "\n" + detail : "") + "\n" + RELOAD_HINT);
  };
  const text = (key, required) => {
    if (!(key in input)) return required ? fail('"' + key + '" is required') : undefined;
    if (typeof input[key] !== "string" || !input[key].trim()) fail('"' + key + '" must be a non-empty string');
    return input[key];
  };
  const paths = () => {
    if (!("paths" in input)) return undefined;
    if (!Array.isArray(input.paths) || input.paths.some(path => typeof path !== "string" || !path)) fail('"paths" must be a list of non-empty strings');
    return input.paths;
  };
  return { fail, text, paths };
}

function rejectUnknown(fail, input, allowed, nested) {
  if (Object.hasOwn(input, nested)) fail('"' + nested + '" is no longer accepted: the plugin builds it from the short form');
  for (const key of Object.keys(input)) if (!allowed.includes(key)) fail('Unknown key "' + key + '"');
}

/** The number of memories a search asks memroot for: `limit`, or 5 without one. */
export const SEARCH_LIMIT = { default: 5, min: 1, max: 20 };

/** The validated short form of memroot.search: { query, task?, paths?, limit, project? }. */
export function searchInput(input) {
  const { fail, text, paths } = checker("memroot.search", SEARCH_FORM, input);
  rejectUnknown(fail, input, ["query", "task", "paths", "limit", "project"], "retrieval_request");
  const search = { query: text("query", true), task: text("task", false), paths: paths(), limit: SEARCH_LIMIT.default, project: text("project", false) };
  if ("limit" in input) {
    const { limit } = input;
    if (!Number.isInteger(limit) || limit < SEARCH_LIMIT.min || limit > SEARCH_LIMIT.max) {
      fail('"limit" must be an integer from ' + SEARCH_LIMIT.min + " to " + SEARCH_LIMIT.max + ", not " + JSON.stringify(limit));
    }
    search.limit = limit;
  }
  // After the shape checks: the secret check, before anything is sent.
  checkSecrets(fail, [["query", search.query], ["task", search.task], ...pathFields(search.paths)]);
  return search;
}

const kindList = () => "The kinds: " + MEMROOT_KINDS.join(", ") + ' (and "decision" for architecture_decision).';
const scaleText = (name, lines) => (name === "importance" ? "Importance" : "Confidence") + " scale:\n" + lines.map(line => "- " + line).join("\n");

/** The validated "importance" or "confidence" of a save; values above the cap need user_asked. */
function scaleValue(fail, input, name, userAsked) {
  const { min, max, userMax } = RANGES[name];
  const scale = scaleText(name, name === "importance" ? IMPORTANCE_SCALE : CONFIDENCE_SCALE);
  const allowed = (name === "importance" ? "an integer" : "a number") + " from " + min + " to " + max + " (" + min + " to " + userMax.toFixed(name === "importance" ? 0 : 1) + ' with "user_asked": true)';
  if (!(name in input)) fail('"' + name + '" is required: ' + allowed, scale);
  const value = input[name];
  const typed = name === "importance" ? Number.isInteger(value) : typeof value === "number" && Number.isFinite(value);
  if (!typed || value < min || value > userMax) fail('"' + name + '" must be ' + allowed + ", not " + JSON.stringify(value), scale);
  if (value > max && !userAsked) fail('"' + name + '" above ' + max + ' needs "user_asked": true, which is only for a lesson the user explicitly asked to save; without it ' + name + " is " + allowed.replace(/ \(.*\)$/, ""), scale);
  return value;
}

/** The validated short form of memroot.save: { title, lesson, kind (memroot's name), importance, confidence, why?, paths?, project?, supersedes?, userAsked }. */
export function saveInput(input) {
  const { fail, text, paths } = checker("memroot.save", SAVE_FORM, input);
  rejectUnknown(fail, input, ["title", "lesson", "kind", "importance", "confidence", "why", "paths", "project", "supersedes", "user_asked"], "memory_request");
  const title = text("title", true);
  const lesson = text("lesson", true);
  if (!("kind" in input)) fail('"kind" is required', kindList());
  if (typeof input.kind !== "string" || !Object.hasOwn(KINDS, input.kind)) fail('"kind" must be one of memroot\'s kinds, not ' + JSON.stringify(input.kind), kindList());
  if ("user_asked" in input && typeof input.user_asked !== "boolean") fail('"user_asked" must be true or false, not ' + JSON.stringify(input.user_asked));
  const userAsked = input.user_asked === true;
  const supersedes = input.supersedes;
  if ("supersedes" in input && (typeof supersedes !== "string" || supersedes.length < 1 || supersedes.length > LIMITS.memoryId)) {
    fail('"supersedes" must be the memory_id of the memory this one replaces: a string of 1 to ' + LIMITS.memoryId + " characters");
  }
  const save = {
    title,
    lesson,
    kind: KINDS[input.kind],
    importance: scaleValue(fail, input, "importance", userAsked),
    confidence: scaleValue(fail, input, "confidence", userAsked),
    why: text("why", false),
    paths: paths(),
    project: text("project", false),
    supersedes,
    userAsked,
  };
  // After the shape checks above: the length limits, then the secret check, before anything is sent.
  checkLengths(fail, save);
  checkSecrets(fail, [["title", save.title], ["lesson", save.lesson], ["why", save.why], ...pathFields(save.paths)]);
  return save;
}

/** memory_retrieve's retrieval_request; `git` is gitContext() and `key` the repository key. */
export function retrievalRequest(search, git, key) {
  const request = { schema_version: 1, query: search.query };
  const context = {};
  // context.task is the caller's own sentence on its work; without one the request has none.
  if (search.task !== undefined) context.task = search.task;
  if (search.paths) context.paths = search.paths;
  if (Object.keys(context).length) request.context = context;
  if (git?.commit && key) {
    request.git_state = {
      repository_entity_id: key.slice(0, LIMITS.repositoryId),
      commit_oid: git.commit,
      changed_paths: git.changed.slice(0, LIMITS.changedPaths),
    };
  }
  request.budget = { max_items: search.limit ?? SEARCH_LIMIT.default };
  return request;
}

/** Entities naming the repository, its branch, HEAD commit and the given files. */
function gitEntities(git, key, files) {
  const entities = [{ ref: "repo", family: "code", subtype: "repository", name: key, identity: { normalized_remote_or_local_repository_identity: key } }];
  const inRepository = identity => ({ repository_entity_id: "repo", ...identity });
  if (git.branch) entities.push({ ref: "branch", family: "code", subtype: "branch", name: git.branch, identity: inRepository({ ref_name: git.branch }) });
  if (git.commit) entities.push({ ref: "commit", family: "code", subtype: "commit", name: git.commit, identity: inRepository({ commit_oid: git.commit }) });
  for (const path of files.slice(0, LIMITS.entities - entities.length)) {
    entities.push({ ref: "f" + entities.length, family: "code", subtype: "file", name: path, identity: inRepository({ normalized_posix_path: path }) });
  }
  return entities;
}

/**
 * memory_create's memory_request: one memory with one assertion of the chosen importance and
 * confidence, and agent_initiated evidence, or user_attestation evidence when the user asked for the save.
 */
export function memoryRequest(save, git, key) {
  const evidence = (save.why ?? "Recorded by an agent during a task.") + (save.paths ? " Files: " + save.paths.join(", ") + "." : "");
  const request = {
    schema_version: 2,
    memory: { kind: save.kind, title: save.title, summary: save.lesson },
    // The form memroot documents as valid for every kind: has_property with a literal object.
    assertions: [{
      ref: "a1",
      assertion_type: "descriptive",
      predicate: "has_property",
      statement: save.lesson,
      subject: { context_entity: "project" },
      object: { literal: { type: "string", value: save.title }, qualifier: save.kind },
      confidence: save.confidence,
      importance: save.importance,
      git_applicability: { rule: "all_commits" },
      evidence_refs: ["e1"],
    }],
    // memory_create replaces the memory `supersedes` names with this one.
    memory_relations: save.supersedes === undefined ? [] : [{ type: "supersedes", target_memory_id: save.supersedes, evidence_refs: ["e1"] }],
    evidence: [{ ref: "e1", kind: save.userAsked ? "user_attestation" : "agent_initiated", locator_version: 1, locator: {}, summary: evidence }],
  };
  if (git && key) {
    const files = [...new Set([...(save.paths ?? []), ...git.changed.slice(0, LIMITS.changedPaths)])];
    request.entities = gitEntities(git, key, files);
  }
  return request;
}

/**
 * The idempotency_key of a save: derived from the project and the memory_request, so that a retry
 * of the same save after a network error stores no second memory.
 */
export function idempotencyKey(project, request) {
  return "t3-bridge-" + createHash("sha256").update(JSON.stringify([project, request])).digest("hex").slice(0, 48);
}
