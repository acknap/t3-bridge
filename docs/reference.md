# Plugin reference (apiVersion 1)

## Manifest: `plugin.json`

| Field | Required | Value |
|---|---|---|
| `apiVersion` | yes | `1` |
| `id` | yes | Lowercase letters, digits and hyphens. Unique among your plugins. |
| `version` | yes | Semantic version, e.g. `"0.1.0"`. |
| `description` | yes | One sentence. |
| `skills` | no | Folder of skills: `<folder>/<name>/SKILL.md`. |
| `activation` | no | `always`, `auto` (default) or `manual`. See [Activation](#skills-and-activation). |
| `entrySkill` | if activation is `always` or `manual` | The skill an agent loads first. |
| `commands` | no | `{ "<name>": { "run": "<path>", "description": "<text>" } }` |
| `hooks` | no | `{ "<moment or event>": "<path>", "schedule": [{ "cron": "<expr>", "run": "<path>" }] }` |
| `config` | no | `{ "<key>": { "type": "string" \| "number" \| "boolean", "description": "<text>", "default": <value> } }` |

Unknown fields are an error, so a typo never passes silently. Every path is relative to the plugin folder and must
stay inside it. Files ending in `.js`, `.mjs`, `.cjs` or `.ts` run with t3-bridge's Node; anything else must be
executable (`chmod +x`) and is run directly, so any language with a shebang works.

## Skills and activation

Skills use the open [Agent Skills](https://agentskills.io) format: a folder with `SKILL.md` whose front matter has
`name` (equal to the folder name) and `description` (when an agent should use it).

| Activation | On `enable` | Reaches |
|---|---|---|
| `auto` | Copies every skill into each agent skill folder. | Agents load a skill when a request matches its description. |
| `always` | As `auto`, plus a marked block in each agent instruction file telling the agent to load `entrySkill` at the start of every conversation. | Every new chat. |
| `manual` | Nothing. | Threads started with `t3-bridge run --plugin <id> "<task>"`: their first message is the entry skill followed by the task. |

The user can override the declared activation: `t3-bridge enable <plugin> --activation always`.

**Where skills go** is data, not code. Defaults ship in `config/targets.default.json`:

| Key | Default | Used for |
|---|---|---|
| `skillFolders` | `~/.agents/skills`, `~/.claude/skills` | global scope skills |
| `instructionFiles` | `~/.claude/CLAUDE.md`, `${CODEX_HOME:-~/.codex}/AGENTS.md` | global scope `always` blocks |
| `projectSkillFolders` | `.agents/skills`, `.claude/skills` | project scope skills |
| `projectInstructionFiles` | `AGENTS.md` | project scope `always` blocks |

Put any of these keys in `~/.t3-bridge/targets.json` to replace the default list, for example to add a folder that
another agent reads. Paths expand `~` and `${VAR:-fallback}`.

**Scope.** By default a plugin is enabled everywhere. `--project DIR` (repeatable) enables it only in those projects:
skills and blocks go into the project's folders, every file t3-bridge creates there is listed in
`.git/info/exclude`, and a file tracked by Git is never edited (`enable` reports it as skipped). Commands of a
project-scoped plugin run only inside its projects.

**Removal.** Every change is recorded in `~/.t3-bridge/ledger.json`. `disable` removes exactly what was added: copied
skill folders, the text added to files, files and folders t3-bridge created. Content you wrote is never touched. If
someone edited a block t3-bridge added, `disable` leaves it and says so.

## The call protocol

t3-bridge starts the executable, writes **one JSON request** to its stdin, closes stdin, and reads **one JSON
response** from stdout. Stderr is for diagnostics. The working folder is the plugin folder for hooks and the caller's
folder for commands.

```jsonc
// request
{
  "apiVersion": 1,
  "type": "command",              // or "hook"
  "name": "journal.show",         // the command, moment or event name
  "plugin": {
    "id": "journal",
    "dir": "/path/to/plugin",
    "dataDir": "/home/you/.t3-bridge/data/journal",   // yours to write; created for you
    "config": { "key": "value" }                       // defaults overlaid with --config values
  },
  "cwd": "/where/it/was/called",  // commands only
  "input": {},                    // commands only: the JSON given to `t3-bridge call`
  "event": {}                     // hooks only: see Moments
}
```

```jsonc
// response
{ "ok": true, "output": "anything" }                 // output is printed by `t3-bridge call`
{ "ok": false, "error": { "message": "what went wrong" } }
```

The call fails when the executable exits non-zero, prints anything but one JSON object, or runs longer than the
timeout (30 s; set `T3_BRIDGE_TIMEOUT_MS`). The message names the plugin and the file.

Environment: `T3_BRIDGE_HOME`, `T3_BRIDGE_PLUGIN_ID`, `T3_BRIDGE_PLUGIN_DIR`, `T3_BRIDGE_DATA_DIR`
(and `T3_BRIDGE_CHECK=1` while `plugin check` runs it).

## Commands

`t3-bridge call <name> [JSON]` runs the command of an enabled plugin and prints its `output` (a string as is,
anything else as JSON). Pass `-` as the JSON to read it from stdin. Names are global across enabled plugins; a name
declared by two plugins is an error, so prefix names with your plugin id (`journal.show`). Exit code: 0 on `ok`,
1 on failure.

Agents call commands from their shell; your skill tells them when.

## Hooks and moments

Hooks only react: they cannot block or change anything, a failing or hanging hook never stops the others, and
failures are written to `~/.t3-bridge/logs/hooks.log`. Hooks of the same moment run in parallel.

| Moment | When | `event` |
|---|---|---|
| `plugin.enabled` | Right after this plugin is enabled (only this plugin's hook). | `{ "pluginId" }` |
| `plugin.disabled` | Right before this plugin is disabled (only this plugin's hook). | `{ "pluginId" }` |
| `run.finished` | A T3 run (one turn of an agent, including sub-agents) ended. Needs `connect` + `serve`. | `{ "threadId", "projectId", "runId", "outcome", "occurredAt", "parentThreadId", "isSubagentChild", "t3EventId" }`; `outcome` is `completed`, `failed`, `interrupted` or `cancelled` |
| `input.needed` | A T3 thread waits for an answer or an approval. Needs `connect` + `serve`. | `{ "threadId", "projectId", "requestId", "kind", "occurredAt", … }`; `kind` is `user_input` or `approval` |
| `schedule` | A cron expression in `hooks.schedule` matches (host's local time; 5 fields, or 6 with seconds). Needs `serve`. | `{ "cron", "scheduledAt" }` |
| *any other name* | `t3-bridge emit <name> [JSON]` was run. | the JSON given to `emit` |

T3 events come from T3's outside MCP events (T3 0.1.12 or later). Delivery is best effort: T3 keeps a limited buffer,
so events that happen while `serve` is stopped for a long time can be lost. `serve` remembers its position in
`~/.t3-bridge/cursor.json` and continues from there.

## Config

Declare keys in `config`; the user sets them when enabling: `t3-bridge enable ./my-plugin --config channel=dev`.
Values arrive in `request.plugin.config`, typed as declared, with defaults applied.

## Connecting to T3

`t3-bridge connect [--t3-url http://127.0.0.1:3773] [--browser-url https://your-t3-address]` signs t3-bridge in to
T3's outside MCP with OAuth (PKCE). It prints a link; open it where you use T3 and approve. If your browser cannot
reach the `127.0.0.1` address it is sent back to (T3 runs on another machine), paste that address into the terminal.
The token is stored in `~/.t3-bridge/t3-auth.json` (mode 600). `t3-bridge disconnect` revokes and forgets it.

## Exit codes

`0` success · `1` failure (the message says why) · `2` wrong usage.
