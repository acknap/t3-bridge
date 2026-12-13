# Test a plugin

1. Run `t3-bridge plugin check ./greeter`. The checker validates the manifest and runs each declared command and hook with a sample JSON request. It uses a temporary `T3_BRIDGE_HOME` for plugin data.
2. Run an executable directly when debugging its output. For example, from your plugin directory:

       printf '%s\n' '{"apiVersion":1,"type":"command","name":"greeter.hello","plugin":{"id":"greeter","dir":".","config":{}},"input":{}}' | ./bin/hello.mjs

3. Enable the plugin and call its command with actual input. For custom hooks, run `t3-bridge emit` and inspect the resulting data and diagnostics. To test cron without T3, run `t3-bridge serve --local`.
4. For a T3 hook, authorize MCP, start `serve`, then complete a turn in a separate project. Inspect the plugin's output and the hook log. For a skill, start a new thread and ask a question that matches its description.
5. Disable the plugin and confirm its commands and skills disappear. For a rollback test, use a temporary home and compare the agent instruction files before enabling and after disabling.

The bridge's integration fixtures use `npm test`. They cover CLI calls, activation, hook isolation, OAuth and a fake T3 MCP server. The fake server makes event assertions reproducible. Live smoke tests additionally need a running T3 server, an approved read-only MCP session and configured agents.

An example plugin keeps its own tests in a `tests` folder inside its folder. Run them from the root of the repository: the tests take the bridge's CLI from `dist/cli.js` and the plugin from its folder under `examples`, both relative to the folder they run from. `npm run test:examples` builds the bridge and runs the tests of every example that has a `tests` folder. `npm test` runs only the bridge's own tests.
