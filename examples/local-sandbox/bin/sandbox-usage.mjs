#!/usr/bin/env node
// The usage source: t3-sandbox-usage.service runs it as the user who installed it. It serves the running sandboxes and
// the time left on their leases (lib/usage.mjs) at http://127.0.0.1:<usagePort>/usage, where T3 fetches them. It reads
// the plugin's files on every request, changes nothing, and prints one line for each request. `disable` may not use
// sudo to stop the service, so it ends by itself once the plugin's copy is gone.
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { setting, usageUrl } from "../lib/common.mjs";
import { readConfig } from "../lib/config.mjs";
import { usageResponse } from "../lib/usage.mjs";

const self = fileURLToPath(import.meta.url);

function fail(message) {
  console.error(message);
  process.exit(1);
}

let port;
try { port = readConfig().usagePort; }
catch (error) { fail(error.message); }
const url = usageUrl(port);
const { hostname, pathname } = new URL(url);

/** The answer to a request, as {status, headers, body}. */
function answer(method, path) {
  if (path !== pathname) return { status: 404 };
  if (method !== "GET") return { status: 405, headers: { allow: "GET" } };
  return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(usageResponse()) };
}

const server = createServer((request, response) => {
  const path = request.url.split("?")[0];
  const { status, headers, body } = answer(request.method, path);
  response.writeHead(status, headers).end(body);
  console.log(request.method + " " + path + " " + status);
});

function stop() {
  server.close(() => process.exit(0));
  server.closeAllConnections();
}

server.on("error", error => fail("The usage source cannot listen on " + hostname + ":" + port + ": " +
  (error.code === "EADDRINUSE" ? "another program uses this port. Set another usagePort in the local-sandbox config" : error.message)));
server.listen(port, hostname, () => console.log("Listening on " + url));
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, stop);
setInterval(() => { if (!existsSync(self)) stop(); }, setting("USAGE_WATCH", 60_000));
