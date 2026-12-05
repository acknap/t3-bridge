# Plugin reference (apiVersion 1)

## `plugin.json`

| Field | Required | Meaning |
|---|---|---|
| `apiVersion` | yes | Always `1` for this version of t3-bridge. |
| `id` | yes | Lowercase letters, digits and `-`. Unique among enabled plugins. |
| `version` | yes | Semantic version of your plugin, e.g. `1.2.0`. |
| `description` | yes | One sentence. |
| `skills` | no | Folder with one subfolder per skill, each holding a `SKILL.md`. |
| `activation` | no | `always`, `auto` (default) or `manual`. See below. |
| `entrySkill` | no | The skill `always` and `manual` start from. Needed only when there are several skills. |
| `commands` | no | `{ "<name>": { "run": "<path>", "description": "…" } }` |
| `hooks` | no | `{ "<moment or event>": "<path>", "schedule": [{ "cron": "<expr>", "run": "<path>" }] }` |
| `config` | no | `{ "<key>": { "type": "string\|number\|boolean", "description": "…", "default": … } }` |

Unknown fields are an error, so a typo never passes silently. Every path is relative to the plugin folder and must
exist inside it. Executables need a `#!` line and the executable bit (`chmod +x`).

## Skills and activation

A skill follows the [Agent Skills](https://agentskills.io/specification) format: `SKILL.md` with front matter whose
`name` equals the folder name and whose `description` says when to use it.

| Activation | On `enable` | Effect |
|---|---|---|
| `auto` | Skills are copied to every skill folder | The agent loads a skill when a request matches its description |
| `always` | Skills are copied, and a marked block is added to every instruction file | Every new chat starts by loading the entry skill |
| `manual` | Nothing is copied | Only `t3-bridge run --plugin <id> "<task>"` uses the plugin: it starts a T3 thread whose first message is the entry skill followed by the task |

The user can override the plugin's choice: `t3-bridge enable <path> --activation always`.

**Where things go.** The folders and files come from `config/targets.default.json`; override any key in
`~/.t3-bridge/targets.json`:

```json
{
  "skillFolders": ["~/.agents/skills", "~/.claude/skills"],
  "instructionFiles": ["~/.claude/CLAUDE.md", "${CODEX_HOME:-~/.codex}/AGENTS.md"],
  "projectSkillFolders": [".agents/skills", ".claude/skills"],
  "projectInstructionFiles": ["AGENTS.md"]
}
```

**Scope.** By default a plugin is enabled for all projects (the user-level folders above). With
`--project <dir>` (repeatable) the same is done inside each project instead; created paths are listed in the
project's `.git/info/exclude` so they never show up in `git status`, and a file tracked by Git is never edited
(t3-bridge reports it and skips it).

**Undo.** Everything t3-bridge adds is recorded in `~/.t3-bridge/ledger.json`. `disable` removes exactly those
files, folders and blocks; content you wrote is never touched. If a skill folder with the same name already exists
and t3-bridge did not create it, `enable` stops and changes nothing.

## Commands

`t3-bridge call <name> [json]` runs the command of an enabled plugin. The JSON becomes `input`. Agents run commands
from the shell, so your skill should say exactly which command to run and when. Name commands `<plugin>.<verb>` to
avoid clashes; if two enabled plugins declare the same name, `call` refuses and names both.

## Hooks and moments

| Name | When | `event` fields |
|---|---|---|
| `plugin.enabled` | After any plugin is enabled (the plugin itself included) | `pluginId`, `activation`, `projects` |
| `plugin.disabled` | Before any plugin is disabled (the plugin itself included) | `pluginId` |
| `run.finished` | A T3 turn ended (needs `serve`) | `threadId`, `projectId`, `runId`, `outcome` (`completed`, `failed`, `interrupted`, `cancelled`), `occurredAt`, `eventId` |
| `input.needed` | An agent waits for a person (needs `serve`) | `threadId`, `projectId`, `requestId`, `kind` (`user_input`, `approval`), `occurredAt`, `eventId` |
| `schedule` | At each time of a cron expression (needs `serve`) | `cron`, `scheduledFor` |
| any other name | `t3-bridge emit <name> [json]` was run | whatever JSON was sent |

Hooks only react. All hooks for one moment run in parallel; one that fails, answers `ok: false`, or exceeds the
timeout (30 s, `T3_BRIDGE_TIMEOUT_MS`) is logged to `~/.t3-bridge/logs/hooks.log` and does not affect the others.
Delivery is best effort: T3 keeps a limited buffer of events, so a hook that must not miss anything should also
read state itself.

## The request

Every command and hook receives exactly one JSON object on stdin:

```json
{
  "apiVersion": 1,
  "type": "command",
  "name": "journal.show",
  "plugin": { "id": "journal", "dir": "/path/to/plugin", "dataDir": "~/.t3-bridge/data/journal", "config": {} },
  "input": { "lines": 20 }
}
```

Hooks get `"type": "hook"` and `event` instead of `input`. `dataDir` is a folder your plugin may keep files in.
The same values are in the environment: `T3_BRIDGE_PLUGIN_ID`, `T3_BRIDGE_PLUGIN_DIR`, `T3_BRIDGE_DATA_DIR`,
`T3_BRIDGE_HOME`. The working directory is the plugin folder.

## The response

Print exactly one JSON object on stdout and exit 0:

```json
{ "ok": true, "output": "anything" }
{ "ok": false, "error": { "message": "what went wrong" } }
```

Use stderr for logs. A non-zero exit, anything that is not JSON on stdout, or a timeout is a failure that names
your plugin and file.

## `serve` and T3

`t3-bridge serve` connects to T3 at `http://127.0.0.1:3773` (`--t3-url` or `T3_BRIDGE_T3_URL` to change it). It gets a
bearer token from the documented `t3 auth session issue` command, polls T3's MCP events
`thread.run_settled` and `thread.needs_input`, and turns them into `run.finished` and `input.needed`. Its position is
kept in `~/.t3-bridge/cursor.json`, so a restart does not deliver the same event twice. `t3-bridge events` lists what
the T3 server offers and is the quickest way to check the connection. Set `T3_BRIDGE_T3_BIN` if `t3` is not on
`PATH`, and `T3_BRIDGE_T3_BASE_DIR` if T3 runs with `--base-dir`.

## Security

Plugins run with your user's rights, like any program you install. Enable only plugins you trust, and read a plugin's
`plugin.json` before enabling it: it lists every executable and when it runs.
