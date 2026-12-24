import { requirePrerequisites } from "./prereq.mjs";
export async function start(input, config) {
  requirePrerequisites(config.image);
  throw new Error("start is not implemented yet");
}
