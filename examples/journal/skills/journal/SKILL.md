---
name: journal
description: Use when the user asks what happened in recent runs, recent turns, or recent agent work in T3. Reads the journal that the t3-bridge journal plugin keeps of every finished run.
---

# Run journal

When the user asks what happened in recent runs, run this shell command and answer from its output:

```sh
t3-bridge call journal.show
```

Each line is: time (UTC), thread id, outcome (`completed`, `failed`, `interrupted` or `cancelled`).
For more lines, pass a limit: `t3-bridge call journal.show '{"limit": 50}'`.
If the journal is empty, say so; do not guess what happened.
