# __ID__

A [t3-bridge](https://github.com/pogorelov17/t3-bridge) plugin.

| Part | File | What it does |
|---|---|---|
| Skill | `skills/__ID__/SKILL.md` | Tells the agent when to use the plugin. |
| Command | `bin/hello.mjs` | `t3-bridge call __ID__.hello '{"name":"Ada"}'` |
| Hook | `bin/on-run-finished.mjs` | Appends a line to `runs.log` in the plugin's data folder after each T3 run. |

```sh
t3-bridge plugin check .
t3-bridge enable .
```
