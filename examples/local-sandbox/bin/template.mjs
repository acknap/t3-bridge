#!/usr/bin/env node
// template.mjs: opens a shell in a template container, in which the owner logs in to the provider CLI and to gh. When
// the shell ends, the container's home folder, without its caches, becomes the template: every later sandbox starts with
// a copy of it as its home. With an input that is not a terminal, it runs the commands it reads from there, stops at the
// first one that fails, and then leaves the template as it was.
//
// The container is as closed as a sandbox (lib/container.mjs) and has no mount: the template is copied in and out.
import { spawn } from "node:child_process";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { copyTemplate, pipe } from "../lib/bootstrap.mjs";
import { bridgeHome, dataDir, ensureDir, exists, PLUGIN_ID, withLock } from "../lib/common.mjs";
import { join } from "node:path";
import { readConfig } from "../lib/config.mjs";
import { createArgs, HOME, USER } from "../lib/container.mjs";
import { docker, dockerOk, dockerSpawn } from "../lib/engine.mjs";
import { prerequisites, templateDir } from "../lib/prereq.mjs";

process.umask(0o077);
const CONTAINER = "t3-sandbox-template";
/** Folders of the home that a CLI fills again by itself; a copy in every sandbox would only cost disk space. */
const CACHES = ["./.cache", "./.npm"];

/** Runs the shell; resolves with its exit status. */
function shell(terminal) {
  const child = dockerSpawn(["exec", "-i", ...(terminal ? ["-t"] : []), "-u", USER, "-w", HOME, "-e", "TERM", CONTAINER, "bash", ...(terminal ? [] : ["-e"])],
    { stdio: "inherit", env: { ...process.env, TERM: process.env.TERM || "xterm" }, foreground: true });
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", code => resolve(code ?? 1));
  });
}

async function main() {
  const config = readConfig();
  const missing = prerequisites(config.image).find(item => !item.ok && item.name !== "Template");
  if (missing) throw new Error(missing.line);
  const template = templateDir(), fresh = template + ".new", old = template + ".old";
  const terminal = process.stdin.isTTY === true;
  docker(["rm", "-f", "-v", CONTAINER]); // What a run that was cut off left.
  try {
    dockerOk("Creating the template container", createArgs({ name: CONTAINER, label: "t3-bridge." + PLUGIN_ID + "-template=1", image: config.image, dns: config.dns, main: ["sleep", "infinity"] }));
    dockerOk("Starting the template container", ["start", CONTAINER]);
    if (exists(template)) await copyTemplate(CONTAINER, template);
    if (terminal) console.error("This is the template container. Install the provider's command, log in to it and to gh, then leave with exit.");
    const status = await shell(terminal);
    if (status !== 0 && !terminal) throw new Error("The commands ended with exit status " + status + "; the template is unchanged");
    rmSync(fresh, { recursive: true, force: true });
    mkdirSync(fresh);
    await pipe("Saving the template",
      dockerSpawn(["exec", "-u", USER, CONTAINER, "tar", "-C", HOME, "-cf", "-", ...CACHES.map(path => "--exclude=" + path), "."], { stdio: ["ignore", "pipe", "pipe"] }),
      spawn("tar", ["-C", fresh, "-xpf", "-"], { stdio: ["pipe", "ignore", "pipe"] }));
    rmSync(old, { recursive: true, force: true });
    if (exists(template)) renameSync(template, old);
    renameSync(fresh, template);
    rmSync(old, { recursive: true, force: true });
    console.error("Saved the template in " + template);
  } finally {
    rmSync(fresh, { recursive: true, force: true });
    docker(["rm", "-f", "-v", CONTAINER]);
  }
}

try {
  const home = ensureDir(dataDir(bridgeHome()));
  await withLock(join(home, "locks", "template"), "The template command", 1000, main);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
