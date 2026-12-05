# Plugin reference

## Manifest

Place `plugin.json` in the plugin root. `apiVersion` is `1`. The plugin also needs a lowercase `id` containing letters, digits or hyphens, a semantic `version` and a `description`.

```json
{
  "apiVersion": 1,
  "id": "sample",
  "version": "0.1.0",
  "description": "A sample plugin",
  "skills": "skills",
  "entrySkill": "sample",
  "activation": "auto",
  "commands": {
    "sample.show": { "run": "bin/show", "description": "Show a result" }
  },
  "hooks": {
    "plugin.enabled": "bin/setup",
    "run.finished": "bin/record",
    "sample.updated": "bin/update",
    "schedule": [{ "cron": "0 9 * * 1-5", "run": "bin/update" }]
  },
  "config": {
    "limit": { "type": "number", "description": "Maximum results", "default": 20 }
  }
}
```

All optional sections may be omitted. Executable paths are relative to the plugin root and must resolve inside it. Give scripts an executable bit and an interpreter line such as `#!/usr/bin/env node`. A `config` entry documents a `string`, `number` or `boolean` setting and may supply a default. Defaults are passed in `plugin.config`.

## Enable and activate

Use `t3-bridge enable ./my-plugin` or put the plugin in `$T3_BRIDGE_HOME/plugins/<id>` and enable it by ID. Scope is global across T3 projects. `t3-bridge list` shows enabled IDs and modes. The default bridge home is `~/.t3-bridge`. Use a dedicated directory when overriding it.

Put each skill in a named subfolder with `SKILL.md` and any companion files. Use the standard `name` and `description` front matter. `entrySkill` names the subfolder to load first and is required for `always` or `manual` when skills are declared.

| Mode | Behavior |
| --- | --- |
| `auto` (default) | Install skills. Agents discover them by their descriptions. |
| `always` | Install skills and add a marked user-level instruction to load the entry skill in new conversations. |
| `manual` | Leave skill and instruction locations untouched. Embed the entry skill in a new thread with `t3-bridge run --plugin <id> "<task>"`. |

Use `enable ... --activation <mode>` to override the manifest. `run` defaults to the current T3 project directory and accepts `--project`, paired `--provider` and `--model`, and repeatable `--option`. Set `T3_BRIDGE_T3_BIN` to use a specific installed T3 CLI.

The packaged target paths are in `config/targets.default.json`. Override either array with `$T3_BRIDGE_HOME/targets.json`. Disabling preserves pre-existing instructions and edited installed files. If you have edited a bridge instruction block itself, remove that block manually. A plugin source directory is kept in place and must remain accessible while enabled.

## Commands and hooks

Agents and users run `t3-bridge call <name> '[JSON]'`. Pass the JSON value as one argument. String outputs print directly and other outputs print as JSON.

| Moment | Trigger | Event payload |
| --- | --- | --- |
| `plugin.enabled` | Successful enable | `{pluginId, occurredAt}` |
| `plugin.disabled` | Successful disable or uninstall | `{pluginId, occurredAt}` |
| `run.finished` | T3 reports a settled turn | `{threadId, projectId, runId, outcome, occurredAt}` |
| `input.needed` | T3 reports a pending question or approval | `{threadId, projectId, runId?, requestId, kind, occurredAt}` |
| `schedule` | A five-field cron expression matches in the server's local timezone | `{cron, occurredAt}` |
| Custom name | `t3-bridge emit <name> '[JSON]'` | The supplied JSON value, defaulting to `{}` |

Enable, disable and emit dispatch in the calling process. Run `t3-bridge serve` for MCP events and schedules. Schedule ticks start with the next matching minute after startup. The poller saves the last MCP cursor per event type, starts from current events on first connection and logs when retention may have skipped events. A process crash can cause replay or missed hooks, so make hooks tolerant of duplicate or missing events. Hook failures are logged to `$T3_BRIDGE_HOME/logs/hooks.log` and other hooks still run.

Use `t3-bridge auth --t3-url <url>` for OAuth and approve the browser request. If your operator already issued an outside-MCP access token for this server, pass it via `T3_BRIDGE_MCP_TOKEN` to `serve`. The token obtained from the generic T3 CLI session command is a different credential. Both commands honor `T3_BRIDGE_T3_URL` and default to `http://127.0.0.1:3773`. Re-authorize if T3 revokes or expires access.

## Executable protocol

The working directory is the plugin root. Bridge sends a single JSON object terminated by a newline:

```json
{
  "apiVersion": 1,
  "type": "command",
  "name": "sample.show",
  "plugin": { "id": "sample", "dir": "/path/to/sample", "config": { "limit": 20 } },
  "input": {}
}
```

Hooks have `"type": "hook"` and carry `event` in place of `input`. Successful responses are `{"ok":true,"output":...}` with optional output. Plugin errors may use `{"ok":false,"error":{"message":"..."}}`. Reserve stdout for one JSON response and send diagnostics to stderr. A nonzero exit, invalid response or timeout fails the call. The default timeout is 30 seconds. Set `T3_BRIDGE_TIMEOUT_MS` to change it. Responses are limited to 1 MiB.

Executables run with your user's permissions. Enable and check plugins whose code you trust. Use the provided `T3_BRIDGE_HOME` environment variable for bridge-managed plugin state.
