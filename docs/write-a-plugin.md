# Write your first plugin

Use Node.js 24+ and the bridge CLI from the [installation instructions](../README.md). Run these commands in a directory where you want to keep the plugin. The bridge reads this directory on each invocation.

    t3-bridge plugin new greeter
    t3-bridge plugin check ./greeter
    t3-bridge enable ./greeter
    t3-bridge call greeter.hello

The last command prints `Hello from greeter`. The scaffold gives you three files.

| File | Purpose |
| --- | --- |
| `greeter/plugin.json` | Declares the skill, command and hook |
| `greeter/skills/greeter/SKILL.md` | Tells the agent when to run the command |
| `greeter/bin/hello.mjs` | Reads the JSON request and writes the JSON response |

Open a new T3 chat and ask it to use the greeter greeting. With automatic skill discovery, the skill tells the agent to invoke `t3-bridge call greeter.hello`. The command needs to be on PATH in the agent's shell: see step 2 of the [installation](../README.md#install), and [T3 as a background service](background-service.md) if T3 runs as one.

Edit `bin/hello.mjs` to change the returned greeting, then repeat `plugin check` and `call`. Executables can use any language available on your machine, and must have execute permission and a shebang when they are scripts. Keep logs on stderr so stdout contains only the JSON response.

The scaffold also declares a `run.finished` hook. It receives the event after T3 settles a turn. Approve access with `t3-bridge auth` and run `t3-bridge serve` to receive those events. Add handling for `request.type === "hook"` in the executable to make it react. See the [journal executable](../examples/journal/bin/journal.mjs) for an example that stores a record locally.

To start a chat with the skill in its first message, set `T3_PROVIDER` and `T3_MODEL` to a provider instance ID and model slug on your T3 server. From a project registered with T3, run:

    t3-bridge run --plugin greeter --project . --provider "$T3_PROVIDER" --model "$T3_MODEL" "Use the greeter greeting."

The explicit provider and model also work when the project has no default model.

Disable the plugin when you're done:

    t3-bridge disable greeter

Use `t3-bridge enable greeter` to reactivate the same local plugin by ID.
