# Write your first plugin

In about ten minutes you build a plugin with a **skill**, a **command** and a **hook**, check it, try it locally,
and use it from a T3 chat. You need Node.js 24 and t3-bridge (`npm install -g github:pogorelov17/t3-bridge`).

## 1. Install t3-bridge

```sh
t3-bridge install
```

This creates `~/.t3-bridge` and nothing else. Set `T3_BRIDGE_HOME` to use another folder, for example to experiment
without touching your real setup.

## 2. Create the plugin

```sh
mkdir -p ~/t3-plugins && cd ~/t3-plugins
t3-bridge plugin new hello
cd hello
```

You get:

```
hello/
├── plugin.json                 what the plugin contains
├── README.md
├── skills/hello/SKILL.md       a skill: tells the agent when and how to use the plugin
└── bin/
    ├── hello.mjs               a command: t3-bridge call hello.hello
    └── on-run-finished.mjs     a hook: runs after every finished T3 run
```

`plugin.json` lists the parts:

```json
{
  "apiVersion": 1,
  "id": "hello",
  "version": "0.1.0",
  "description": "Describe what hello does in one sentence.",
  "skills": "skills",
  "activation": "auto",
  "commands": {
    "hello.hello": { "run": "bin/hello.mjs", "description": "Say hello. Input: {\"name\": \"...\"}" }
  },
  "hooks": {
    "run.finished": "bin/on-run-finished.mjs"
  }
}
```

## 3. Check it

```sh
t3-bridge plugin check .
```

```
  commands.hello.hello: ok
  hooks.run.finished: ok
OK: /home/you/t3-plugins/hello is a valid t3-bridge plugin.
```

`plugin check` validates `plugin.json` and the skills, then runs every executable once with a sample request in a
throwaway folder, so a mistake shows up here and not in a chat.

## 4. Run the command by hand

Every executable reads **one JSON request on stdin** and prints **one JSON response on stdout**. Open
`bin/hello.mjs`: it reads `request.input.name` and answers `{ "ok": true, "output": "Hello, …" }`.
You can call it without t3-bridge at all:

```sh
echo '{"apiVersion":1,"type":"command","name":"hello.hello","plugin":{"id":"hello","dir":".","dataDir":"/tmp","config":{}},"cwd":".","input":{"name":"Ada"}}' | node bin/hello.mjs
```

```json
{"ok":true,"output":"Hello, Ada! (from the hello plugin)"}
```

## 5. Enable it and call it through t3-bridge

```sh
t3-bridge enable .
t3-bridge call hello.hello '{"name": "Ada"}'
```

```
Hello, Ada! (from the hello plugin)
```

`enable` also copied `skills/hello` into each agent's skill folder (it prints where). That is how agents learn about
your plugin.

## 6. Add a custom event

Hooks can react to your own events. Create `bin/on-ping.mjs`:

```js
#!/usr/bin/env node
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const { event } = JSON.parse(raw);
console.error(`ping received: ${JSON.stringify(event)}`); // stderr is for diagnostics
console.log(JSON.stringify({ ok: true }));
```

Declare it in `plugin.json` under `hooks`:

```json
  "hooks": {
    "run.finished": "bin/on-run-finished.mjs",
    "hello.ping": "bin/on-ping.mjs"
  }
```

t3-bridge reads `plugin.json` on every call, so there is nothing to re-enable. Check, then send the event:

```sh
t3-bridge plugin check .
t3-bridge emit hello.ping '{"from": "me"}'
```

```
ok      hello
```

## 7. Use it from a T3 chat

Open a new chat in any T3 project and ask: *"Say hello to Ada with the hello plugin."*
The agent sees the `hello` skill (activation `auto`), runs `t3-bridge call hello.hello '{"name": "Ada"}'` in its
shell and shows the answer. Edit `skills/hello/SKILL.md` to change when and how the agent uses your plugin; the
`description` line decides when an agent loads the skill.

To receive T3 events (the `run.finished` hook), sign in once and keep `serve` running:

```sh
t3-bridge connect     # prints a link; open it where you use T3 and approve
t3-bridge serve
```

After each finished run, `on-run-finished.mjs` appends a line to `runs.log` in the plugin's data folder
(`~/.t3-bridge/data/hello/`).

## 8. Choose how the skill activates

| Activation | Effect | Try it |
|---|---|---|
| `auto` | The agent loads the skill when a request matches its description. | default |
| `always` | Also adds a short block to each agent's instruction file: the skill applies in every chat. Needs `"entrySkill"`. | `t3-bridge disable hello && t3-bridge enable . --activation always` |
| `manual` | Installs nothing. Only `t3-bridge run --plugin hello "<task>"` threads get the skill. | `t3-bridge disable hello && t3-bridge enable . --activation manual` |

`always` and `manual` need to know which skill comes first: add `"entrySkill": "hello",` to `plugin.json`
before trying them (t3-bridge tells you if it is missing). To limit the plugin to one project, add
`--project /path/to/project` when enabling.

## 9. Clean up

```sh
t3-bridge disable hello
```

Everything `enable` added is removed, byte for byte. Next: the [reference](reference.md) lists every field and moment,
and [testing](testing.md) shows how to test plugins automatically.
