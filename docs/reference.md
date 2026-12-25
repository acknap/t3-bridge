# Plugin reference

## Manifest

Place `plugin.json` at the root of a plugin folder.

~~~json
{
  "apiVersion": 1,
  "id": "greeter",
  "version": "0.1.0",
  "description": "A greeting skill for T3",
  "skills": "skills",
  "activation": "auto",
  "entrySkill": "greeter",
  "commands": {
    "greeter.hello": { "run": "bin/hello.mjs", "description": "Return a greeting" }
  },
  "hooks": {
    "run.finished": "bin/hello.mjs",
    "example.changed": "bin/hello.mjs",
    "schedule": [{ "cron": "0 9 * * 1-5", "run": "bin/hello.mjs" }]
  },
  "config": {
    "greeting": { "type": "string", "description": "Greeting text", "default": "Hello" }
  }
}
~~~

The first four fields are required. IDs and skill directory names contain lowercase letters, digits and hyphens, and start with a letter or digit. `version` is semver. Command and moment names can also contain dots and underscores. Declared paths must resolve inside the plugin folder. Executables run with the plugin directory as their working directory.

Each command requires `run` and `description`. `timeoutMs` is optional: an integer from 1 to 3600000 (one hour), for example `"greeter.hello": { "run": "bin/hello.mjs", "description": "Return a greeting", "timeoutMs": 600000 }`. When a command sets it, `t3-bridge call` and `plugin check` use it as that command's timeout, and it takes precedence over `T3_BRIDGE_TIMEOUT_MS` and the 30-second default. Other values make the manifest invalid.

`instruction` is optional: a short standing rule of the plugin, for example `"instruction": "Greet in the language of the conversation."`. It is a string of 1 to 400 characters after leading and trailing spaces are trimmed, on a single line (it contains neither a line feed `\n` nor a carriage return `\r`), that contains neither `<!--` nor `-->`. Any other value makes the manifest invalid, and `plugin check` and `enable` print a message that names `instruction` and the rule it breaks. The bridge writes the trimmed text into the plugin's block in each instruction file, on the line after the activation line, and only when it writes that block: when the plugin is enabled as `always` (see [Skills and activation](#skills-and-activation)). In the other modes the field has no effect.

Config accepts `string`, `number` and `boolean` values. Set overrides per plugin ID in `$T3_BRIDGE_HOME/config.json`, for example `{"plugins":{"greeter":{"greeting":"Hi"}}}`. Executables receive the merged values as `plugin.config`. Keep long-lived plugin data under `$T3_BRIDGE_HOME/data/<plugin-id>` and choose what data the plugin should retain.

## Skills and activation

A skill is a folder under the declared `skills` directory, with a `SKILL.md` file. Include `name` and a clear `description` in its front matter so agents can discover it.

| Mode | Behavior |
| --- | --- |
| `auto` | Installs skill folders. The agent decides when to use a skill. This is the default. |
| `always` | Installs skill folders and adds an instruction that tells every agent, including one started by another agent, to load the entry skill at the start of each chat and again after the chat was compacted or continues from a summary. The manifest's `instruction`, if any, follows on the next line. |
| `manual` | Leaves the installed skill folders and instruction files untouched. Run a thread with the entry skill and task in the first message. |

Use `entrySkill` to name the entry skill directory. It is required for `always` and `manual` when the plugin declares skills. To override a manifest's mode, use `t3-bridge enable ./greeter --activation always`. To change the mode of an enabled plugin, disable it first.

For an `always` plugin, `enable` adds one marked block to each instruction file. The block holds this line, with `<entrySkill>` replaced by the plugin's `entrySkill`:

    At the start of every conversation, and again whenever the conversation has been compacted or continues from a summary, load and follow the <entrySkill> skill. Every agent does this, including one that another agent started with a task of its own: load the skill before you begin that task.

When the manifest has `instruction`, the block holds the trimmed `instruction` text on the next line, after the line above. `disable` removes the whole block, whatever number of lines it holds.

The line addresses every agent, including one that another agent started with a task of its own, so such an agent loads the skill before it begins that task. It also asks the agent to load the skill again when its conversation has been compacted or continues from a summary, since the skill's text may then no longer be in front of it. A plugin enabled by an earlier version of t3-bridge keeps the line that version wrote, and `disable` still removes it. To get the current line, run `t3-bridge disable <id>`, then `t3-bridge enable <id>`.

Choose a provider instance ID and model slug available on your T3 server, then set `T3_PROVIDER` and `T3_MODEL` to those values. From a registered project directory with the greeter plugin enabled:

    t3-bridge run --plugin greeter --project . --provider "$T3_PROVIDER" --model "$T3_MODEL" "Greet me"

`run` uses the current directory by default and passes through `--provider`, `--model` and repeated `--option id=value` flags when supplied together as required by T3. A project registered through the T3 CLI may have no default model. Supply both flags for that project. Set `T3_BRIDGE_T3_BIN` to the absolute path of a particular CLI.

Both target arrays come from [targets.default.json](../config/targets.default.json). Override either array in `$T3_BRIDGE_HOME/targets.json`. Paths are absolute, with support for `~` and environment variable expansion. Empty arrays disable writes to that kind of target.

An entry of either array is a path string, written always, or a conditional entry `{"path": "<path>", "ifExists": "<path>"}`, written only when the `ifExists` path exists at the time a plugin is enabled. `ifExists` is expanded like `path`, and it may name the agent's folder or the file itself. Nothing is created for a conditional entry whose `ifExists` path is missing. A conditional entry never makes a command fail: one whose `path` or `ifExists` does not expand to an absolute path is left out of the `targets` that commands and hooks receive, and `enable` skips it. A collision with an existing skill directory fails activation. So does any other failure to write an entry: a symlinked or non-directory parent, a file of another type, missing permissions, or a failed create or write. A conditional entry is the exception: at `enable`, any of these failures for a conditional entry skips that entry: `enable` goes on, removes what it made for it, records nothing for it, and prints one warning line on stderr naming the path and the reason. Any other entry makes `enable`, commands and hooks fail with `Invalid target configuration: <array> entry <index> must be a path or an object {"path", "ifExists"}`. `disable` removes what `enable` wrote, whatever the condition says by then. The bridge removes its own copied files and instruction blocks and preserves edits it finds in them.

The defaults cover the agents T3 0.1.14 drives: the skill folders and instruction files of the agents most installations have are written always, and those of the other agents only when that agent's folder or file exists. One T3 driver has no user-level instruction file, so its agent gets the skills only. An agent installed after a plugin was enabled gets the skills and the block when the plugin is enabled again: disable it, then enable it. The default paths come from each agent's documentation or source; not all of them were run live.

The same file holds `providerCommands`, an object that maps a T3 driver to the command T3 runs for it by default, for example `{"<driver>": "<command>"}`. The defaults cover the drivers that T3 0.1.14 runs through their `binaryPath` setting. Each value is a non-empty string; any other `providerCommands` makes every command and hook fail with `Invalid target configuration: providerCommands`. A key you set in `$T3_BRIDGE_HOME/targets.json` replaces the whole default key, so to add one driver to `providerCommands`, copy the default entries you still need into your file. If removal fails because of filesystem permissions, fix the permissions and retry `disable` or `uninstall`.

`providerSetup`, in the same file, maps a T3 driver to what a plugin needs to install that driver's command and log in to it on another system, such as a container:

~~~json
{
  "providerSetup": {
    "<driver>": {
      "install": "<shell command>",
      "logins": [
        { "id": "<id>", "label": "<text>", "secret": { "env": "<NAME>" }, "hint": "<text>", "url": "https://<page>", "check": "<shell command>" }
      ]
    }
  }
}
~~~

`install` installs the command for a user without root, also over an earlier installation. Each login has an `id`, a `label` for people, and `secret`, which says how the pasted secret is stored: `{"env": "<NAME>"}` in an environment variable, or `{"stdin": "<shell command>"}` by a command that reads it from its standard input. `hint` says in one or two sentences where the user gets the secret, and the optional `url` is the page for it. A login can also have `env`, an object of further environment variables, and `files`, an object that maps a path starting with `~/` to its content: a string, or an object whose keys are set in that JSON file. `check` sends a request to the provider and exits 0 only when the login works. The defaults cover every driver of the default `providerCommands`. An entry in `$T3_BRIDGE_HOME/targets.json` replaces the default entry of that driver, or adds one, and the other drivers keep theirs. A `providerSetup` that is not an object of objects makes every command and hook fail with `Invalid target configuration: providerSetup`; the bridge does not check the entries further.

`githubToken`, in the same file, is an object with a `hint` and a `url` that say how the user creates a GitHub token with the rights a worker needs, for plugins that ask for such a token. A `githubToken` in `$T3_BRIDGE_HOME/targets.json` replaces it. One that is not an object with both as non-empty strings makes every command and hook fail with `Invalid target configuration: githubToken`.

## Commands and hook protocol

    t3-bridge call greeter.hello '{"recipient":"Sam"}'
    t3-bridge emit example.changed '{"file":"notes.md"}'

Every executable receives one JSON request on stdin.

~~~json
{
  "apiVersion": 1,
  "type": "command",
  "name": "greeter.hello",
  "plugin": { "id": "greeter", "dir": "/plugins/greeter", "config": { "greeting": "Hi" } },
  "targets": {
    "skillFolders": ["/home/sam/.agents/skills"],
    "instructionFiles": ["/home/sam/.agents/AGENTS.md"],
    "providerCommands": { "<driver>": "<command>" },
    "providerSetup": { "<driver>": { "install": "<shell command>", "logins": [] } },
    "githubToken": { "hint": "<text>", "url": "https://<page>" }
  },
  "input": { "recipient": "Sam" }
}
~~~

`targets` holds the bridge's [targets](#skills-and-activation) as they apply now: `skillFolders` and `instructionFiles` with every path expanded to an absolute path, each as a string, conditional or not, except an entry that does not expand to an absolute path, which is left out, `providerCommands` and `providerSetup` (each an empty object when neither file sets it), and `githubToken`. It reflects `$T3_BRIDGE_HOME/targets.json`, so a plugin that copies skills or runs a driver's command elsewhere can follow the user's targets.

`plugin.dir` is the directory the plugin runs from, which is also the executable's working directory: its copy in `$T3_BRIDGE_HOME/plugins/<id>`, or, for a plugin enabled by path before t3-bridge copied plugins, the directory it was enabled from. Hook requests carry `type: "hook"` and use `event` in place of `input`. If you omit the CLI's JSON argument, the input or event is an empty object.

Executables run with the caller's environment plus two variables: `T3_BRIDGE_HOME`, the bridge's state folder, and `T3_BRIDGE_CLI`, the absolute path of the bridge's own CLI entry file (`dist/cli.js` in the installed package). A plugin that needs to run the bridge, for example `t3-bridge call` for another plugin's command, runs `T3_BRIDGE_CLI` with its own Node (`process.execPath`), so it does not depend on `t3-bridge` being on `PATH`.

Write exactly one JSON response to stdout, then exit 0. Success is `{"ok":true,"output":"Hi Sam"}`. `output` is optional. Application errors are `{"ok":false,"error":{"message":"Reason"}}`. Send diagnostics to stderr. A nonzero exit, invalid response, more than 1 MiB of stdout or a timeout is a failed invocation. The default timeout is 30 seconds. Set `T3_BRIDGE_TIMEOUT_MS` to change it. A command's `timeoutMs` in the [manifest](#manifest) replaces both for that command. Hooks and scheduled runs keep `T3_BRIDGE_TIMEOUT_MS` or the default.

| Hook name | When it runs | Event payload |
| --- | --- | --- |
| `plugin.enabled` | The enable command succeeds | `pluginId`, `occurredAt` |
| `plugin.disabled` | The disable command succeeds | `pluginId`, `occurredAt` |
| `run.finished` | T3 settles a turn while the bridge is serving | `threadId`, `projectId`, `runId`, `outcome`, `occurredAt` |
| `input.needed` | T3 asks for input while the bridge is serving | `threadId`, `projectId`, `runId`, `requestId`, `kind`, `occurredAt` |
| `schedule` | A five-field cron expression is due while the bridge is serving | `cron`, `occurredAt` |
| Any other declared name | An explicit `emit` command | The supplied JSON |

`enable` runs `plugin.enabled`. Both `disable` and `uninstall` run `plugin.disabled` for the plugins they disable. `emit` dispatches directly to all enabled subscribers. Hooks run independently and failures appear in stderr and `$T3_BRIDGE_HOME/logs/hooks.log`. Cron uses the local timezone. Missed ticks are coalesced and a still-running instance of the same schedule is skipped.

## Outside MCP

Start T3 before running `t3-bridge auth --t3-url <address>`. Open the printed link and approve read-only access. The callback binds to loopback. For a remote bridge, use `auth --callback-port <port>` with a local SSH tunnel forwarding that port, and use a T3 address reachable by both your browser and the bridge. The default base address is `http://127.0.0.1:3773`. You can set `T3_BRIDGE_T3_URL` instead of supplying the flag.

The bridge stores the MCP OAuth credential in `$T3_BRIDGE_HOME/mcp.json`, readable by the current user. For an existing read-only outside MCP token, you can instead supply `T3_BRIDGE_MCP_TOKEN`. A regular `t3 auth session issue` token serves a different API. T3 0.1.14 issues the credential for 30 days and provides no refresh. Run `auth` again when it expires or is revoked. `serve` rereads the credential while polling. Use `serve --local` to run cron without an MCP connection.

The event receiver starts at the current position on first use and saves a cursor per event type to resume. T3 can truncate old events after a long interruption or restart. A crash during a hook can replay the last batch, so hooks that need deduplication can use the run or request ID.

Enable plugins you trust. Executables run with the bridge user's permissions. `plugin check` also runs code from the plugin directory with those permissions.
