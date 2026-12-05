# Testing plugins

Run the checker against a scaffold, your plugin or the journal example.

```sh
t3-bridge plugin check ./hello
t3-bridge plugin check examples/journal
```

The checker validates the manifest and runs each declared command and hook with a sample JSON request. It supplies a temporary `T3_BRIDGE_HOME`. Plugin executables still have their ordinary user permissions. Use your own temporary working data for any additional state.

For a functional test, enable your plugin, send a custom event, call a command and disable the plugin.

```sh
t3-bridge enable ./hello
t3-bridge emit sample.updated '{"item":42}'
t3-bridge call hello.hello '{"item":42}'
t3-bridge disable hello
```

To test an event-driven plugin, authorize the bridge against a T3 test environment, start `serve` and complete a turn. Verify the side effect, disable the plugin, then complete a second turn and verify the side effect did not recur. For activation, use fresh threads in each mode: a trigger matching the auto skill's description, an unrelated trigger and a manual launch through `t3-bridge run`.

Repository checks run with `npm ci`, `npm run check` and `npm test`. The test suite creates isolated homes and a local MCP fixture.
