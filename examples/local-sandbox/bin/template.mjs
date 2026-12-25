#!/usr/bin/env node
// template.mjs: the manual way to prepare the template. It opens a shell in a template container (lib/template.mjs), in
// which the owner logs in to the provider CLI and to gh. When the shell ends, the container's home folder becomes the
// template: every later sandbox starts with a copy of it as its home. With an input that is not a terminal, it runs the
// commands it reads from there, stops at the first one that fails, and then leaves the template as it was.
import { readConfig } from "../lib/config.mjs";
import { HOME, USER } from "../lib/container.mjs";
import { dockerSpawn } from "../lib/engine.mjs";
import { hostPrerequisites } from "../lib/prereq.mjs";
import { changeTemplate } from "../lib/template.mjs";

process.umask(0o077);

/** Runs the shell; resolves with its exit status. */
function shell(container, terminal) {
  const child = dockerSpawn(["exec", "-i", ...(terminal ? ["-t"] : []), "-u", USER, "-w", HOME, "-e", "TERM", container, "bash", ...(terminal ? [] : ["-e"])],
    { stdio: "inherit", env: { ...process.env, TERM: process.env.TERM || "xterm" }, foreground: true });
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", code => resolve(code ?? 1));
  });
}

try {
  const config = readConfig();
  const missing = hostPrerequisites(config.image).find(item => !item.ok);
  if (missing) throw new Error(missing.line);
  const terminal = process.stdin.isTTY === true;
  await changeTemplate(config, "The template command", async container => {
    if (terminal) console.error("This is the template container. Install the provider's command, log in to it and to gh, then leave with exit.");
    const status = await shell(container, terminal);
    if (status !== 0 && !terminal) throw new Error("The commands ended with exit status " + status + "; the template is unchanged");
  });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
