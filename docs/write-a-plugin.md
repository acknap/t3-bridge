# Write your first plugin

Use Node.js 24 or later and the bridge CLI from the [installation instructions](../README.md). Run these commands in a directory where you want to keep the plugin. `enable` copies the plugin's directory into `$T3_BRIDGE_HOME/plugins` (by default `~/.t3-bridge/plugins`), and the bridge runs the plugin from that copy.

    t3-bridge plugin new greeter
    t3-bridge plugin check ./greeter
    t3-bridge enable ./greeter
    t3-bridge call greeter.hello

`plugin new` creates the plugin's folder in the current directory. To create it in another folder, name that folder with `--dir`: `t3-bridge plugin new <id> --dir <parent>` creates `<parent>/<id>`. The folder `<parent>` must exist.

The last command prints `Hello from greeter`. The scaffold gives you three files.

| File | Purpose |
| --- | --- |
| `greeter/plugin.json` | Declares the skill, command and hook |
| `greeter/skills/greeter/SKILL.md` | Tells the agent when to run the command |
| `greeter/bin/hello.mjs` | Reads the JSON request and writes the JSON response |

Open a new T3 chat and ask it to use the greeter greeting. With automatic skill discovery, the skill tells the agent to invoke `t3-bridge call greeter.hello`. The command needs to be on PATH in the agent's shell: `install.sh` sees to that (see the [installation](../README.md#install)), and [T3 as a background service](background-service.md) explains it if T3 runs as one.

Edit `bin/hello.mjs` to change the returned greeting, then repeat `plugin check`. The enabled plugin is a copy, so run `t3-bridge disable greeter` and `t3-bridge enable ./greeter` to use the change, then `call` again. Executables can use any language available on your machine, and must have execute permission and a shebang when they are scripts. Keep logs on stderr so stdout contains only the JSON response.

The scaffold also declares a `run.finished` hook. It receives the event after T3 settles a turn. Approve access with `t3-bridge auth` and run `t3-bridge serve` to receive those events. Add handling for `request.type === "hook"` in the executable to make it react. The [hook protocol](reference.md#commands-and-hook-protocol) lists each hook's event payload.

To start a chat with the skill in its first message, set `T3_PROVIDER` and `T3_MODEL` to a provider instance ID and model slug on your T3 server. From a project registered with T3, run:

    t3-bridge run --plugin greeter --project . --provider "$T3_PROVIDER" --model "$T3_MODEL" "Use the greeter greeting."

The explicit provider and model also work when the project has no default model.

Disable the plugin when you're done:

    t3-bridge disable greeter

Use `t3-bridge enable greeter` to reactivate the same local plugin by ID.

## Load the skill in every chat

To have every agent load the skill without being asked, set `"activation": "always"` and `"entrySkill": "greeter"` in `plugin.json`, then run `t3-bridge disable greeter` and `t3-bridge enable ./greeter`. `enable` then adds a marked block to each instruction file the agents read. The block holds this line, with `<entrySkill>` replaced by `greeter`:

    At the start of every conversation, and again whenever the conversation has been compacted or continues from a summary, load and follow the <entrySkill> skill. Every agent does this, including one that another agent started with a task of its own: load the skill before you begin that task.

The skill is loaded once, and a long conversation can lose it. For a short rule that should stay in front of the agent for the whole conversation, add `instruction` to `plugin.json`, for example `"instruction": "Greet in the language of the conversation."`. It is a string of 1 to 400 characters after leading and trailing spaces are trimmed, on a single line (it contains neither a line feed `\n` nor a carriage return `\r`), that contains neither `<!--` nor `-->`; `plugin check` rejects any other value with a message that names `instruction` and the rule it breaks. The bridge writes the trimmed text in the block on the line after the line above, and only for an `always` plugin. `disable` removes the whole block. The [reference](reference.md#skills-and-activation) has the details.
