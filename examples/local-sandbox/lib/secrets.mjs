// Secrets of this machine for single sandboxes. The store is $T3_BRIDGE_HOME/data/local-sandbox/secrets/ (0700): for each
// secret the file <name>.value and its description <name>.json, {name, delivery, bytes, stored} (0600). Nothing copies the
// folder into a sandbox, and no message here ever holds a value or repeats an input that could be one.
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { dataDir, ensureDir, exists, isObject, isText, now, readJson, writeAtomic } from "./common.mjs";
import { program, USER } from "./container.mjs";
import { docker } from "./engine.mjs";
import { accountIdentity, said } from "./setup.mjs";

const MOST = 20;
const MAX_BYTES = 64 * 1024;
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const VARIABLE = /^[A-Z_][A-Z0-9_]*$/;
/** The variables the plugin or T3 sets for a provider process: bin/sandbox-provider.mjs, sandbox/run.sh. */
const RESERVED = /^(PATH|HOME|T3_.*|T3CODE_.*)$/;
/** The sandbox's folder for its file of variables, which `env` secrets are lines of. */
const OWN_FOLDER = ".config/t3-sandbox";

const storeDir = home => join(dataDir(home), "secrets");
const valuePath = (name, home) => join(storeDir(home), name + ".value");
const descriptionPath = (name, home) => join(storeDir(home), name + ".json");

function checkName(name) {
  if (typeof name !== "string" || !NAME.test(name)) throw new Error("name must be 1 to 32 lower-case letters, digits and hyphens, and must not begin with a hyphen");
  return name;
}

/** `path`, relative to the sandbox user's home folder, in its plain form. */
function homePath(path) {
  const parts = typeof path === "string" ? path.split("/") : [];
  if (!isText(path) || isAbsolute(path) || /\p{Cc}/u.test(path) || parts.includes("..") || parts[0] === "~" || ["", "."].includes(parts.at(-1))) {
    throw new Error('path must be the path of a file relative to the home folder of the sandbox\'s user, such as .ssh/id_ed25519, without ".."');
  }
  const plain = parts.filter(part => part !== "" && part !== ".").join("/");
  if (plain === OWN_FOLDER || plain.startsWith(OWN_FOLDER + "/")) throw new Error("path must not lie below " + OWN_FOLDER + ", the plugin's own folder in a sandbox");
  return plain;
}

/** The one way of delivery the input of secret-add names: {env: NAME}, {path: "..."} or "github". */
function readDelivery({ env, path, github }) {
  if ([env, path, github].filter(way => way !== undefined).length !== 1) {
    throw new Error('local-sandbox.secret-add expects exactly one of "env": "<NAME>", "path": "<path below the home folder>" and "github": true');
  }
  if (path !== undefined) return { path: homePath(path) };
  if (github !== undefined) {
    if (github !== true) throw new Error("github must be true");
    return "github";
  }
  if (typeof env !== "string" || !VARIABLE.test(env)) throw new Error("env must be the name of a variable: upper-case letters, digits and underscores, not beginning with a digit");
  if (RESERVED.test(env)) throw new Error("env " + env + " is not allowed: PATH, HOME and the names that begin with T3_ or T3CODE_ belong to the plugin and T3");
  return { env };
}

/** The value in `file`, as it is stored; for a variable, without one trailing newline. */
function readValue(file, delivery) {
  if (!isText(file) || !isAbsolute(file)) throw new Error("file must be the absolute path of a file that holds the value");
  let value;
  try {
    const stat = statSync(file);
    if (!stat.isFile()) throw new Error("it is not a regular file");
    // One byte more: a trailing newline may still go.
    if (stat.size <= MAX_BYTES + 1) value = readFileSync(file);
  } catch (error) { throw new Error("file cannot be read: " + error.message); }
  if (value && !delivery.path) {
    if (value.at(-1) === 10) value = value.subarray(0, -1);
    if (/[\n\r\0]/.test(value.toString("latin1"))) throw new Error("The value in file must be one line: it is delivered as an environment variable");
    if (delivery === "github" && /\s/.test(value.toString("utf8"))) throw new Error("The value in file is not one word, as a GitHub token is");
  }
  if (!value || value.length > MAX_BYTES) throw new Error("The value in file is larger than 64 KiB");
  if (!value.length) throw new Error("The value in file is empty");
  return value;
}

const storedNames = home => {
  try { return readdirSync(storeDir(home)).filter(file => file.endsWith(".json")).map(file => file.slice(0, -5)).filter(name => NAME.test(name)).sort(); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
};

/** local-sandbox.secret-add: stores the value of a file under a name, in place of an earlier one of that name. */
export function addSecret(input, home) {
  if (!isObject(input)) throw new Error('local-sandbox.secret-add expects {"name", "file"} and one way of delivery');
  const name = checkName(input.name);
  const delivery = readDelivery(input);
  const value = readValue(input.file, delivery);
  const names = storedNames(home);
  if (!names.includes(name) && names.length >= MOST) throw new Error("There are already " + MOST + " secrets, the most that are stored; remove one first (local-sandbox.secret-remove)");
  ensureDir(storeDir(home));
  writeAtomic(valuePath(name, home), value);
  writeAtomic(descriptionPath(name, home), JSON.stringify({ name, delivery, bytes: value.length, stored: now() }) + "\n");
  return { name, delivery, bytes: value.length };
}

/** local-sandbox.secrets: the descriptions of the stored secrets, by name. */
export function listSecrets(home) {
  return storedNames(home).map(name => {
    const { delivery, bytes, stored } = readJson(descriptionPath(name, home));
    return { name, delivery, bytes, stored };
  });
}

/** local-sandbox.secret-remove: deletes a secret from the store; a sandbox that has it keeps its copy. */
export function removeSecret(input, home) {
  const name = checkName(input?.name);
  if (!exists(descriptionPath(name, home))) throw new Error("The secret " + name + " is not stored");
  for (const path of [descriptionPath(name, home), valuePath(name, home)]) rmSync(path, { force: true });
  return { name, removed: true };
}

/** The variable a delivery sets in a sandbox; undefined for a file. */
const variable = delivery => delivery === "github" ? "GH_TOKEN" : delivery.env;
/** The one place in a sandbox a delivery fills, as the messages name it. */
const place = delivery => delivery.path ? "path " + delivery.path : "variable " + variable(delivery);

/**
 * The stored secrets that `start` was asked for, as {name, delivery, variable, value}, in the given order. Throws when one is not
 * stored or two would fill the same place.
 */
export function namedSecrets(names = [], home) {
  if (!Array.isArray(names) || !names.every(name => typeof name === "string" && NAME.test(name))) throw new Error("secrets must be a list of names of stored secrets (local-sandbox.secrets lists them)");
  const taken = new Map();
  return names.map(name => {
    if (!exists(descriptionPath(name, home))) throw new Error("The secret " + name + " is not stored (local-sandbox.secrets lists the stored ones); no sandbox was started");
    const { delivery } = readJson(descriptionPath(name, home)), where = place(delivery), other = taken.get(where);
    if (other === name) throw new Error("The secret " + name + " is named twice; no sandbox was started");
    if (other) throw new Error("The secrets " + other + " and " + name + " are both delivered to the " + where + ", so a sandbox can have only one of them; no sandbox was started");
    taken.set(where, name);
    return { name, delivery, variable: variable(delivery), value: readFileSync(valuePath(name, home)) };
  });
}

/**
 * Puts `secrets` (namedSecrets) into `container`, as the sandbox's user. A value goes there on the standard input of
 * `docker exec` only. An error names the secret. The Git setup comes last, on top of what a file among them brings.
 */
export function deliverSecrets(container, secrets) {
  /** Runs `words` in the container for `secret`; returns the result, which has exit status 0 or one of `accepted`. */
  const run = ({ name, value }, words, { input, accepted = [] } = {}) => {
    const result = docker(["exec", ...(input === undefined ? [] : ["-i"]), "-u", USER, container, ...words], { input });
    if (result.status === 0 || accepted.includes(result.status)) return result;
    const message = said(result, [value.toString("utf8").trim()].filter(Boolean));
    throw new Error("Putting the secret " + name + " into the sandbox failed" + (result.status === null ? " (no answer in time)" : " with exit status " + result.status) + (message ? ": " + message : ""));
  };
  for (const secret of secrets) {
    const target = secret.variable ? ["env", secret.variable] : ["path", secret.delivery.path];
    run(secret, ["node", "-e", program("secret.cjs"), ...target], { input: secret.value });
  }
  const github = secrets.find(secret => secret.delivery === "github");
  if (github) setUpGit((words, options) => run(github, words, options));
}

/**
 * Makes `git` in the sandbox ask `gh`, which reads GH_TOKEN, for its login to github.com, and gives Git the name and
 * e-mail of the token's account where the sandbox has none, as local-sandbox.setup does it for the template.
 */
function setUpGit(run) {
  /** As the wrapper starts the provider in a sandbox: with the variables of its file, so `gh` finds the token there. */
  const gh = (...words) => run(["sh", "-c", program("run.sh"), "t3-secret", "secret", "", "gh", ...words]).stdout;
  gh("auth", "setup-git");
  // Exit status 1: the key is not set.
  const missing = ["name", "email"].filter(key => run(["git", "config", "--get", "user." + key], { accepted: [1] }).stdout.trim() === "");
  if (!missing.length) return;
  const account = accountIdentity(gh("api", "user"));
  for (const key of missing) run(["git", "config", "--global", "user." + key, account[key]]);
}
