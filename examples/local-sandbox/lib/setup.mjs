// local-sandbox.setup and local-sandbox.logins: a provider's command and login in the template, from the bridge's targets
// (providerCommands and providerSetup). The secrets come from files the caller names and go into the template container
// on standard input only: no argument, no output and no other file ever holds them.
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { COMMAND_NAME, isObject, isText } from "./common.mjs";
import { ENV_NAME } from "./config.mjs";
import { HOME, program, USER, WORKSPACE } from "./container.mjs";
import { docker } from "./engine.mjs";
import { rebuildImage } from "./image.mjs";
import { holdsCommand, requireHost, templateDir } from "./prereq.mjs";
import { changeTemplate } from "./template.mjs";

const MINUTE = 60_000;
const INPUT = 'local-sandbox.setup expects {"driver", "login", "secretFile"} and optionally "githubTokenFile", "gitName" and "gitEmail"';

const texts = value => isObject(value) && Object.values(value).every(text => typeof text === "string" && !text.includes("\n"));

function validLogin(login) {
  if (!isObject(login) || ![login.id, login.label, login.hint, login.check].every(isText) || !isObject(login.secret)) return false;
  const { env, stdin } = login.secret;
  if (env === undefined ? !isText(stdin) : stdin !== undefined || !ENV_NAME.test(env)) return false;
  const { env: further = {}, files = {}, url } = login;
  if (url !== undefined && !(isText(url) && url.startsWith("https://"))) return false;
  return texts(further) && Object.keys(further).every(name => ENV_NAME.test(name)) && isObject(files) &&
    Object.entries(files).every(([path, content]) => /^~\/(?!.*\.\.(\/|$))./.test(path) && (typeof content === "string" || isObject(content)));
}

/** The drivers that have setup data and a command: {driver: {command, install, logins}}. */
function drivers(targets) {
  const commands = isObject(targets?.providerCommands) ? targets.providerCommands : {};
  return Object.fromEntries(Object.entries(isObject(targets?.providerSetup) ? targets.providerSetup : {}).filter(([driver]) => Object.hasOwn(commands, driver)).map(([driver, entry]) => {
    const command = commands[driver];
    if (!COMMAND_NAME.test(command) || !isText(entry?.install) || !Array.isArray(entry.logins) || !entry.logins.length || !entry.logins.every(validLogin)) {
      throw new Error("The providerSetup entry of T3 driver " + driver + " in t3-bridge's targets is not valid");
    }
    return [driver, { command, install: entry.install, logins: entry.logins }];
  }));
}

export function listLogins(targets) {
  return Object.entries(drivers(targets)).map(([driver, { command, logins }]) => ({
    driver, command, inTemplate: holdsCommand(command), logins: logins.map(({ id, label, hint, url }) => ({ id, label, hint, url })),
  }));
}

/** The secret in the file `path`; an error names the input `key`, never the content. */
function readSecret(key, path) {
  if (!isText(path) || !isAbsolute(path)) throw new Error(key + " must be the absolute path of a file that holds the secret");
  let text;
  try { text = readFileSync(path, "utf8").trim(); }
  catch (error) { throw new Error(key + " cannot be read: " + error.message); }
  return checkSecret(key + " " + path, text);
}

export function checkSecret(what, text) {
  if (!text) throw new Error(what + " is empty");
  if (/[\s\p{Cc}]/u.test(text)) throw new Error(what + " does not hold exactly one word, as a token or key is");
  return text;
}

/** The input of local-sandbox.setup with its secrets read from their files. */
export function readInput(input) {
  if (!isObject(input) || ![input.driver, input.login, input.secretFile].every(isText)) throw new Error(INPUT);
  for (const key of ["gitName", "gitEmail"]) {
    if (input[key] !== undefined && (!isText(input[key]) || /\p{Cc}/u.test(input[key]))) throw new Error(key + " must be one line of text");
  }
  const { driver, login, secretFile, githubTokenFile, gitName, gitEmail } = input;
  return {
    driver, login, gitName, gitEmail, secret: readSecret("secretFile", secretFile),
    githubToken: githubTokenFile === undefined ? undefined : readSecret("githubTokenFile", githubTokenFile),
  };
}

/** What a tool printed, for an error message: without `secrets` and colours, and of a JSON answer only its message. */
export function said({ stdout, stderr }, secrets) {
  const lines = [stderr, stdout].map(text => {
    for (const secret of secrets) text = text.replaceAll(secret, "[secret]");
    return text.split("\n").map(line => {
      try {
        const { result, error } = JSON.parse(line);
        line = [result, error].find(isText) ?? line;
      } catch {}
      return line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trim();
    }).filter(Boolean).join(" / ").slice(-1200);
  });
  return lines.filter(Boolean).join(" / ");
}

/** The Git name and e-mail of a GitHub account, from what `gh api user` printed for it. */
export function accountIdentity(answer) {
  const account = JSON.parse(answer);
  return { name: account.name || account.login, email: account.email || account.id + "+" + account.login + "@users.noreply.github.com" };
}

/** The variable names in the template's file of variables. */
function templateVariables() {
  try { return readFileSync(templateDir() + "/.config/t3-sandbox/env", "utf8").split("\n").map(line => line.split("=")[0]).filter(Boolean); }
  catch { return []; }
}

/** What the user should know about logins that meet in the template: its variables reach every provider's command. */
function notes(driver, login, all) {
  const present = templateVariables(), { command, logins } = all[driver];
  const others = logins.map(item => item.secret.env).filter(name => name && name !== login.secret.env && present.includes(name));
  if (others.length) console.error("Note: the template also holds " + others.join(", ") + ", of another login of " + command + ". Where both could serve, " + command + " decides which one it uses.");
  for (const [other, entry] of Object.entries(all)) {
    if (other !== driver && holdsCommand(entry.command) && entry.logins.some(item => item.secret.env && item.secret.env === login.secret.env)) {
      console.error("Note: " + entry.command + " also reads " + login.secret.env + ", so it can use this login too.");
    }
  }
}

/** Does the setup that `input` (readInput) describes; `config` is the parsed plugin config. */
export async function setUp({ driver, login: id, secret, githubToken, gitName, gitEmail }, config, targets) {
  const all = drivers(targets);
  if (!Object.hasOwn(all, driver)) {
    const known = Object.keys(all);
    throw new Error("There is no setup data for T3 driver " + driver + (known.length ? "; there is for: " + known.join(", ") : " or any other: this t3-bridge has none, so update it"));
  }
  const { command, install, logins } = all[driver];
  const login = logins.find(item => item.id === id);
  if (!login) throw new Error("T3 driver " + driver + " has no login " + id + "; it has: " + logins.map(item => item.id).join(", "));
  if (requireHost(config.image)) await rebuildImage();

  const secrets = [secret, githubToken].filter(Boolean);
  const others = logins.filter(item => item !== login);
  const own = { ...(login.secret.env ? { [login.secret.env]: secret } : {}), ...login.env };
  const without = names => [...new Set(names)].filter(name => !Object.hasOwn(own, name));
  // A further variable of another login, such as one that selects the provider, would turn this login off.
  const remove = without(others.flatMap(item => Object.keys(item.env ?? {})));
  // The check must prove this login, so it does not see the secrets of the driver's other ones.
  const hidden = without(others.flatMap(item => item.secret.env ?? []));
  let version;

  await changeTemplate(config, "The setup", async container => {
    /** Runs a command of a step in the container; returns its standard output. */
    const run = (step, words, { input, minutes = 5, folder = HOME } = {}) => {
      const result = docker(["exec", ...(input === undefined ? [] : ["-i"]), "-u", USER, "-w", folder, container, ...words], { input, timeout: minutes * MINUTE });
      if (result.status === 0) return result.stdout;
      const tool = step === "check" || step === "login" ? command : step === "install" ? "the installation" : "gh or git";
      const message = said(result, secrets);
      throw new Error("The " + step + " step of the setup for T3 driver " + driver + " failed" + (result.status === null ? " (no answer in time)" : " with exit status " + result.status) +
        "; the template is unchanged" + (message ? ". " + tool + " says: " + message : ""));
    };
    const shell = line => ["bash", "-o", "pipefail", "-c", line];
    /** As the wrapper starts the provider in a sandbox: with the template's variables, except `hidden`. */
    const provider = words => ["sh", "-c", program("run.sh"), "t3-setup", "setup", hidden.join(" "), ...words];

    console.error("Installing " + command);
    run("install", shell(install), { minutes: 30 });
    version = run("install", provider([command, "--version"])).trim().split("\n")[0].trim();
    console.error("Installed " + command + ": " + version);

    if (login.secret.stdin) run("login", provider(shell(login.secret.stdin)), { input: secret + "\n" });
    if (Object.keys(own).length || remove.length || login.files) {
      run("login", ["node", "-e", program("store.cjs"), "store"], { input: JSON.stringify({ env: own, remove, files: login.files ?? {} }) });
    }

    if (githubToken) {
      run("GitHub login", ["gh", "auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--with-token"], { input: githubToken + "\n" });
      run("GitHub login", ["gh", "auth", "setup-git"]);
    }
    const identity = { name: gitName, email: gitEmail };
    if (githubToken && !(gitName && gitEmail)) {
      const account = accountIdentity(run("Git identity", ["gh", "api", "user"]));
      identity.name ??= account.name;
      identity.email ??= account.email;
    }
    for (const [key, value] of Object.entries(identity)) if (value) run("Git identity", ["git", "config", "--global", "user." + key, value]);

    console.error("Checking the login with a request to the provider");
    run("check", provider(shell(login.check)), { minutes: 10, folder: WORKSPACE });
  });
  notes(driver, login, all);
  return { driver, login: id, command, version, checked: true };
}
