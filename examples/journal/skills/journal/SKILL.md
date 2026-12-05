---
name: journal
description: Use when the user asks what happened in recent runs, recent turns or recent tasks in T3.
---

# Journal of recent runs

t3-bridge keeps a journal of every finished T3 turn: the time, the thread id and the outcome
(completed, failed, interrupted or cancelled).

When the user asks what happened in recent runs, run this in the shell:

```sh
t3-bridge call journal.show
```

To see more or fewer lines, pass a count: `t3-bridge call journal.show '{"lines": 50}'`.

Answer from what it printed. Each line is `time<TAB>thread id<TAB>outcome`, newest last.
If it prints that the journal is empty, say that no run has finished since the journal was enabled.
