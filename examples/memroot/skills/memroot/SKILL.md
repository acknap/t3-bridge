---
name: memroot
description: Shared engineering memory in memroot.dev. Use at the start of every coding task to search what earlier chats learned, and after a durable decision, fix or failed approach to save it.
---

# memroot memory

memroot keeps engineering memories across chats and machines: decisions, fixes, failed approaches and conventions. You reach it through `t3-bridge call memroot.<command> '<json>'`. Each command prints JSON on success; on failure it exits non-zero with the reason on stderr.

Run every command from inside the repository you work on: the memory commands use the memroot project bound to that repository.

## Before you start a task

Run a search with a short description of the task before you read code or plan:

    t3-bridge call memroot.search '{"retrieval_request": {"schema_version": 1, "query": "<one sentence of your own naming the symptom, component and code identifiers>", "context": {"task": "<the task in 5-15 words>"}}}'

Use what it returns: follow earlier decisions, reuse known fixes, and do not repeat approaches recorded as failed. Mention to the user which memories you relied on. If a memory turned out wrong or useful, rate it with `memroot.feedback`.

## After a durable decision, fix or failed approach

When the work produces something a later chat should know, save it: a decision and its reason, the cause and fix of a bug, an approach that failed and why, a project convention. Do not save routine progress, guesses, or anything secret (tokens, passwords, private keys, personal data): saved memories leave this machine.

Before your first save in a chat, read the format memroot expects:

    t3-bridge call memroot.schema

Then save one memory per fact, in that format, with an `idempotency_key` of 16 to 128 characters that is new for each memory:

    t3-bridge call memroot.save '{"idempotency_key": "<new key>", "memory_request": <the memory, in the format memroot.schema gave>}'

## Other commands

- `memroot.status`: the connection, the account, and the project the memory commands use here (`resolved_project`).
- `memroot.projects`, `memroot.project-create`: list or create projects.
- `memroot.project-use '{"project": "<project_id>"}'`: bind a project to the current repository. Memory commands fill in `project_id` when you give none.
- `memroot.archive`, `memroot.restore`: archive a wrong or outdated memory, or bring one back.
- `memroot.feedback`: rate whether a memory helped.

## When no project is selected

If a memory command fails with a message naming `memroot.project-use`, no project is bound to this repository. Ask the user which memroot project to use: show them the projects `memroot.projects` lists, and offer to create one named after the repository with `memroot.project-create`. Never choose or create a project without the user's answer. When they have answered, run in the repository:

    t3-bridge call memroot.project-use '{"project": "<project_id>"}'

Then repeat the command that failed. Until the user answers, continue the task without memory.

## When memroot is not connected

If a command fails with a message naming `memroot.login`, tell the user once that memroot is not connected and that they can connect it by running the command the message gives in a terminal on this machine. Do not run `memroot.login` yourself; continue the task without memory.
