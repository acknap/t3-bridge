# memroot

## What it is

This plugin connects the agents in your T3 chats to [memroot.dev](https://memroot.dev), a hosted memory service for engineering work. Agents search memroot before they start a task and save what a later chat should know: decisions and their reasons, the causes and fixes of bugs, approaches that failed, project conventions. Memories live in your memroot account, so every chat, project and machine that is connected to the account shares them.

The plugin is also a reference example of a t3-bridge plugin that uses an external service protected by OAuth: it registers itself as an OAuth client, logs in with the authorization code flow and PKCE, refreshes its token, and talks to memroot's MCP server over HTTP. It uses only Node.js built-ins.

## Privacy

Everything an agent saves with `memroot.save` leaves this machine and is stored by memroot.dev, under memroot's own terms. Searches send their query text to memroot too. Inside a git repository, saves also send the repository's `origin` (host and path), the current branch, the `HEAD` commit and the names of changed files; searches send the same without the branch. Neither sends file contents ([Git context](#git-context)). Before anything is sent, both commands check their texts for secrets with a recognisable shape, such as keys, tokens and private keys, and refuse the command when they find one ([Secret check](#secret-check)). That check is best effort: it does not see personal data, addresses or host names, or a secret without a known shape, and beyond it the plugin's skill only tells agents never to save secrets or personal data. Do not enable the plugin for work whose details must not leave the machine.

The plugin keeps its login on this machine in `$T3_BRIDGE_HOME/data/memroot/` (by default `~/.t3-bridge/data/memroot/`), in files only your user can read. No command prints the access or refresh token.

## Enable it

You need t3-bridge installed and on the `PATH` of the shells your agents use (see the [main README](../../README.md)), and a memroot account. When the plugin ships with your t3-bridge, its name is enough:

    t3-bridge enable memroot

From a clone of this repository, enable it by path instead: `t3-bridge enable ./examples/memroot`.

The plugin is enabled as `always`: `enable` copies its skill into the agents' skill folders and adds a block to the agents' instruction files (both listed in `config/targets.default.json`) that tells every new chat to load the skill, and to load it again whenever the conversation has been compacted or continues from a summary. The skill tells the agent when to run `memroot.search`: at the start of each task, where a task is one request for work and a long conversation holds many; when a new request concerns something its earlier searches in the conversation did not cover, or the work moves to another component; after a command or test fails or an unexpected error, before the first fix; and before an action that cannot be undone. It also tells the agent how to judge what it finds, when to run `memroot.save` and with which values ([Search and save](#search-and-save)), and to report in a `Memory:` line which memories it read and which it saved ([The Memory line](#the-memory-line)). The block also carries the plugin's standing `instruction`, so these moments stay in front of the agent for the whole conversation, not only while the skill's text does:

    Search memroot again, not only at the start of a conversation: when a new request concerns something your earlier searches did not cover; after a command or test fails, before your first fix; before an action that cannot be undone. In your Memory line, name each memory you relied on and where it came from.

 `disable` removes the skill, the block and the plugin's copy; it keeps the login in `~/.t3-bridge/data/memroot/`. With `--activation auto` the agent decides by itself when memory is useful.

The plugin needs neither `t3-bridge auth` nor `t3-bridge serve`: it has no hooks.

## Log in

Log in once per machine, in a terminal on the machine where t3-bridge runs, not from a chat:

    T3_BRIDGE_TIMEOUT_MS=600000 t3-bridge call memroot.login

`T3_BRIDGE_TIMEOUT_MS=600000` gives you ten minutes; with the bridge's default of 30 seconds, the command usually ends before you have approved. The command prints an address. Open it in a browser, sign in to memroot and approve access to your memories (`memory.read memory.write`). Then:

- **The browser runs on the same computer.** The browser returns to a listener the command opened on `127.0.0.1`, and the login finishes by itself.
- **The browser runs on another computer**, for example when you reach this machine over SSH. After you approve, the browser shows a page that does not load, with an address starting `http://127.0.0.1:47613/callback?code=`. Copy that whole address from the browser's address bar, paste it into the terminal and press Enter.

After the sign-in, the command lists your memroot projects in the terminal and asks for the project every repository on this machine uses:

    Your memroot projects:
      1. my-project (current)
      2. another-project
    Every repository on this machine will use the project you choose here.
    Enter the number of a project, or the name of a new project to create, or press Enter to keep my-project:

Enter a number to select that project, or a name to create a project with that name (a name that already exists selects that project). Empty input keeps the current project when one is selected, and otherwise asks again. The choice becomes the global default ([Project](#project)), and the command ends with `{"loggedIn":true,...,"project":{"id":"...","name":"...","created":false}}`. Check it with `t3-bridge call memroot.status`. From then on every agent, in every repository, reads and writes that project without asking you.

The login renews itself: when the access token expires, the next command refreshes it. When memroot no longer accepts the refresh, or nobody has logged in, every command fails with a message that names `memroot.login`; run the command above again. Agents do not run `memroot.login` themselves; the skill tells them to point you to it and to continue without memory.

## Commands

Every command is `t3-bridge call memroot.<name> '<json>'` and prints its answer as JSON. `memroot.search` and `memroot.save` take short forms ([Search and save](#search-and-save)) and build memroot's own input from them. The other commands that talk to memroot pass their JSON input unchanged to one of memroot's tools and print that tool's answer; memroot defines that input, and the examples below use the field names memroot's tools take. When memroot rejects an input, the command fails with memroot's message. `project_id` is a project's UUID from `memroot.projects`; the memory commands fill it in from the selected project ([Project](#project)) when you leave it out. `idempotency_key` is a string of 16 to 128 characters that is new for each new project; repeat the same key only to retry the same request.

| Command | memroot tool | Example |
| --- | --- | --- |
| `memroot.login` | none (OAuth login) | `T3_BRIDGE_TIMEOUT_MS=600000 t3-bridge call memroot.login` |
| `memroot.logout` | none | `t3-bridge call memroot.logout` |
| `memroot.status` | `connection_status`, plus the resolved project and its name (from `projects_list`) | `t3-bridge call memroot.status` |
| `memroot.projects` | `projects_list` | `t3-bridge call memroot.projects` |
| `memroot.project-create` | `projects_create` | `t3-bridge call memroot.project-create '{"name": "my-service", "idempotency_key": "my-service-project-0001"}'` |
| `memroot.project-use` | `projects_list` and `projects_create` for a name; none for an id | `t3-bridge call memroot.project-use '{"name": "<project name>"}'` |
| `memroot.search` | `memory_retrieve` | `t3-bridge call memroot.search '{"query": "login test fails after session refresh", "task": "Fix the failing login retry test"}'` |
| `memroot.save` | `memory_create` | `t3-bridge call memroot.save '{"title": "Refresh the session before retrying login", "lesson": "The retry reused the expired session; refresh it first.", "kind": "fix", "importance": 2, "confidence": 0.7}'` |
| `memroot.schema` | `memory_request_schema` | `t3-bridge call memroot.schema` (memroot's full memory format, which `memroot.save` builds for you) |
| `memroot.archive` | `memory_archive` | `t3-bridge call memroot.archive '{"memory_id": "<memory_id>", "reason": "outdated", "authority": "user_request"}'` |
| `memroot.restore` | `memory_restore` | `t3-bridge call memroot.restore '{"memory_id": "<memory_id>", "archive_id": "<archive_id from memroot.archive>"}'` |
| `memroot.feedback` | `memory_feedback` | `t3-bridge call memroot.feedback '{"feedback": [{"memory_id": "<memory_id>", "event": "helped"}]}'` |
| `memroot.stats` | none (local usage log) | `t3-bridge call memroot.stats` |

memroot has no delete: an outdated or wrong memory is archived (`reason` is `wrong`, `outdated`, `duplicate`, `user_requested` or `sensitive`; `authority` is `user_request`, or `agent_verified` with a one-sentence `note`), and `memroot.restore` brings it back within 24 hours. `feedback` events are `helped`, `verified` and `less_important`.

### Search and save

`memroot.search` takes only:

    {"query": "<one sentence>", "task": "<one sentence>", "paths": ["<repository-relative path>"], "limit": 5, "project": "<project_id>"}

`query` is required: one sentence of your own, under 20 words, naming the symptom, the component and the code identifiers. `task` (optional) is one sentence on the work the agent is doing. `paths` (optional) are the files you know the task concerns. `limit` (optional) is the most memories to return, an integer from 1 to 20; without it the plugin asks for 5, and any other value is refused before any network call. `project` (optional) overrides the [selected project](#project). The plugin sends memroot a `retrieval_request` with `schema_version` 1, the query, `task` as `context.task`, the paths as `context.paths`, the [git context](#git-context), and `budget.max_items` set to the limit. Without `task` the request has no `context.task`.

The output is memroot's answer in a compact form. Its `pack` lists the memories found, and is empty when none is relevant; each memory is printed once, with exactly these fields: `memory_id`, `kind`, `title`, `lesson` and `why`. `lesson` is the memory's summary, followed by each of its assertion statements that differs from the summary; `why` is the distinct summaries of its evidence, one per line, without a text that `lesson` already holds. An answer without a `pack`, such as `{"status": "no_relevant_memories"}`, keeps its fields. Every output also carries a `reminder`:

    Search again after a command or test fails, when the work moves to another part of the code, and before an action that cannot be undone. Rate the memories you used with memroot.feedback.

`memroot.save` takes only:

    {"title": "<short title>", "lesson": "<one or two sentences>", "kind": "<kind>", "importance": 2, "confidence": 0.5,
     "why": "<what it rests on>", "paths": ["<repository-relative path>"], "project": "<project_id>",
     "supersedes": "<memory_id>", "user_asked": true}

| Field | Required | Values |
| --- | --- | --- |
| `title` | yes | a short title, at most 120 characters |
| `lesson` | yes | the lesson in one or two sentences, at most 500 characters |
| `kind` | yes | one of memroot's eleven kinds (below); `decision` is accepted and sent as `architecture_decision` |
| `importance` | yes | an integer from 1 to 4; 1 to 5 with `"user_asked": true` |
| `confidence` | yes | a number from 0.1 to 0.8; 0.1 to 1.0 with `"user_asked": true` |
| `why` | no | what the lesson rests on: what the agent saw, ran or read; at most 300 characters |
| `paths` | no | the repository-relative files the lesson concerns |
| `project` | no | overrides the [selected project](#project) |
| `supersedes` | no | the `memory_id` (1 to 256 characters) of an older memory this one replaces |
| `user_asked` | no | `true` or `false`; `true` only when the user, in this chat, explicitly asked to save that lesson |

`kind`, `importance` and `confidence` have no default: the agent chooses them for each lesson. The kinds, under memroot's own names:

| `kind` | For |
| --- | --- |
| `architecture_decision` | a design choice and the reason for it |
| `invariant` | something that must always hold in the code or the data |
| `convention` | a rule the project follows by agreement |
| `bug` | a defect and how it shows itself, while its cause is still open |
| `root_cause` | why a defect happens |
| `fix` | what removed a defect |
| `failed_approach` | something that was tried and did not work, and why |
| `preference` | how the user or the team wants things done |
| `code_landmark` | where something important lives in the code |
| `ownership_boundary` | which module, service or team is responsible for what |
| `procedure` | steps that work for a recurring task |

A lesson about how an external service behaves, observed live or read in the service's documents, has no kind of its own. The skill tells agents to choose by what the lesson is for: `root_cause` when it explains a symptom, `invariant` when it is a fact the code must count on, `procedure` when it is steps that work. `code_landmark` is only for a place in the code.

The skill tells agents to save one lesson or one decision per memory, with a title that states it, and to replace a memory that proved outdated or wrong with `supersedes`, archive it, or rate it `less_important`. It also tells them what not to save: plans, progress and status; guesses; secrets and personal data; how to reach a machine or a service (addresses, host names, ports, login steps) and the settings of the user's accounts; what the repository already records; facts that matter only to one conversation; a copy of a memory a search returned. Two cases are named on their own: that something was approved, started, merged or finished is status, not a lesson; and a lesson that another agent's report or message says that agent already saved is not saved again: the agent rates that memory if it helped.

The skill gives agents two scales to choose from. Any value in the range is allowed; the lines are anchors.

Importance:

- `1`: a detail that helps only next to this code.
- `2`: helps anyone who works on this component.
- `3`: shapes how a feature or module is built, or a mistake that is likely to be repeated.
- `4`: a rule or decision for the whole project, or a mistake that costs data, money or security.
- `5`: only with `user_asked`: the user called it critical.

Confidence:

- `0.3`: inferred from reading code or documents; nothing was run.
- `0.5`: checked partly, or seen once.
- `0.7`: checked by running it (a test or a command) in this task.
- `0.8`: checked by running it, and the cause is understood from the code.
- `0.9` to `1.0`: only with `user_asked`: the user stated it.

When `kind`, `importance` or `confidence` is missing, of the wrong type or out of range (including an importance of 5 or a confidence above 0.8 without `"user_asked": true`), `memroot.save` fails before any network call. Its message names the field and the allowed values, and prints that field's scale, or the list of kinds for `kind`. The plugin cannot check whether the user really asked for a save; the skill tells agents to set `user_asked` only then.

A `title` longer than 120 characters, a `lesson` longer than 500 or a `why` longer than 300 is refused before any network call, with a message that gives the field, its length and the limit. Lengths are counted in Unicode code points. These checks run after the checks above, and before the [secret check](#secret-check).

The plugin builds memroot's `memory_request` (`schema_version` 2) in the form memroot documents as valid for every kind: the memory's `kind` and `title`, the lesson as its `summary`, one `has_property` assertion stating the lesson with the chosen `importance` and `confidence`, and one evidence item `e1` whose summary is `why` and the `paths`. The evidence kind is `agent_initiated`, or `user_attestation` with `"user_asked": true`; memroot lowers a value above 0.8 or 4 that comes without `user_attestation` evidence, which the plugin's own check never sends. With `supersedes`, `memory_relations` is `[{"type": "supersedes", "target_memory_id": "<memory_id>", "evidence_refs": ["e1"]}]`, and memroot treats the older memory as replaced; without it, `memory_relations` is empty. Inside a git repository the plugin adds entities for the repository, the branch, the `HEAD` commit, the `paths` and the changed files. The `idempotency_key` is derived from the project and the `memory_request`, so repeating the same save after a network error stores no second memory. memroot's answer includes the new memory's `memory_id`.

In both commands any other key, including the nested `retrieval_request`, `memory_request` or `idempotency_key` that earlier versions took, is refused with a message that shows the short form. The other commands keep their memroot input.

### Secret check

Before any network call, `memroot.save` checks its `title`, `lesson`, `why` and each of its `paths`, and `memroot.search` its `query`, `task` and each of its `paths`, for secrets. When one holds a secret, the command fails with an `invalid_input` error that names the field and the kind of secret, shows at most the first 4 characters of the value, says that nothing was sent to memroot, and tells the agent to remove the value and describe it in words. There is no override: the agent rewrites the text, for example as "the deploy password of the staging database", and runs the command again.

The check uses the default rules of the [gitleaks](https://github.com/gitleaks/gitleaks) project (MIT licence), embedded as data in `vendor/gitleaks/` with the source commit, the licence and a note on the conversion and on the rules left out, and three rules of the plugin's own: a password inside a URL (`scheme://user:password@host`), the credential of an `Authorization` header (`Bearer` or `Basic`), and the header line of a private key block. It applies them as gitleaks does: each rule's keywords, regular expression, entropy threshold and allow-lists. The check is best effort. It does not find a secret without a recognisable shape, nor addresses, host names, e-mail addresses or other personal data. A random-looking value assigned to a name such as `token` or `key` is refused even when it is harmless, for example a hash written as `token_hash = "<hash>"`; describe such a value in words.

Every validation error the plugin raises for the input of `memroot.search` or `memroot.save`, including `Expected a JSON object as input` for input that is not a JSON object, ends with this line:

    If the memroot skill's text is not in front of you (for example after the conversation was compacted), load the memroot skill again before the next memroot command.

An agent whose conversation was compacted may no longer have the skill's text, and then guesses the input; the line sends it back to the skill. Other errors, and the same error of the other commands, keep their text. The usage log records these errors as `invalid_input`, as before.

### Git context

When the folder a command runs from is inside a git repository, `memroot.search` and `memroot.save` read:

- the current branch (none on a detached `HEAD`);
- the `HEAD` commit (none before the first commit);
- the paths of changed files: staged, unstaged and untracked, relative to the repository root, at most 100.

Search sends the commit and the changed paths as memroot's `git_state`, with the repository key ([Project](#project)) as `repository_entity_id`; it does not send the branch, since memroot's search input has no field for it (`context.task` holds only the `task` you give). Save sends all three as entities of the memory, as described above. File contents are never read or sent. Outside a repository nothing is added.

### The Memory line

The skill tells every agent, including one working on a task another agent gave it, to write a Memory line that shows the user what it took from memory and what it added. The line has a read part and a saved part, in this order, separated by ` | `, and is written in the language of the conversation with the user, in the same form as these English patterns:

    Memory: read from memroot: <title>; <title> | saved <title of the memory you saved>
    Memory: read from local notes: <name> | nothing to save — <the reason in a few words>
    Memory: searched memroot, nothing used | saved <title>; <title>
    Memory: nothing read | nothing to save — <the reason in a few words>

For example: `Memory: read from memroot: Login retry reused the expired session | saved Refresh must run before the retry`. In a conversation in German the line reads, for example, `Erinnerung: nichts gelesen | nichts zu speichern — <Grund>`.

- **Read part.** `read from <source>: <title>; <title>`, one group per source, the groups separated by ` | `. The source is `memroot` for a memory a `memroot.search` returned, `local notes` for the agent's own notes or memory files on the machine, or the name of another memory system. It lists each memory the agent relied on: one it followed, reused or checked; a memory a search returned and the agent did not use is not listed. `searched memroot, nothing used` when the agent searched and used nothing; `nothing read` when it neither searched nor read any memory.
- **Saved part.** `saved <title>; <title>`, or `nothing to save — <reason>`. An agent may write `saved <title>` only for a memory it stored with `memroot.save` in this task, and only when that call returned a `memory_id`; notes kept in any other memory system (the agent's own local notes or files) do not count, and for those the agent writes `nothing to save — <reason>`.
- **When.** The line is the last line of the answer that completes a task, and of an earlier answer when the agent saved a memory or relied on one since its previous Memory line. An answer that only reports progress, waits for something or asks a question, with nothing new read or saved, has no Memory line. Both parts cover what happened since the agent's previous Memory line in the conversation, so each memory is named once per conversation.

### Usage log and stats

Every `memroot.*` call appends one JSON line to `$T3_BRIDGE_HOME/data/memroot/usage.jsonl`:

    {"time":"2026-12-08T10:15:02.114Z","command":"memroot.search","ok":true,"hits":2,"thread":"<T3 thread id>"}
    {"time":"2026-12-08T10:21:40.503Z","command":"memroot.save","ok":true,"kind":"root_cause","importance":3,"confidence":0.7,"supersedes":true,"thread":"<T3 thread id>"}

It holds the time (UTC), the command, `ok`, the `error` code of a failed call when there is one (memroot's own code, or `invalid_input`, `login_required`, `no_project`, `network`), `hits` (the number of memories a successful search returned), for a successful save the `kind` (memroot's name), `importance` and `confidence` it chose, plus `user_asked: true` and `supersedes: true` only when they apply, and `thread` (`T3CODE_THREAD_ID`, which T3 sets for its agents' commands). It never holds the query, the title, the lesson, `why`, paths, memory ids or any other input. The file keeps the newest 10 000 lines and has mode 0600.

`t3-bridge call memroot.stats` summarizes the log:

| Field | Meaning |
| --- | --- |
| `calls`, `failed` | All calls in the log, and those that failed |
| `from`, `to` | The times of the oldest and newest line |
| `by_command` | Calls per command |
| `by_day` | Calls per command for each UTC day |
| `searches` | `calls`, `succeeded`, `with_hits` (searches that returned at least one memory), `hit_share` (`with_hits` / `succeeded`, rounded to 3 digits), `threads` (distinct thread ids with at least one successful search) and `repeat_threads` (those with at least two; log lines without a thread are not counted). The pair shows how many chats searched at all and how many searched again. |
| `saves`, `saves_failed` | Successful and failed saves |
| `threads` | Distinct thread ids |
| `save_values` | The values successful saves chose (below) |

`save_values` counts the successful saves whose log line records the chosen values; lines written by earlier versions, which have none, are not counted:

    {"by_kind": {"fix": 2}, "by_importance": {"2": 1, "3": 1}, "by_confidence": {"0.5": 1, "0.7": 1}, "user_asked": 0, "supersedes": 0}

`by_kind` counts memroot's kind names, `by_importance` each importance, and `by_confidence` each confidence rounded to one decimal; `user_asked` and `supersedes` count the saves that set them.

Delete the file to start counting afresh.

### Project

memroot keeps memories in projects, and memroot asks clients never to pick a project by themselves. You choose one project when you log in, and every agent in every repository on this machine shares it: the global default project. The plugin works out the project of each memory command in this order:

1. the project in the command's input (`project` for search and save, `project_id` for the others);
2. the project bound to the git repository the command runs in, if you bound one;
3. the global default project;
4. none: the memory command fails with a message that names `memroot.login` and `memroot.project-use`.

Change the global default without logging in again, from any folder:

    t3-bridge call memroot.project-use '{"name": "<project name>"}'

It selects the project with exactly that name, or creates it with `projects_create` when your account has none. `'{"project": "<project_id>"}'` selects a project by the id `memroot.projects` lists, without calling memroot or checking that the project exists. `'{"project": null}'` removes the global default, and `t3-bridge call memroot.project-use` alone shows the binding of the current repository, the global default and the project that results. `"global": true`, which earlier versions needed, is still accepted and changes nothing.

To give one repository a project of its own, add `"repository": true` and run the command inside that repository:

    t3-bridge call memroot.project-use '{"name": "<project name>", "repository": true}'

The repository is the one containing the folder the command runs from (the shell's current folder, which t3-bridge passes on in `PWD`). It is identified by its `origin` remote, reduced to host and path: `https://github.com/acme/widget.git` and `git@github.com:acme/widget.git` both become `github.com/acme/widget`. A repository without `origin` is identified by the absolute path of its main folder. So every clone with the same `origin`, every worktree, and every chat in them share one binding.

`'{"project": null, "repository": true}'` removes that binding, and the repository uses the global default again. `memroot.status` shows the resolved project, as `resolved_project` with its `id`, its `name` (null when memroot does not list it), and `source` `explicit`, `repository` (with the repository's `key`), `global` or `none`.

The project is filled in only for the memory commands whose memroot tool takes a project (`search`, `save`, `archive`, `restore`, `feedback`): the command reads the tool's input schema from memroot and fills its project field. `memroot.schema`, `memroot.projects` and `memroot.project-create` never get a project.

When no project resolves, the skill tells agents to tell you once to run `memroot.login` or `memroot.project-use '{"name": "..."}'`, and to continue without memory. Agents never choose or create a project themselves.

## Log out

    t3-bridge call memroot.logout

`logout` deletes the tokens on this machine. It does not revoke the authorization at memroot; to end memroot's side as well, remove the connection in your memroot account if memroot offers that. The registered OAuth client, the project bindings and the default project stay in `~/.t3-bridge/data/memroot/`; delete that folder to remove everything the plugin keeps.

## Settings

Set these in `$T3_BRIDGE_HOME/config.json`, for example `{"plugins":{"memroot":{"callbackPort":8123}}}`:

| Setting | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | `https://api.memroot.dev` | memroot's address. Plain `http` is accepted only on `127.0.0.1`, for tests. |
| `callbackPort` | `47613` | The port of the login listener on `127.0.0.1`. When the port is in use, the login still works by pasting the address. |

## Files

| File | Holds |
| --- | --- |
| `client.json` | The OAuth client memroot registered for this machine, reused by later logins |
| `tokens.json` | The access and refresh tokens |
| `bindings.json` | The project bound to each repository, by repository key |
| `settings.json` | The global default project |
| `usage.jsonl` | The [usage log](#usage-log-and-stats) |

All five are in `$T3_BRIDGE_HOME/data/memroot/`, which only your user can open; the files have mode 0600.

## Tests

The plugin's tests are in `tests/` in this folder. Run them from the root of the repository: the tests take the bridge's CLI from `dist/cli.js` and the plugin from `examples/memroot`, both relative to the folder they run from.

    npm run test:examples

builds the bridge and runs the tests of every example plugin that has a `tests` folder, this one included. To run only this plugin's tests:

    npm run build && node --test examples/memroot/tests/*.test.mjs

The tests need the built bridge, `git` (several tests create small repositories), and the `script` program: the tests that log in run `memroot.login` in a terminal that `script` provides, and they are skipped where `script` is missing. They never reach memroot.dev: they run against a local stand-in for it, `tests/memroot-fake-server.mjs`, which checks the arguments of search and save against the request schemas recorded from memroot in `tests/memroot-schemas.json`.
