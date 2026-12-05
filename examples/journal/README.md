# journal — example t3-bridge plugin

Keeps a journal of finished T3 turns, and lets the agent read it when you ask
"what happened in recent runs?". It needs no credentials.

| Part | What it does |
|---|---|
| hook `run.finished` | Appends `time⇥thread id⇥outcome` to `$T3_BRIDGE_HOME/data/journal/journal.tsv` |
| command `journal.show` | Prints the last 20 lines (`{"lines": N}` for another count) |
| skill `journal` (activation `auto`) | Tells the agent to run `t3-bridge call journal.show` when you ask about recent runs |

```sh
t3-bridge enable journal      # bundled example, or: t3-bridge enable ./examples/journal
t3-bridge serve               # delivers T3 events to the hook; keep it running
t3-bridge call journal.show
t3-bridge disable journal
```

Everything lives in one executable, `bin/journal.mjs`: it looks at `type` and `name` in the request
to tell the hook call from the command call.
