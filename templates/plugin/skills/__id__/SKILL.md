---
name: {{id}}
description: Use when the user asks the {{id}} plugin to greet someone. Runs the {{id}}.hello command of t3-bridge.
---

# {{id}}

When the user asks the {{id}} plugin to greet someone, run this shell command and answer with its output:

```sh
t3-bridge call {{id}}.hello '{"name": "<the name to greet>"}'
```

If the command fails, tell the user what it printed.
