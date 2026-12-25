// The container of a sandbox: its names, how it is created, and commands run in it.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkId } from "./common.mjs";

/** The label that marks a sandbox's container (and any volume of it) with the sandbox's id. */
export const LABEL = "t3-bridge.local-sandbox";
export const NETWORK = "t3-sandbox";
export const SLICE = "t3-sandbox.slice";
/** What every image provides: the user the provider runs as, its home folder and a folder to work in. */
export const USER = "agent";
export const HOME = "/home/agent";
export const WORKSPACE = "/workspace";
/** Where the sandbox sees its relay's socket: the folder is its only mount. */
export const SOCKET_DIR = "/run/t3-sandbox";

export const containerName = id => "t3-sandbox-" + checkId(id);

/** The text of a program of the plugin's sandbox/ folder, which runs inside the sandbox. */
export const program = name => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "sandbox", name), "utf8");

/**
 * The arguments of `docker create` for a container of this plugin. Everything in it runs as an ordinary user without any
 * capability, in the sandboxes' slice and network. Its workspace, home and temporary files are in the container only;
 * `mount`, when given, is its single mount. `main` is its main process.
 */
export function createArgs({ name, label, image, dns, mount, main: [command, ...args] }) {
  return ["create", "--name", name, "--label", label, "--pull", "never", "--restart", "no", "--init",
    "--user", USER, "--workdir", WORKSPACE, "--env", "HOME=" + HOME,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--log-driver", "local", "--oom-score-adj", "500", "--cgroup-parent", SLICE,
    "--network", NETWORK, ...dns.flatMap(address => ["--dns", address]),
    "--sysctl", "net.ipv6.conf.all.disable_ipv6=1", "--sysctl", "net.ipv6.conf.default.disable_ipv6=1",
    ...(mount ? ["--mount", mount] : []), "--entrypoint", command, image, ...args];
}
