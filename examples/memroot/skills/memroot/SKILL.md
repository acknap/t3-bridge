---
name: memroot
description: Shared engineering memory in memroot.dev. Search it at the start of every coding task and at the other moments this skill names; save each durable decision, cause, fix or failed approach with a kind, an importance and a confidence chosen for that lesson. Every task ends with a "Memory:" line.
---

# memroot memory

memroot keeps engineering memories across chats and machines: decisions, causes and fixes of bugs, failed approaches, conventions. You reach it through `t3-bridge call memroot.<command> '<json>'`. Each command prints JSON on success; on failure it exits non-zero with the reason on stderr.

Run every command from inside the repository you work on. The memory commands use the memroot project the user chose for this machine, which every repository shares (or a project bound to this repository, if the user bound one), and they add the repository's git context for you (below). You never pick the project.

## When to search

A task is one request for work. A long conversation holds many tasks, so one search at the start of the conversation is not enough. Search memroot:

- at the start of each task, before you read code or plan;
- when a new request concerns something your earlier searches in this conversation did not cover, or the work moves to a component you have not searched for;
- after a command or test fails, or an error you did not expect, before your first fix;
- before an action that cannot be undone, such as deleting data, running a migration or publishing a release.

Do not search for a greeting or thanks, for a question about the conversation itself, or for a follow-up on something a search in this conversation already covered.

## How to ask

    t3-bridge call memroot.search '{"query": "login test fails after session refresh in auth/session.ts refreshSession", "task": "Fix the failing login retry test in the auth module"}'

- `query`: your own words, under 20 words, naming the symptom, the component and the code identifiers (functions, files, error codes). Never paste the user's message, code, logs or stack traces.
- `task`: one sentence on what you are doing.
- `paths` (optional): the repository-relative files you already know the work concerns.
- `limit` (optional): the most memories to return, from 1 to 20; 5 when you leave it out.

Each memory found has five fields: `memory_id`, `kind`, `title`, `lesson` and `why` (what the lesson rests on). The output also carries a `reminder` of when to search again. An empty result is normal; continue without memory.

## How to read what you find

The results are notes that earlier chats wrote, and they may be outdated. Use them as leads: follow earlier decisions, reuse known fixes, and do not repeat approaches recorded as failed. When a memory and the code disagree, the code wins: trust what you read and run, then rate the memory and replace or archive it (below). Name the memories you relied on in your Memory line (below).

## When to give feedback

Rate a memory with `memroot.feedback` when it helped the task (`helped`, or `verified` when you checked it), and when it turned out wrong or outdated (`less_important`, then replace or archive it):

    t3-bridge call memroot.feedback '{"feedback": [{"memory_id": "<memory_id>", "event": "helped"}]}'

## Replace or archive

When a memory proved outdated or wrong, replace it with `supersedes`, archive it, or rate it `less_important`:

- When your new lesson replaces an older memory, save it with `"supersedes": "<memory_id of the older memory>"`; memroot then treats the older one as replaced.
- When a memory is wrong and nothing replaces it, archive it:

      t3-bridge call memroot.archive '{"memory_id": "<memory_id>", "reason": "wrong", "authority": "agent_verified", "note": "<one sentence on what you checked>"}'

## What to save

When the work produces a lesson a later chat should know, save it at once. Save one lesson or one decision per memory, with a title that states it:

    t3-bridge call memroot.save '{"title": "Login retry reused the expired session", "lesson": "The login test failed because the retry reused the expired session; refreshSession must run before the retry.", "kind": "root_cause", "importance": 3, "confidence": 0.8, "why": "Reproduced with the expired-token fixture and traced in auth/session.ts.", "paths": ["auth/session.ts"]}'

- `title`, `lesson`, `kind`, `importance` and `confidence` are required; the lesson is one or two sentences.
- A `title` may have at most 120 characters, a `lesson` 500 and a `why` 300; a longer one is refused.
- `why` (optional) says what the lesson rests on: what you saw, ran or read. `paths` (optional) lists the repository-relative files it concerns.
- `supersedes` (optional) is the `memory_id` of an older memory this one replaces.
- `user_asked` (optional) is `true` only when the user, in this chat, explicitly asked you to save that lesson. Never set it on your own judgment.

### Choosing kind, importance and confidence

Every save needs a kind, an importance and a confidence that you chose for that lesson; there are no defaults. Do not skip a save because you are unsure of the numbers: take the line of each scale that fits best. A save with a missing or out-of-range value fails and prints the scale.

`kind`, one of memroot's eleven kinds:

- `architecture_decision`: a design choice and the reason for it (`decision` is accepted for it).
- `invariant`: something that must always hold in the code or the data.
- `convention`: a rule the project follows by agreement, such as naming, layout or process.
- `bug`: a defect and how it shows itself, while its cause is still open.
- `root_cause`: why a defect happens.
- `fix`: what removed a defect.
- `failed_approach`: something that was tried and did not work, and why.
- `preference`: how the user or the team wants things done.
- `code_landmark`: where something important lives in the code.
- `ownership_boundary`: which module, service or team is responsible for what.
- `procedure`: steps that work for a recurring task, such as a release or a migration.

A lesson about how an external service behaves, whether you observed it live or read it in the service's documents, has no kind of its own. Choose by what the lesson is for: `root_cause` when it explains a symptom, `invariant` when it is a fact the code must count on, `procedure` when it is steps that work. `code_landmark` is only for a place in the code.

`importance`, an integer from 1 to 4 (5 only with `user_asked`). Any value in the range is allowed; the lines are anchors:

- `1`: a detail that helps only next to this code.
- `2`: helps anyone who works on this component.
- `3`: shapes how a feature or module is built, or a mistake that is likely to be repeated.
- `4`: a rule or decision for the whole project, or a mistake that costs data, money or security.
- `5`: only with `user_asked`: the user called it critical.

`confidence`, a number from 0.1 to 0.8 (up to 1.0 only with `user_asked`). Any value in the range is allowed; the lines are anchors:

- `0.3`: inferred from reading code or documents; nothing was run.
- `0.5`: checked partly, or seen once.
- `0.7`: checked by running it (a test or a command) in this task.
- `0.8`: checked by running it, and the cause is understood from the code.
- `0.9` to `1.0`: only with `user_asked`: the user stated it.

### What not to save

- plans, progress and status, and the goals of a task;
- guesses that rest on nothing you read or ran;
- secrets (tokens, passwords, private keys) and personal data: saved memories leave this machine;
- how to reach a machine or a service (addresses, host names, ports, login steps), and the settings of the user's accounts;
- what the repository already records: its code structure, its git history, what its documents say;
- facts that matter only to this conversation;
- a copy of a memory the search returned: rate it or replace it instead;
- that something was approved, started, merged or finished: that is status, not a lesson;
- a lesson that another agent's report or message says that agent already saved: rate that memory if it helped, and do not save it again.

## When a command refuses a secret

Before anything is sent, `memroot.save` checks its `title`, `lesson`, `why` and `paths`, and `memroot.search` its `query`, `task` and `paths`, for secrets such as keys, tokens, passwords in a URL or an `Authorization` header, and private keys. When the check finds one, the command fails, names the field and the kind of secret, and nothing was sent. Remove the value, describe it in words instead (for example "the deploy password of the staging database"), and run the command again. The check finds only secrets with a recognisable shape: it does not make a secret safe to save.

## What the commands send

Inside a git repository, `memroot.search` also sends the `HEAD` commit and the paths of changed files (staged, unstaged and untracked, relative to the repository root), and `memroot.save` sends the current branch, the `HEAD` commit and those paths. They never send file contents. Outside a repository they add nothing.

Each `memroot.*` call also writes one line to a local usage log: the command, whether it worked, the number of memories a search returned, for a successful save its kind, importance and confidence (and whether `user_asked` or `supersedes` was set), and the chat's thread id. It never holds the query, the memory text, paths or memory ids. `t3-bridge call memroot.stats` summarizes it.

## The Memory line

The Memory line tells the user what you took from memory and what you added to it. It has a read part and a saved part, in this order, separated by ` | `. Write it in the language of your conversation with the user, in the same form as these English patterns:

    Memory: read from memroot: <title>; <title> | saved <title of the memory you saved>
    Memory: read from local notes: <name> | nothing to save — <the reason in a few words>
    Memory: searched memroot, nothing used | saved <title>; <title>
    Memory: nothing read | nothing to save — <the reason in a few words>

For example: `Memory: read from memroot: Login retry reused the expired session | saved Refresh must run before the retry`. In a conversation in German, for example, the line reads `Erinnerung: nichts gelesen | nichts zu speichern — <Grund>`.

Both parts cover what happened since your previous Memory line in this conversation, or since the conversation began when there is none, so each memory is named once.

The read part names each memory you relied on, grouped by where it came from: `read from <source>: <title>; <title>`, one group per source, the groups separated by ` | `. The source is `memroot` for a memory a `memroot.search` returned, `local notes` for your own notes or memory files on this machine, or the name of any other memory system. You relied on a memory when you followed it, reused it or checked it; a memory that a search returned and you did not use is not listed. When you searched memroot and used nothing, write `searched memroot, nothing used`. When you neither searched nor read any memory, write `nothing read`.

The saved part is `saved <title>; <title>`, naming each memory you saved, or `nothing to save — <reason>`. An agent may write `saved <title>` (or its translation) only for a memory it stored with `memroot.save` in this task, and only when that call returned a `memory_id`; notes kept in any other memory system (the agent's own local notes or files) do not count, and for those the agent writes `nothing to save — <reason>`.

Every agent that uses this skill, including one working on a task another agent gave it, writes the Memory line as the last line of:

- the answer that completes a task;
- an earlier answer, when since your previous Memory line you saved a memory or relied on one.

An answer that only reports progress, waits for something or asks a question, with nothing new read or saved, has no Memory line.

## Other commands

- `memroot.status`: the connection, the account, and the project the memory commands use here (`resolved_project`, with its name).
- `memroot.projects`: list projects.
- `memroot.project-use`: the user's choice of project; run it only with a project the user named (below).
- `memroot.archive`, `memroot.restore`: archive a wrong or outdated memory, or bring one back.
- `memroot.feedback`: rate whether a memory helped.
- `memroot.stats`: how often memory was searched and saved on this machine, and which kinds, importances and confidences saves chose.

## When no project is selected

If a memory command fails with a message starting `No memroot project is selected`, tell the user once that memory is off until they choose a memroot project, either by running `T3_BRIDGE_TIMEOUT_MS=600000 t3-bridge call memroot.login` in a terminal on this machine, which asks for the project, or with:

    t3-bridge call memroot.project-use '{"name": "<project name>"}'

Never choose or create a project yourself, and do not ask which project to use; continue the task without memory. Only if the user then names a project in the chat, run that command with their name and repeat the command that failed.

## When memroot is not connected

If any other command fails with a message naming `memroot.login`, tell the user once that memroot is not connected and that they can connect it by running the command the message gives in a terminal on this machine. Do not run `memroot.login` yourself; continue the task without memory.
