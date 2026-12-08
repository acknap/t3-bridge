// The short forms of memroot.search and memroot.save, and the memroot inputs built from them:
// memory_retrieve's retrieval_request and memory_create's memory_request with its idempotency_key,
// in the shapes memroot's tools/list and memory_request_schema give (schema_version 2).
import { createHash } from "node:crypto";

export const SEARCH_FORM = '{"query": "<one sentence naming the symptom, component and code identifiers>", ' +
  '"paths": ["<repository-relative path>"] (optional), "project": "<project id>" (optional)}';
export const SAVE_FORM = '{"title": "<short title>", "lesson": "<the lesson in one or two sentences>", ' +
  '"kind": "decision" | "fix" | "failed_approach" | "convention" (optional, default "convention"), ' +
  '"why": "<what the lesson rests on>" (optional), "paths": ["<repository-relative path>"] (optional), "project": "<project id>" (optional)}';

/** The memroot kind of each short-form kind. memroot also accepts "decision" as an alias of architecture_decision. */
export const KINDS = { decision: "architecture_decision", fix: "fix", failed_approach: "failed_approach", convention: "convention" };

const LIMITS = { changedPaths: 100, entities: 128, repositoryId: 256 };

class InputError extends Error {
  code = "invalid_input";
}

function checker(command, form, input) {
  const fail = problem => {
    throw new InputError(problem + ". " + command + " takes only this form: " + form);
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

/** The validated short form of memroot.search: { query, paths?, project? }. */
export function searchInput(input) {
  const { fail, text, paths } = checker("memroot.search", SEARCH_FORM, input);
  rejectUnknown(fail, input, ["query", "paths", "project"], "retrieval_request");
  return { query: text("query", true), paths: paths(), project: text("project", false) };
}

/** The validated short form of memroot.save: { title, lesson, kind, why?, paths?, project? }. */
export function saveInput(input) {
  const { fail, text, paths } = checker("memroot.save", SAVE_FORM, input);
  rejectUnknown(fail, input, ["title", "lesson", "kind", "why", "paths", "project"], "memory_request");
  const kind = input.kind ?? "convention";
  if (!Object.hasOwn(KINDS, kind)) fail('"kind" must be one of ' + Object.keys(KINDS).join(", ") + ", not " + JSON.stringify(kind));
  return { title: text("title", true), lesson: text("lesson", true), kind, why: text("why", false), paths: paths(), project: text("project", false) };
}

/** memory_retrieve's retrieval_request; `git` is gitContext() and `key` the repository key. */
export function retrievalRequest(search, git, key) {
  const request = { schema_version: 1, query: search.query };
  const context = {};
  // retrieval_request has no field for the branch; context.task describes the caller's work.
  if (git?.branch) context.task = "Work on git branch " + git.branch + " of this repository";
  if (search.paths) context.paths = search.paths;
  if (Object.keys(context).length) request.context = context;
  if (git?.commit && key) {
    request.git_state = {
      repository_entity_id: key.slice(0, LIMITS.repositoryId),
      commit_oid: git.commit,
      changed_paths: git.changed.slice(0, LIMITS.changedPaths),
    };
  }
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

/** memory_create's memory_request: one memory with one assertion and agent_initiated evidence. */
export function memoryRequest(save, git, key) {
  const evidence = (save.why ?? "Recorded by an agent during a task.") + (save.paths ? " Files: " + save.paths.join(", ") + "." : "");
  const request = {
    schema_version: 2,
    memory: { kind: KINDS[save.kind], title: save.title, summary: save.lesson },
    // The form memroot documents as valid for every kind: has_property with a literal object.
    assertions: [{
      ref: "a1",
      assertion_type: "descriptive",
      predicate: "has_property",
      statement: save.lesson,
      subject: { context_entity: "project" },
      object: { literal: { type: "string", value: save.title }, qualifier: save.kind },
      confidence: 0.8,
      importance: 4,
      git_applicability: { rule: "all_commits" },
      evidence_refs: ["e1"],
    }],
    memory_relations: [],
    evidence: [{ ref: "e1", kind: "agent_initiated", locator_version: 1, locator: {}, summary: evidence }],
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
