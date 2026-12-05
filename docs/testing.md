# Testing plugins

## 1. `plugin check`

```sh
t3-bridge plugin check ./my-plugin
```

It validates `plugin.json` and every `SKILL.md`, checks cron expressions, and runs every command and hook once
with a sample request, in a throwaway t3-bridge home. It prints `ok: <dir>` or one `problem:` line per issue and
exits non-zero. Run it in your plugin's CI.

## 2. Call your executables directly

The protocol is plain JSON on stdin, so you can test without t3-bridge at all:

```sh
echo '{"apiVersion":1,"type":"command","name":"journal.show","plugin":{"id":"journal","dir":".","dataDir":"/tmp/j","config":{}},"input":{"lines":5}}' \
  | ./bin/journal.mjs
```

## 3. Fire hooks by hand

With the plugin enabled, any moment can be simulated with `emit`, which runs exactly the hooks `serve` would:

```sh
t3-bridge emit run.finished '{"threadId":"thread:test","outcome":"failed"}'
t3-bridge emit input.needed '{"threadId":"thread:test","kind":"approval"}'
```

`emit` prints one line per plugin (`ok` or `failed: …`) and exits non-zero if any hook failed.
Failures are also in `~/.t3-bridge/logs/hooks.log`.

## 4. Keep tests away from your real setup

Point both variables at a temporary folder and nothing in your real home is touched:

```sh
export HOME=$(mktemp -d) T3_BRIDGE_HOME=$HOME/.t3-bridge
t3-bridge install && t3-bridge enable ./my-plugin
```

## 5. Try it in a real chat

Enable the plugin, run `t3-bridge serve`, and open a **new** T3 chat: agents read skills when a chat starts.
For `auto` skills, ask something that matches the skill's description, and also something unrelated, to see that
the description is neither too broad nor too narrow.
