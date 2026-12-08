# memroot

## What it is

This plugin connects the agents in your T3 chats to [memroot.dev](https://memroot.dev), a hosted memory service for engineering work. Agents search memroot before they start a task and save what a later chat should know: decisions and their reasons, the causes and fixes of bugs, approaches that failed, project conventions. Memories live in your memroot account, so every chat, project and machine that is connected to the account shares them.

The plugin is also a reference example of a t3-bridge plugin that uses an external service protected by OAuth: it registers itself as an OAuth client, logs in with the authorization code flow and PKCE, refreshes its token, and talks to memroot's MCP server over HTTP. It uses only Node.js built-ins.

## Privacy

Everything an agent saves with `memroot.save` leaves this machine and is stored by memroot.dev, under memroot's own terms. Searches send their query text to memroot too. The plugin's skill tells agents never to save secrets or personal data, but that is an instruction, not a filter: nothing checks what an agent sends. Do not enable the plugin for work whose details must not leave the machine.

The plugin keeps its login on this machine in `$T3_BRIDGE_HOME/data/memroot/` (by default `~/.t3-bridge/data/memroot/`), in files only your user can read. No command prints the access or refresh token.

## Enable it

You need t3-bridge installed and on the `PATH` of the shells your agents use (see the [main README](../../README.md)), and a memroot account. When the plugin ships with your t3-bridge, its name is enough:

    t3-bridge enable memroot

From a clone of this repository, enable it by path instead: `t3-bridge enable ./examples/memroot`.

The plugin is enabled as `always`: `enable` copies its skill into the agents' skill folders and adds a block to the agents' instruction files (both listed in `config/targets.default.json`) that tells every new chat to load the skill. The skill tells the agent to run `memroot.search` before it starts a task and `memroot.save` after a durable decision, fix or failed approach. `disable` removes the skill, the block and the plugin's copy; it keeps the login in `~/.t3-bridge/data/memroot/`. With `--activation auto` the agent decides by itself when memory is useful.

The plugin needs neither `t3-bridge auth` nor `t3-bridge serve`: it has no hooks.

## Log in

Log in once per machine, in a terminal on the machine where t3-bridge runs, not from a chat:

    T3_BRIDGE_TIMEOUT_MS=600000 t3-bridge call memroot.login

`T3_BRIDGE_TIMEOUT_MS=600000` gives you ten minutes; with the bridge's default of 30 seconds, the command usually ends before you have approved. The command prints an address. Open it in a browser, sign in to memroot and approve access to your memories (`memory.read memory.write`). Then:

- **The browser runs on the same computer.** The browser returns to a listener the command opened on `127.0.0.1`, and the login finishes by itself.
- **The browser runs on another computer**, for example when you reach this machine over SSH. After you approve, the browser shows a page that does not load, with an address starting `http://127.0.0.1:47613/callback?code=`. Copy that whole address from the browser's address bar, paste it into the terminal and press Enter.

The command ends with `{"loggedIn":true,...}`. Check the connection with `t3-bridge call memroot.status`. Then choose the memroot project of each repository your agents work in ([Project binding](#project-binding)); until then, the first agent that needs memory asks you.

The login renews itself: when the access token expires, the next command refreshes it. When memroot no longer accepts the refresh, or nobody has logged in, every command fails with a message that names `memroot.login`; run the command above again. Agents do not run `memroot.login` themselves; the skill tells them to point you to it and to continue without memory.

## Commands

Every command is `t3-bridge call memroot.<name> '<json>'`. A command that talks to memroot passes its JSON input unchanged to one of memroot's tools and prints that tool's answer as JSON. memroot defines the input of its tools; the examples below use the field names memroot's tools take. `memroot.schema` describes the format of a memory in full, and when memroot rejects an input, the command fails with memroot's message. `project_id` is a project's UUID from `memroot.projects`; the memory commands fill it in from the project bound to the current repository, or the global default (below), when you leave it out. `idempotency_key` is a string of 16 to 128 characters that is new for each new project or memory; repeat the same key only to retry the same request.

| Command | memroot tool | Example |
| --- | --- | --- |
| `memroot.login` | none (OAuth login) | `T3_BRIDGE_TIMEOUT_MS=600000 t3-bridge call memroot.login` |
| `memroot.logout` | none | `t3-bridge call memroot.logout` |
| `memroot.status` | `connection_status`, plus the resolved project | `t3-bridge call memroot.status` |
| `memroot.projects` | `projects_list` | `t3-bridge call memroot.projects` |
| `memroot.project-create` | `projects_create` | `t3-bridge call memroot.project-create '{"name": "my-service", "idempotency_key": "my-service-project-0001"}'` |
| `memroot.project-use` | none (local binding) | `t3-bridge call memroot.project-use '{"project": "<project_id>"}'` |
| `memroot.search` | `memory_retrieve` | `t3-bridge call memroot.search '{"retrieval_request": {"schema_version": 1, "query": "login test fails after session refresh", "context": {"task": "fix the flaky login test"}}}'` |
| `memroot.save` | `memory_create` | `t3-bridge call memroot.save '{"idempotency_key": "<new key>", "memory_request": <a memory in the format memroot.schema gives>}'` |
| `memroot.schema` | `memory_request_schema` | `t3-bridge call memroot.schema` |
| `memroot.archive` | `memory_archive` | `t3-bridge call memroot.archive '{"memory_id": "<memory_id>", "reason": "outdated", "authority": "user_request"}'` |
| `memroot.restore` | `memory_restore` | `t3-bridge call memroot.restore '{"memory_id": "<memory_id>", "archive_id": "<archive_id from memroot.archive>"}'` |
| `memroot.feedback` | `memory_feedback` | `t3-bridge call memroot.feedback '{"feedback": [{"memory_id": "<memory_id>", "event": "helped"}]}'` |

memroot has no delete: an outdated or wrong memory is archived (`reason` is `wrong`, `outdated`, `duplicate`, `user_requested` or `sensitive`; `authority` is `user_request`, or `agent_verified` with a one-sentence `note`), and `memroot.restore` brings it back within 24 hours. `feedback` events are `helped`, `verified` and `less_important`.

### Project binding

memroot keeps memories in projects, and memroot asks clients never to pick a project by themselves. The plugin works out the project of each memory command in this order:

1. the project in the command's input (`project_id`);
2. the project bound to the git repository the command runs in;
3. the global default project;
4. none: the memory command fails with a message that tells the agent to ask you which project to use.

The repository is the one containing the folder the command runs from (the shell's current folder, which t3-bridge passes on in `PWD`). It is identified by its `origin` remote, reduced to host and path: `https://github.com/acme/widget.git` and `git@github.com:acme/widget.git` both become `github.com/acme/widget`. A repository without `origin` is identified by the absolute path of its main folder. So every clone with the same `origin`, every worktree, and every chat in them share one binding.

Bind a repository by running, inside it, with the `project_id` that `memroot.projects` lists:

    t3-bridge call memroot.project-use '{"project": "<project_id>"}'

Add `"global": true` to set the global default instead, the project of every folder that is in no bound repository; outside any repository, `project-use` always sets the global default. `t3-bridge call memroot.project-use` alone shows the binding, the global default and the project that results, and `'{"project": null}'` removes the repository's binding (with `"global": true`, the global default). `memroot.status` also shows the resolved project, as `resolved_project` with `source` `explicit`, `repository` (with the repository's `key`), `global` or `none`. `project-use` makes no call to memroot and does not check that the project exists.

The project is filled in only for the memory commands whose memroot tool takes a project (`search`, `save`, `archive`, `restore`, `feedback`): the command reads the tool's input schema from memroot and fills its project field. `memroot.schema`, `memroot.projects` and `memroot.project-create` never get a project.

When no project resolves, the skill tells agents to ask you which project to use (or whether to create one named after the repository with `memroot.project-create`) and then to run `memroot.project-use` in the repository. Agents never choose or create a project without your answer.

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

All four are in `$T3_BRIDGE_HOME/data/memroot/`, which only your user can open; the files have mode 0600.
