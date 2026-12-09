# memroot

## What it is

This plugin connects the agents in your T3 chats to [memroot.dev](https://memroot.dev), a hosted memory service for engineering work. Agents search memroot before they start a task and save what a later chat should know: decisions and their reasons, the causes and fixes of bugs, approaches that failed, project conventions. Memories live in your memroot account, so every chat, project and machine that is connected to the account shares them.

The plugin is also a reference example of a t3-bridge plugin that uses an external service protected by OAuth: it registers itself as an OAuth client, logs in with the authorization code flow and PKCE, refreshes its token, and talks to memroot's MCP server over HTTP. It uses only Node.js built-ins.

## Privacy

Everything an agent saves with `memroot.save` leaves this machine and is stored by memroot.dev, under memroot's own terms. Searches send their query text to memroot too. Inside a git repository, both also send the repository's `origin` (host and path), the current branch, the `HEAD` commit and the names of changed files, never their contents ([Git context](#git-context)). The plugin's skill tells agents never to save secrets or personal data, but that is an instruction, not a filter: nothing checks what an agent sends. Do not enable the plugin for work whose details must not leave the machine.

The plugin keeps its login on this machine in `$T3_BRIDGE_HOME/data/memroot/` (by default `~/.t3-bridge/data/memroot/`), in files only your user can read. No command prints the access or refresh token.

## Enable it

You need t3-bridge installed and on the `PATH` of the shells your agents use (see the [main README](../../README.md)), and a memroot account. When the plugin ships with your t3-bridge, its name is enough:

    t3-bridge enable memroot

From a clone of this repository, enable it by path instead: `t3-bridge enable ./examples/memroot`.

The plugin is enabled as `always`: `enable` copies its skill into the agents' skill folders and adds a block to the agents' instruction files (both listed in `config/targets.default.json`) that tells every new chat to load the skill. The skill tells the agent to run `memroot.search` before it starts a task, `memroot.save` after a durable decision, fix or failed approach, and to end every task with a `Memory:` line ([The Memory line](#the-memory-line)). `disable` removes the skill, the block and the plugin's copy; it keeps the login in `~/.t3-bridge/data/memroot/`. With `--activation auto` the agent decides by itself when memory is useful.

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
| `memroot.search` | `memory_retrieve` | `t3-bridge call memroot.search '{"query": "login test fails after session refresh"}'` |
| `memroot.save` | `memory_create` | `t3-bridge call memroot.save '{"title": "Refresh the session before retrying login", "lesson": "The retry reused the expired session; refresh it first.", "kind": "fix"}'` |
| `memroot.schema` | `memory_request_schema` | `t3-bridge call memroot.schema` (memroot's full memory format, which `memroot.save` builds for you) |
| `memroot.archive` | `memory_archive` | `t3-bridge call memroot.archive '{"memory_id": "<memory_id>", "reason": "outdated", "authority": "user_request"}'` |
| `memroot.restore` | `memory_restore` | `t3-bridge call memroot.restore '{"memory_id": "<memory_id>", "archive_id": "<archive_id from memroot.archive>"}'` |
| `memroot.feedback` | `memory_feedback` | `t3-bridge call memroot.feedback '{"feedback": [{"memory_id": "<memory_id>", "event": "helped"}]}'` |
| `memroot.stats` | none (local usage log) | `t3-bridge call memroot.stats` |

memroot has no delete: an outdated or wrong memory is archived (`reason` is `wrong`, `outdated`, `duplicate`, `user_requested` or `sensitive`; `authority` is `user_request`, or `agent_verified` with a one-sentence `note`), and `memroot.restore` brings it back within 24 hours. `feedback` events are `helped`, `verified` and `less_important`.

### Search and save

`memroot.search` takes only:

    {"query": "<one sentence>", "paths": ["<repository-relative path>"], "project": "<project_id>"}

`query` is required: one sentence of your own naming the symptom, the component and the code identifiers. `paths` (optional) are the files you know the task concerns. The plugin sends memroot a `retrieval_request` with `schema_version` 1, the query, the paths as `context.paths`, and the [git context](#git-context). The answer is memroot's: its `pack` lists the memories found, and is empty when none is relevant.

`memroot.save` takes only:

    {"title": "<short title>", "lesson": "<one or two sentences>", "kind": "convention", "why": "<what it rests on>", "paths": ["<repository-relative path>"], "project": "<project_id>"}

`title` and `lesson` are required. `kind` is one of four, mapped to memroot's kinds:

| `kind` | memroot `memory.kind` | For |
| --- | --- | --- |
| `decision` | `architecture_decision` | a choice and its reason |
| `fix` | `fix` | the cause and fix of a bug |
| `failed_approach` | `failed_approach` | an approach that did not work, and why |
| `convention` (default) | `convention` | a rule of the project |

The plugin builds memroot's `memory_request` (`schema_version` 2) in the form memroot documents as valid for every kind: the memory's `title`, the lesson as its `summary`, one `has_property` assertion stating the lesson, and `agent_initiated` evidence whose summary is `why` and the `paths`. Inside a git repository it adds entities for the repository, the branch, the `HEAD` commit, the `paths` and the changed files. The `idempotency_key` is derived from the project and the `memory_request`, so repeating the same save after a network error stores no second memory.

In both commands `project` (optional) overrides the [selected project](#project). Any other key, including the nested `retrieval_request`, `memory_request` or `idempotency_key` that earlier versions took, is refused with a message that shows the short form. The other commands keep their memroot input.

### Git context

When the folder a command runs from is inside a git repository, `memroot.search` and `memroot.save` add:

- the current branch (none on a detached `HEAD`);
- the `HEAD` commit (none before the first commit);
- the paths of changed files: staged, unstaged and untracked, relative to the repository root, at most 100.

Search sends the commit and the changed paths as memroot's `git_state`, with the repository key ([Project](#project)) as `repository_entity_id`. memroot's search input has no branch field, so the branch goes into `context.task` as `Work on git branch <branch> of this repository`. Save sends all three as entities of the memory, as described above. File contents are never read or sent. Outside a repository nothing is added.

### The Memory line

The skill tells every agent, including one working on a task another agent gave it, to end every task with one line: `Memory: saved <title>` or `Memory: nothing to save — <reason>`. An agent writing in another language may translate it. The line makes it visible in each chat whether the agent considered saving.

An agent may write `Memory: saved <title>` only for a memory it stored with `memroot.save` in this task, and only when that call returned a `memory_id`; notes kept in any other memory system (the agent's own local notes or files) do not count, and for those the agent writes `Memory: nothing to save — <reason>`.

### Usage log and stats

Every `memroot.*` call appends one JSON line to `$T3_BRIDGE_HOME/data/memroot/usage.jsonl`:

    {"time":"2026-12-08T10:15:02.114Z","command":"memroot.search","ok":true,"hits":2,"thread":"<T3 thread id>"}

It holds the time (UTC), the command, `ok`, the `error` code of a failed call when there is one (memroot's own code, or `invalid_input`, `login_required`, `no_project`, `network`), `hits` (the number of memories a successful search returned) and `thread` (`T3CODE_THREAD_ID`, which T3 sets for its agents' commands). It never holds the query, the memory text or any other input. The file keeps the newest 10 000 lines and has mode 0600.

`t3-bridge call memroot.stats` summarizes the log:

| Field | Meaning |
| --- | --- |
| `calls`, `failed` | All calls in the log, and those that failed |
| `from`, `to` | The times of the oldest and newest line |
| `by_command` | Calls per command |
| `by_day` | Calls per command for each UTC day |
| `searches` | `calls`, `succeeded`, `with_hits` (searches that returned at least one memory) and `hit_share` (`with_hits` / `succeeded`, rounded to 3 digits) |
| `saves`, `saves_failed` | Successful and failed saves |
| `threads` | Distinct thread ids |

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
