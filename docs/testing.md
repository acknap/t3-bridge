# Testing plugins

## 1. `t3-bridge plugin check`

```sh
t3-bridge plugin check ./my-plugin
```

It validates `plugin.json` and every `SKILL.md`, then runs each command and hook once with a sample request in a
throwaway t3-bridge folder (`T3_BRIDGE_CHECK=1` is set), so your real plugin data is never touched. It fails, naming
the field or file, when:

- a required field is missing or has the wrong form, or `apiVersion` is not supported;
- a declared file does not exist, points outside the plugin, or is not executable;
- an executable prints something other than one JSON response, exits non-zero, or times out.

An executable that answers `{"ok": false, …}` to the sample request still passes: the protocol was followed.
Run it in CI for every change.

## 2. Run an executable by hand

Executables are plain programs. Pipe a request in and read the response:

```sh
echo '{"apiVersion":1,"type":"hook","name":"run.finished","plugin":{"id":"my-plugin","dir":".","dataDir":"/tmp/my-plugin","config":{}},"event":{"threadId":"t1","outcome":"completed"}}' \
  | node bin/on-run-finished.mjs
```

## 3. Try it end to end without touching your setup

Point `HOME` and `T3_BRIDGE_HOME` at a temporary folder; skills then go to that folder instead of your agents:

```sh
export HOME=$(mktemp -d) T3_BRIDGE_HOME=$HOME/.t3-bridge
t3-bridge install
t3-bridge enable ./my-plugin
ls $HOME/.agents/skills
t3-bridge call my-plugin.do '{"x": 1}'
t3-bridge emit my-plugin.event '{"y": 2}'
t3-bridge disable my-plugin
```

## 4. Automated tests

Any test runner works, because the contract is JSON over stdin and stdout. With Node's built-in runner:

```js
// test/plugin.test.mjs — run with: node --test test/
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const call = (file, request) => {
  const result = spawnSync(process.execPath, [file], { input: JSON.stringify(request), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

test("hello greets by name", () => {
  const response = call("bin/hello.mjs", {
    apiVersion: 1, type: "command", name: "hello.hello", cwd: ".",
    plugin: { id: "hello", dir: ".", dataDir: "/tmp/hello", config: {} },
    input: { name: "Ada" },
  });
  assert.deepEqual(response, { ok: true, output: "Hello, Ada! (from the hello plugin)" });
});
```

For hooks on T3 events, call the hook the same way with the `event` from the [reference](reference.md#hooks-and-moments).

## 5. In a real chat

Enable the plugin, run `t3-bridge serve` if it has hooks on T3 events, and try a few requests in T3, including one
that should **not** trigger your skill. If an `auto` skill does not trigger, sharpen the `description` in its
`SKILL.md`; it is what agents read to decide. Hook failures are in `~/.t3-bridge/logs/hooks.log`.
