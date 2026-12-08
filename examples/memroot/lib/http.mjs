// HTTP requests with a deadline that stays inside the bridge's command timeout, and the
// error messages every command shares.

export const LOGIN_COMMAND = "T3_BRIDGE_TIMEOUT_MS=600000 t3-bridge call memroot.login";

/** The error for a missing or unusable login; its message names memroot.login. */
export function loginRequired(reason) {
  return new Error(reason + ". Connect memroot by running this in a terminal on this machine: " + LOGIN_COMMAND);
}

/** The bridge stops a command after T3_BRIDGE_TIMEOUT_MS (30 s by default); work must end before that. */
export function bridgeTimeoutMs() {
  const ms = Number(process.env.T3_BRIDGE_TIMEOUT_MS ?? 30000);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : 30000;
}

export function deadline() {
  return Date.now() + Math.max(bridgeTimeoutMs() - 2000, 1000);
}

/** fetch with a timeout of at most 15 s and never past `until`; network failures get a clear message. */
export async function send(url, init, until) {
  const left = Math.min(15000, until - Date.now());
  if (left <= 0) throw new Error("Timed out before contacting memroot at " + new URL(url).origin);
  try {
    return await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(left) });
  } catch (error) {
    const cause = error.name === "TimeoutError" ? "no answer within " + Math.round(left / 1000) + " s"
      : error.cause?.code ?? error.cause?.message ?? error.message;
    throw new Error("Could not reach memroot at " + new URL(url).origin + ": " + cause);
  }
}

/** The short reason in an error body, without echoing anything else the server sent. */
export async function reason(response) {
  let text = "";
  try { text = await response.text(); } catch {}
  try {
    const body = JSON.parse(text);
    const parts = [body.error, body.error_description, body.message].filter(part => typeof part === "string");
    if (parts.length) return parts.join(": ").slice(0, 300);
  } catch {}
  return "HTTP " + response.status;
}
