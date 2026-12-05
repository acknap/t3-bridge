# journal — example t3-bridge plugin

Keeps a journal of every finished T3 run, and teaches the agent to read it back.
It needs no account, key or network access.

| Part | Where | What it does |
|---|---|---|
| Hook `run.finished` | `bin/journal.mjs` | Appends `time, thread id, outcome` to `journal.tsv` in the plugin's data folder. |
| Command `journal.show` | `bin/journal.mjs` | Prints the latest lines (`{"limit": 20}` by default). |
| Skill `journal` (activation `auto`) | `skills/journal/SKILL.md` | When you ask "what happened in recent runs?", the agent runs `t3-bridge call journal.show` and answers from it. |

```sh
t3-bridge enable journal          # the bundled example, or a path to this folder
t3-bridge connect                 # once: lets t3-bridge receive T3 events
t3-bridge serve                   # keep running: delivers run.finished to the hook
t3-bridge call journal.show       # what the agent runs
t3-bridge disable journal         # removes the skill again
```

One executable serves both the command and the hook: it looks at `type` and `name` in the request.
