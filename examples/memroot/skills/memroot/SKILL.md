---
name: memroot
description: Shared engineering memory in memroot.dev. Use at the start of every coding task to search what earlier chats learned, and after a durable decision, fix or failed approach to save it. Every task ends with a "Memory:" line.
---

# memroot memory

memroot keeps engineering memories across chats and machines: decisions, fixes, failed approaches and conventions. You reach it through `t3-bridge call memroot.<command> '<json>'`. Each command prints JSON on success; on failure it exits non-zero with the reason on stderr.

Run every command from inside the repository you work on. The memory commands use the memroot project the user chose for this machine, which every repository shares (or a project bound to this repository, if the user bound one), and they add the repository's git context for you (below). You never pick the project.

## Before you start a task

Search before you read code or plan, with one sentence of your own naming the symptom, the component and the code identifiers:

    t3-bridge call memroot.search '{"query": "login test fails after the session refresh in auth/session.ts"}'

Add `"paths": ["<repository-relative path>", ...]` when you already know the files involved. Use what the search returns: follow earlier decisions, reuse known fixes, and do not repeat approaches recorded as failed. Mention to the user which memories you relied on. An empty result is normal. If a memory turned out wrong or useful, rate it with `memroot.feedback`.

## After a durable decision, fix or failed approach

When the work produces something a later chat should know, save it at once, one memory per lesson:

    t3-bridge call memroot.save '{"title": "Refresh the session before retrying login", "lesson": "The login test failed because the retry reused the expired session; refresh it first.", "kind": "fix", "why": "Reproduced with the expired-token fixture and fixed in auth/session.ts.", "paths": ["auth/session.ts"]}'

- `title` and `lesson` are required; the lesson is one or two sentences.
- `kind` is `decision` (a choice and its reason), `fix` (the cause and fix of a bug), `failed_approach` (what did not work and why) or `convention` (a rule of the project); the default is `convention`.
- `why` says what the lesson rests on: what you saw, ran or read. `paths` lists the repository-relative files it concerns.

Save lessons, not progress: no plans, status, guesses or task goals. Never save secrets (tokens, passwords, private keys) or personal data: saved memories leave this machine.

## What the commands send

Inside a git repository, `memroot.search` and `memroot.save` also send the current branch, the `HEAD` commit and the paths of changed files (staged, unstaged and untracked, relative to the repository root). They never send file contents. Outside a repository they add nothing.

Each `memroot.*` call also writes one line to a local usage log (the command, whether it worked, the number of memories a search returned and the chat's thread id; never the query or the memory text). `t3-bridge call memroot.stats` summarizes it.

## End every task with a Memory line

Every agent that uses this skill ends every task, including a task given to it by another agent, with exactly one of these lines as the last line of its final answer:

    Memory: saved <title of the memory you saved>
    Memory: nothing to save — <the reason in a few words>

An agent may write `Memory: saved <title>` only for a memory it stored with `memroot.save` in this task, and only when that call returned a `memory_id`; notes kept in any other memory system (the agent's own local notes or files) do not count, and for those the agent writes `Memory: nothing to save — <reason>`.

When you saved several memories, name each title after `saved`, separated by `;`. When you write to the user in another language, you may translate the line, keeping its form.

## Other commands

- `memroot.status`: the connection, the account, and the project the memory commands use here (`resolved_project`, with its name).
- `memroot.projects`: list projects.
- `memroot.project-use`: the user's choice of project; run it only with a project the user named (below).
- `memroot.archive`, `memroot.restore`: archive a wrong or outdated memory, or bring one back.
- `memroot.feedback`: rate whether a memory helped.
- `memroot.stats`: how often memory was searched and saved on this machine.

## When no project is selected

If a memory command fails with a message starting `No memroot project is selected`, tell the user once that memory is off until they choose a memroot project, either by running `T3_BRIDGE_TIMEOUT_MS=600000 t3-bridge call memroot.login` in a terminal on this machine, which asks for the project, or with:

    t3-bridge call memroot.project-use '{"name": "<project name>"}'

Never choose or create a project yourself, and do not ask which project to use; continue the task without memory. Only if the user then names a project in the chat, run that command with their name and repeat the command that failed.

## When memroot is not connected

If any other command fails with a message naming `memroot.login`, tell the user once that memroot is not connected and that they can connect it by running the command the message gives in a terminal on this machine. Do not run `memroot.login` yourself; continue the task without memory.
