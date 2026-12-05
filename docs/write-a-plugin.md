# Write your first plugin

In about ten minutes you will build a plugin that the agent in any T3 chat can use, and that reacts when a T3 turn
finishes. You need Node.js 24 and t3-bridge (`npm install -g github:pogorelov17/t3-bridge`).

## 1. Install t3-bridge

```sh
t3-bridge install
```

This creates `~/.t3-bridge` and nothing else. T3 and your agents are untouched.

## 2. Create a plugin

```sh
t3-bridge plugin new greeter
```

You get a folder that already works:

```
greeter/
  plugin.json                 what the plugin contains
  skills/greeter/SKILL.md     tells the agent when and how to use the plugin
  bin/hello.mjs               a command
  bin/on-run-finished.mjs     a hook
```

## 3. Read `plugin.json`

```json
{
  "apiVersion": 1,
  "id": "greeter",
  "version": "0.1.0",
  "description": "Describe what greeter does in one sentence.",
  "skills": "skills",
  "activation": "auto",
  "commands": {
    "greeter.hello": { "run": "bin/hello.mjs", "description": "Say hello and show the input you received." }
  },
  "hooks": {
    "run.finished": "bin/on-run-finished.mjs"
  }
}
```

Every part except `apiVersion`, `id`, `version` and `description` is optional. A plugin can be only a skill,
only a hook, only a command, or any mix. There are no plugin "types".

## 4. Check it

```sh
t3-bridge plugin check greeter
```

`ok: greeter` means the manifest is valid and every executable answered a sample request correctly.
If something is wrong, the checker names the file and the problem.

## 5. Run the command yourself

```sh
t3-bridge enable ./greeter
t3-bridge call greeter.hello '{"name": "Ann"}'
```

It prints `Hello, Ann! (from plugin greeter)`. Open `bin/hello.mjs`: a command reads one JSON request from stdin
and prints one JSON response to stdout. That is the whole protocol:

```js
const request = JSON.parse(await stdin());            // { apiVersion, type, name, plugin, input }
console.log(JSON.stringify({ ok: true, output: "…" })); // or { ok: false, error: { message } }
```

Any language works: Python, Go, a shell script — anything executable with a `#!` line.

## 6. Let the agent use it

Because `activation` is `auto`, enabling the plugin copied `skills/greeter` into the folders agents read their
skills from. Open a **new** chat in any T3 project and ask: *"say hello to Ann through the greeter plugin"*.
The agent reads the skill, runs `t3-bridge call greeter.hello`, and answers with what it printed.

Edit `skills/greeter/SKILL.md` to change what the agent does. Its `description` decides when the agent picks the
skill, so write it as "Use when …".

## 7. React to T3

The hook `run.finished` runs every time a T3 turn ends. Start the event loop:

```sh
t3-bridge serve
```

Send any message in a T3 chat; when the turn ends, a line appears in `~/.t3-bridge/data/greeter/runs.log`.
To try a hook without T3, send the event yourself:

```sh
t3-bridge emit run.finished '{"threadId": "thread:test", "outcome": "completed"}'
```

## 8. Change it, then reload

After editing `plugin.json` or the skills, re-enable so t3-bridge copies the new version:

```sh
t3-bridge disable greeter && t3-bridge enable ./greeter
```

`disable` removes exactly what `enable` added — nothing else.

## Where to go next

- [Plugin reference](reference.md): every manifest field, activation modes, moments, schedules, the request format.
- [Testing plugins](testing.md): check, emit, and plain unit tests.
- [`examples/journal`](../examples/journal): one executable that is both a hook and a command.
