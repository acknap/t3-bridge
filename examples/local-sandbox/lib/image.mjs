// Builds the default image of the sandboxes from the plugin's image/ folder.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_IMAGE } from "./config.mjs";
import { dockerSpawn } from "./engine.mjs";

/** `stdout` is where the build's output goes: "inherit", or 2 for a command whose own output is its answer. */
export function buildImage(stdout) {
  const context = join(dirname(dirname(fileURLToPath(import.meta.url))), "image");
  return new Promise((resolve, reject) => {
    const child = dockerSpawn(["build", "--pull", "-t", DEFAULT_IMAGE, context], { stdio: ["ignore", stdout, "inherit"] });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve() : reject(new Error("Building the image " + DEFAULT_IMAGE + " failed with exit status " + code)));
  });
}

/** Builds the default image for a command that found it missing. */
export async function rebuildImage() {
  console.error("The image " + DEFAULT_IMAGE + " is missing. Building it; this takes a few minutes");
  await buildImage(2);
}
