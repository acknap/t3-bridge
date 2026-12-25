// Changing the template: a container that is as closed as a sandbox (lib/container.mjs) and has no mount gets a copy of
// the template as its home folder, work is done in it, and the home folder, without its caches, becomes the template.
// When anything fails before that, the template stays as it was.
import { spawn } from "node:child_process";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { copyTemplate, pipe } from "./bootstrap.mjs";
import { bridgeHome, dataDir, ensureDir, exists, PLUGIN_ID, withLock } from "./common.mjs";
import { createArgs, HOME, USER } from "./container.mjs";
import { docker, dockerOk, dockerSpawn } from "./engine.mjs";
import { templateDir } from "./prereq.mjs";

const CONTAINER = "t3-sandbox-template";
/** Folders of the home that a CLI fills again by itself; a copy in every sandbox would only cost disk space. */
const CACHES = ["./.cache", "./.npm"];

/** Removes the container and a half-saved template. */
export function discard() {
  rmSync(templateDir() + ".new", { recursive: true, force: true });
  docker(["rm", "-f", "-v", CONTAINER]);
}

/** Runs `work(container)` in a template container and saves the template. Only one program at a time does so; `who` names it. */
export function changeTemplate(config, who, work) {
  return withLock(join(ensureDir(dataDir(bridgeHome())), "locks", "template"), who, 1000, async () => {
    const template = templateDir(), fresh = template + ".new", old = template + ".old";
    discard(); // What a run that was cut off left.
    try {
      dockerOk("Creating the template container", createArgs({ name: CONTAINER, label: "t3-bridge." + PLUGIN_ID + "-template=1", image: config.image, dns: config.dns, main: ["sleep", "infinity"] }));
      dockerOk("Starting the template container", ["start", CONTAINER]);
      if (exists(template)) await copyTemplate(CONTAINER, template);
      await work(CONTAINER);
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
      discard();
    }
  });
}
