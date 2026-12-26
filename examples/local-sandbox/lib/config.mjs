// The plugin's config: checked by `start`, and read from the bridge's config file by the programs a user runs directly.
import { isIP } from "node:net";
import { join } from "node:path";
import { bridgeHome, isObject, PLUGIN_ID, readJson } from "./common.mjs";

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const DEFAULT_IMAGE = "t3-sandbox:latest";

const problem = message => new Error("The local-sandbox config " + message);

/** The names in a string of words separated by commas or spaces, each once. */
function words(value, key, what) {
  if (typeof value !== "string") throw problem(key + " must be a string of " + what + " separated by commas or spaces");
  return [...new Set(value.split(/[\s,]+/).filter(Boolean))];
}

function seconds(config, key, fallback, least) {
  const value = config?.[key] ?? fallback;
  if (!Number.isSafeInteger(value) || value < least) throw problem(key + " must be a whole number of seconds, at least " + least);
  return value;
}

function port(config, key, fallback) {
  const value = config?.[key] ?? fallback;
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw problem(key + " must be a TCP port number");
  return value;
}

/** {image, t3Port, usagePort, passEnv, dns, lease: {leaseSeconds, renewBelowSeconds, maxLifetimeSeconds}} from the plugin config. */
export function parseConfig(config) {
  const image = config?.image ?? DEFAULT_IMAGE;
  if (typeof image !== "string" || !/^[A-Za-z0-9][\w./:@-]*$/.test(image)) throw problem("image must be the name of a Docker image");
  const t3Port = port(config, "t3Port", 3773);
  const usagePort = port(config, "usagePort", 37731);
  const passEnv = words(config?.passEnv ?? "", "passEnv", "environment variable names");
  const invalid = passEnv.find(name => !ENV_NAME.test(name));
  if (invalid !== undefined) throw problem("passEnv holds " + JSON.stringify(invalid) + ", which is not an environment variable name");
  const dns = words(config?.dns ?? "1.1.1.1,8.8.8.8", "dns", "IP addresses");
  const wrong = dns.find(address => isIP(address) !== 4);
  if (wrong !== undefined || !dns.length) throw problem("dns must name at least one IPv4 address" + (wrong === undefined ? "" : "; " + JSON.stringify(wrong) + " is none"));
  return {
    image, t3Port, usagePort, passEnv, dns,
    lease: {
      leaseSeconds: seconds(config, "leaseSeconds", 3600, 1),
      renewBelowSeconds: seconds(config, "renewBelowSeconds", 900, 0),
      maxLifetimeSeconds: seconds(config, "maxLifetimeSeconds", 43200, 1),
    },
  };
}

/** The config as the bridge would send it: this plugin's entry of $T3_BRIDGE_HOME/config.json, over the defaults. */
export function readConfig(home = bridgeHome()) {
  let settings = {};
  try { settings = readJson(join(home, "config.json")); }
  catch (error) { if (error.code !== "ENOENT") throw new Error(join(home, "config.json") + " cannot be read: " + error.message); }
  const own = isObject(settings?.plugins) ? settings.plugins[PLUGIN_ID] : undefined;
  return parseConfig(isObject(own) ? own : {});
}
