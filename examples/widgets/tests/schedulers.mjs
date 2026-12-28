import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DOMParser } from "linkedom";

/** What every fake program starts with: it notes its arguments, and knows how the test wants it to behave. */
const common = `#!${process.execPath}
const { spawn, spawnSync } = require("node:child_process");
const { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { basename, join } = require("node:path");
const state = process.env.FAKE_STATE, mode = process.env.FAKE_MODE ?? "", args = process.argv.slice(2);
const note = entry => appendFileSync(join(state, "calls"), JSON.stringify(entry) + "\\n");
note([basename(process.argv[1]), ...args]);
const fail = (text, code = 1) => { console.error(text); process.exit(code); };
const text = xml => xml.replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
// The parts of a command line, as Windows divides it.
const parts = line => [...line.matchAll(/"([^"]*)"|(\\S+)/g)].map(match => match[1] ?? match[2]);
`;
const programs = {
  // Prints in the console's code page, not in UTF-8.
  whoami: `
if (args.join(" ").toLowerCase() !== "/user /fo csv /nh") fail("unknown");
process.stdout.write(Buffer.from('"' + process.env.FAKE_USER + '","S-1-5-21-1-2-3-1001"\\r\\n', "latin1"));`,
  // As on a computer in another language, for a user without administrator rights: every error has status 1 and a localized text.
  schtasks: `
const value = name => args[args.findIndex(arg => arg.toUpperCase() === name) + 1];
const file = join(state, "task-" + value("/TN") + ".xml");
const denied = () => fail("FEHLER: Zugriff verweigert");
if (mode === "refused") denied();
switch (args[0].toUpperCase()) {
  case "/CREATE": {
    if (existsSync(file) && !args.includes("/F")) fail("WARNUNG: Der Taskname ist bereits vorhanden.");
    const xml = readFileSync(value("/XML"));
    if (xml[0] !== 0xff || xml[1] !== 0xfe) fail("FEHLER: Das Task-XML ist falsch formatiert.");
    const [, user] = /<LogonTrigger>[^]*?<UserId>([^<]*)<[^]*?<\\/LogonTrigger>/.exec(xml.toString("utf16le")) ?? [];
    if (!["S-1-5-21-1-2-3-1001", process.env.FAKE_USER].includes(text(user ?? ""))) denied();
    writeFileSync(file, xml);
    break;
  }
  case "/QUERY": if (!existsSync(file)) fail("FEHLER: Das System kann die angegebene Datei nicht finden."); break;
  case "/DELETE": if (!args.includes("/F")) fail("asks"); rmSync(file); break;
  case "/RUN": {
    if (mode === "idle") break;
    const xml = readFileSync(file, "utf16le"), one = name => text(new RegExp("<" + name + ">([^<]*)<").exec(xml)[1]);
    // The scheduler returns at once and starts the program a little later; when held, as soon as the test lets go.
    spawn(process.execPath, ["-e", "const fs = require('node:fs'), { FAKE_STATE: state, FAKE_MODE: mode } = process.env; const start = () => { if (mode === 'held' && !fs.existsSync(state + '/go')) return setTimeout(start, 20); require('node:child_process').spawnSync(process.argv[1], process.argv.slice(2), { cwd: '/' }); fs.writeFileSync(state + '/ended-' + process.pid, ''); }; setTimeout(start, 100)",
      one("Command").replace(/\\.exe$/, ""), ...parts(one("Arguments"))], { detached: true, stdio: "ignore" }).unref();
    break;
  }
  default: fail("unknown");
}`,
  wscript: `
// Runs the launcher as Windows Script Host does: the options before it, then its file, then its arguments.
const at = args.findIndex(arg => !arg.startsWith("//")), given = args.slice(at + 1);
const shell = { Run(line, style, wait) {
  note(["run", style, wait]);
  const [program, ...rest] = parts(line);
  return spawnSync(program, rest, { cwd: "/", stdio: "ignore" }).status;
} };
const WScript = { Arguments: Object.assign(index => given[index], {}), CreateObject: name => { if (name !== "WScript.Shell") throw new Error(name); return shell; }, Quit: code => process.exit(code) };
Object.defineProperty(WScript.Arguments, "length", { value: given.length });
// A script is read as ANSI unless it has the mark of UTF-16.
const bytes = readFileSync(args[at]);
require("node:vm").runInNewContext(bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString("utf16le").slice(1) : bytes.toString("latin1"), { WScript });`,
  launchctl: `
const loaded = join(state, "loaded.plist"), run = () => {
  if (mode === "idle") return;
  const program = [.../<string>([^<]*)<\\/string>/g[Symbol.matchAll](/<key>ProgramArguments<\\/key>\\s*<array>([^]*?)<\\/array>/.exec(readFileSync(loaded, "utf8"))[1])].map(match => text(match[1]));
  spawnSync(program[0], program.slice(1), { cwd: "/", stdio: "ignore" });
};
const off = join(state, "disabled");
switch (args[0]) {
  case "enable": rmSync(off, { force: true }); break;
  case "bootout":
    if (args.length !== 2) fail("Usage: launchctl bootout", 64);
    writeFileSync(join(state, "file-at-bootout"), String(existsSync(join(process.env.HOME, "Library/LaunchAgents/t3-widgets.plist"))));
    if (!existsSync(loaded)) fail("Boot-out failed: 3: No such process", 3); rmSync(loaded); break;
  case "bootstrap":
    if (mode === "refused") fail("Bootstrap failed: 125: Domain does not support specified action", 125);
    if (existsSync(off)) fail("Bootstrap failed: 5: Input/output error", 5); // the user switched it off before
    if (existsSync(loaded)) fail("Bootstrap failed: 5: Input/output error", 5);
    // The former agent can still be on its way out.
    if (mode === "slow" && !existsSync(join(state, "tried"))) { writeFileSync(join(state, "tried"), ""); fail("Bootstrap failed: 5: Input/output error", 5); }
    writeFileSync(loaded, readFileSync(args[2]));
    if (/<key>RunAtLoad<\\/key>\\s*<true\\/>/.test(readFileSync(loaded, "utf8"))) run();
    break;
  case "kickstart": if (args.length !== 2) fail("a running job would be killed"); if (!existsSync(loaded)) fail("Could not find service", 113); run(); break;
  case "print": if (!existsSync(loaded)) fail("Could not find service", 113); break;
  default: fail("unknown");
}`,
};

/** Fake whoami, schtasks, wscript and launchctl, the only programs on the returned PATH. */
export function schedulers(root, mode, user = "place\\user") {
  const bin = join(root, "bin"), state = join(root, "state");
  for (const folder of [bin, state]) mkdirSync(folder, { recursive: true });
  for (const [name, body] of Object.entries(programs)) {
    writeFileSync(join(bin, name), common + body);
    chmodSync(join(bin, name), 0o755);
  }
  if (mode === "disabled") writeFileSync(join(state, "disabled"), "");
  const calls = () => existsSync(join(state, "calls")) ? readFileSync(join(state, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  return {
    calls,
    env: { PATH: bin, FAKE_STATE: state, FAKE_USER: user, ...mode && { FAKE_MODE: mode } },
    tasks: () => readdirSync(state).filter(name => name.startsWith("task-")),
    /** The registered task as a document, with the text of its elements by name. */
    task: () => {
      const bytes = readFileSync(join(state, "task-T3 Widgets.xml"));
      const xml = bytes.toString("utf16le");
      const document = new DOMParser().parseFromString(xml.slice(xml.indexOf("<Task")), "text/xml");
      return { bytes, xml, all: name => [...document.querySelectorAll(name)].map(({ textContent }) => textContent) };
    },
    /** Whether the launch agent's file was still there when the agent was last unloaded. */
    fileAtBootout: () => readFileSync(join(state, "file-at-bootout"), "utf8") === "true",
    letGo: () => writeFileSync(join(state, "go"), ""),
    /** Whether every program that the fake task scheduler started has ended. */
    quiet: () => readdirSync(state).filter(name => name.startsWith("ended-")).length === calls().filter(([, action]) => action === "/Run").length,
  };
}
