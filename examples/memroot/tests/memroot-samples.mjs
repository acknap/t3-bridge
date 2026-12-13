// Sample secrets and ordinary texts for the tests of the secret check. No sample secret is written
// out in this file: each is assembled at run time from a prefix and a tail drawn from a seeded
// generator, so the tests are repeatable and no committed file holds a secret-shaped string.

/** A repeatable generator of strings over `alphabet` (mulberry32). */
function generator(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return (alphabet, length) => Array.from({ length }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
}

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const DIGITS = "0123456789";
const ALNUM = UPPER + LOWER + DIGITS;
const BASE32 = UPPER + "234567";
const HEX = "0123456789abcdef";
const dashes = "-".repeat(5);
const b64url = value => Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * The sample secrets: { kind, value, text }, where `value` is the secret itself and `text` a
 * sentence or line that holds it. At least 12 kinds; the tests require each one to be refused.
 */
export function secretSamples() {
  const tail = generator(0x5eed);
  const samples = [];
  const add = (kind, value, text = value) => samples.push({ kind, value, text });

  add("cloud provider access key id", "AK" + "IA" + tail(BASE32, 16), null);
  add("source host personal access token", "gh" + "p_" + tail(ALNUM, 36), null);
  add("payment provider secret key", "sk" + "_live_" + tail(ALNUM, 24), null);
  add("second source host personal access token", "gl" + "pat-" + tail(ALNUM, 20), null);
  add("chat bot token", "xo" + "xb-" + tail(DIGITS, 12) + "-" + tail(DIGITS, 12) + "-" + tail(ALNUM, 24), null);
  add("package registry token", "np" + "m_" + tail(LOWER + DIGITS, 36), null);
  const jwt = b64url({ alg: "HS256", typ: "JWT" }) + "." + b64url({ sub: tail(DIGITS, 10), name: "Sample User", iat: 1700000000 }) + "." + tail(ALNUM + "_-", 43);
  add("JSON web token", jwt, null);
  const body = Array.from({ length: 4 }, () => tail(ALNUM + "+/", 64)).join("\n");
  const header = dashes + "BEGIN RSA PRIVATE" + " KEY" + dashes;
  add("private key block", header + "\n" + body + "\n" + dashes + "END RSA PRIVATE" + " KEY" + dashes, null);
  add("private key header line alone", dashes + "BEGIN OPENSSH PRIVATE" + " KEY" + dashes, null);
  const password = tail(ALNUM, 18);
  add("credentials in a URL", password, "postgres://deploy:" + password + "@db.internal.example:5432/app");
  const bearer = tail(ALNUM, 40);
  add("Authorization Bearer value", bearer, "Author" + "ization: Bearer " + bearer);
  const basic = Buffer.from("deploy:" + tail(ALNUM, 16)).toString("base64");
  add("Authorization Basic value", basic, "Author" + "ization: Basic " + basic);
  const assigned = tail(ALNUM + "!#%", 20);
  add("password assignment", assigned, "pass" + "word = \"" + assigned + "\"");
  const apiKey = tail(LOWER + DIGITS, 32);
  add("generic API key assignment", apiKey, "api" + "_key: " + apiKey);
  // A password with no user name before the colon, the usual form of a cache or broker URL.
  const emptyUser = tail(ALNUM, 18);
  add("credentials in a URL with an empty user name", emptyUser, "redis://:" + emptyUser + "@cache.example.com:6379/0");
  return samples.map(sample => ({ ...sample, text: sample.text ?? sample.value }));
}

/** Ordinary texts that hold no secret: the check must let each of them through. */
export function ordinaryTexts() {
  const tail = generator(0xc0ffee);
  const commit = tail(HEX, 40);
  const short = commit.slice(0, 7);
  const sha256 = tail(HEX, 64);
  const uuid = [8, 4, 4, 4, 12].map(length => tail(HEX, length)).join("-");
  return [
    "Fixed by commit " + commit + " on the main branch.",
    "Reverted " + short + " after the deploy failed.",
    "The base commit is " + commit + "; the fix builds on it.",
    "The SHA-256 of the release archive is " + sha256 + ".",
    "Request " + uuid + " appeared in the failing run.",
    "The memory id is a UUID such as " + uuid + ".",
    "examples/memroot/lib/requests.mjs",
    "src/auth/session.ts",
    "The test \"memroot: a save through the fake returns the memory_id\" failed after the refactor.",
    "Node threw ERR_MODULE_NOT_FOUND when lib/git.mjs was imported from a subfolder.",
    "memroot answered HTTP 401 with error invalid_token after the session expired.",
    "See https://github.com/gitleaks/gitleaks/blob/master/README.md for the rule format.",
    "The access token expires after an hour, so refresh it before the retry.",
    "Never commit a secret to the repository; keep it in the system keychain.",
    "The password prompt appears only on the first login.",
    "Rotate the API key every 90 days and record the date of the rotation.",
    "Use the key from the vault, not the one in the old notes.",
    "The idempotency key is derived from the project and the request, so a retry stores nothing twice.",
    "Bearer tokens travel in the Authorization header and are never logged.",
    "Basic authentication is disabled on the staging service.",
    "The token, the secret and the password are read from the environment at start-up.",
    "Run npm run test:examples under a time limit; it takes a few minutes.",
    "The request failed with status 503 and error code upstream_timeout.",
    "Cache key derivation changed in v2.3.1; old entries are ignored.",
    "The profile page is https://example.com:8443/users/@name and needs no login.",
    "Search the team with https://example.com:8443/search?q=@team before you ask.",
    "The health check answers on http://[2001:db8::1]:8080/health within a second.",
    "Start the server and open http://localhost:3000/api/@me to see the session.",
  ];
}
