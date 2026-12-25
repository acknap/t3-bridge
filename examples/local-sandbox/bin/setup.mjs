#!/usr/bin/env -S node --single-threaded
// setup.mjs: the plugin's setup for a person at a terminal. It installs the host setup when that is missing, asks for a
// driver, a login, the secret and a GitHub token, saying first where to get each one, and then does what local-sandbox.setup does (lib/setup.mjs). The
// secrets stay in this process until they go into the template container.
// --single-threaded: see bin/local-sandbox.mjs.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { askBridge } from "../lib/bridge.mjs";
import { readConfig } from "../lib/config.mjs";
import { hostPrerequisites } from "../lib/prereq.mjs";
import { checkSecret, listLogins, setUp } from "../lib/setup.mjs";
import { discard } from "../lib/template.mjs";

process.umask(0o077);
const { stdin, stderr } = process;

let typed = "", wake = () => {};

/**
 * Asks `question` and returns the line typed. In raw mode the terminal itself echoes nothing, also of what is typed
 * ahead; this shows the characters unless `hidden`.
 */
async function ask(question, hidden = false) {
  stderr.write(question + ": ");
  let line = "";
  for (;;) {
    while (typed === "") await new Promise(resolve => { wake = resolve; });
    const [key] = typed;
    typed = typed.slice(key.length);
    if (key === "\x03" || (key === "\x04" && line === "")) { stderr.write("\r\n"); throw new Error("Stopped; nothing was changed in the template"); }
    if (key === "\r" || key === "\n") { stderr.write("\r\n"); return line.trim(); }
    if (key === "\x7f" || key === "\b") {
      if (line && !hidden) stderr.write("\b \b");
      line = line.slice(0, -1);
    } else if (key >= " ") {
      line += key;
      if (!hidden) stderr.write(key);
    }
  }
}

/** Asks for one of `rows`, {id, text}, by its number or id; a single one is not asked for. */
async function choose(question, rows) {
  if (rows.length === 1) return rows[0].id;
  stderr.write(rows.map((row, index) => index + 1 + ") " + row.text + "\r\n").join(""));
  for (;;) {
    const answer = await ask(question + " (1-" + rows.length + ")");
    const row = rows.find((row, index) => answer === row.id || answer === String(index + 1));
    if (row) return row.id;
  }
}

/** Asks for a secret, after the hint and the page of `source` that say where the user gets it. */
async function askSecret(source, question, optional = false) {
  if (source) stderr.write("\r\n" + [source.hint, source.url].filter(Boolean).join("\r\n") + "\r\n");
  for (;;) {
    const answer = await ask(question + " (not shown)", true);
    if (optional && !answer) return undefined;
    try { return checkSecret("The input", answer); }
    catch (error) { stderr.write(error.message + "\r\n"); }
  }
}

async function questions(list, githubToken) {
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  const onData = data => { typed += data; wake(); };
  stdin.on("data", onData);
  try {
    const driver = await choose("Driver", list.map(row => ({ id: row.driver, text: row.driver + " (" + row.command + (row.inTemplate ? ", in the template" : "") + ")" })));
    const { command, logins } = list.find(row => row.driver === driver);
    const login = await choose("Login of " + command, logins.map(row => ({ id: row.id, text: row.label })));
    const chosen = logins.find(row => row.id === login);
    const secret = await askSecret(chosen, chosen.label);
    return { driver, login, secret, githubToken: await askSecret(githubToken, "GitHub token for gh and git, or Enter for none", true) };
  } finally {
    stdin.setRawMode(false);
    stdin.off("data", onData);
    stdin.pause();
  }
}

try {
  if (!stdin.isTTY) throw new Error("setup.mjs asks for secrets and needs a terminal. Without one, use t3-bridge call local-sandbox.setup, which reads them from files");
  const config = readConfig();
  const missing = hostPrerequisites(config.image).find(item => !item.ok);
  if (missing?.name === "Docker") throw new Error(missing.line);
  if (missing?.name === "Host setup") {
    const { status } = spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), "host-setup.mjs"), "install"], { stdio: "inherit" });
    // `install` ends with status 0 once everything it installs is there.
    if (status !== 0) throw new Error("The host setup failed");
  }
  const { targets, githubToken } = askBridge();
  const list = listLogins(targets);
  if (!list.length) throw new Error("t3-bridge has no setup data (providerSetup in its targets); update t3-bridge");
  const answers = await questions(list, githubToken);
  // Ctrl-C from here on also ends the engine call that runs; without the handler the container with the secret would stay.
  process.on("SIGINT", () => { discard(); process.exit(130); });
  const result = await setUp(answers, config, targets);
  console.error(result.command + " is ready for sandboxes, and its login works. Run this command again for another driver or login.");
  process.exit(0);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
