# Write your first plugin

Install the CLI using the [README](../README.md), then start in a directory where you want to keep the plugin.

```sh
t3-bridge plugin new hello
t3-bridge plugin check ./hello
t3-bridge enable ./hello
t3-bridge call hello.hello '{}'
```

The command prints `Hello from hello!`. Open `hello/plugin.json` to see the command and lifecycle hook. Both point to `hello/hello.mjs`, which reads a single JSON request and responds with JSON. Change its output and call the command again.

Open `hello/skills/hello/SKILL.md` and customize the description and instructions. Run the following to reinstall the skill after changing it.

```sh
t3-bridge disable hello
t3-bridge plugin check ./hello
t3-bridge enable ./hello
```

In a new T3 chat, ask the agent to try the sample plugin and report its greeting. The skill describes when to run the command. You can also send the entry skill explicitly from a directory registered as a T3 project.

```sh
t3-bridge run --plugin hello --project . "Run the sample command and report its greeting."
```

Use `t3-bridge disable hello` when you finish. The source folder stays available for further editing.
