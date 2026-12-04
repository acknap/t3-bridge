# {{id}}

A t3-bridge plugin with one skill, one command and one hook.

- `plugin.json` — the manifest.
- `skills/{{id}}/SKILL.md` — the skill the agent loads.
- `bin/hello.mjs` — the command `{{id}}.hello`.
- `bin/on-run-finished.mjs` — the hook for the moment `run.finished`.

Check it, enable it, and try the command:

```sh
t3-bridge plugin check .
t3-bridge enable .
t3-bridge call {{id}}.hello '{"name": "Ada"}'
```
