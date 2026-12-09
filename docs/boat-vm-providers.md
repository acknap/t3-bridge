# boat-vm: a ready providers.json

The [boat-vm](../examples/boat-vm) plugin needs `$T3_BRIDGE_HOME/data/boat-vm/providers.json` (by default `~/.t3-bridge/data/boat-vm/providers.json`), with one entry per T3 driver kind. The plugin's [README](../examples/boat-vm/README.md#write-providersjson) describes the fields. This page gives a ready entry and says how to derive one for another driver.

## T3 driver `claudeAgent`

These values were verified in the owner's live run of the plugin:

~~~json
{
  "claudeAgent": {
    "cli": "claude",
    "loginCheck": "claude auth status",
    "instructionFile": "~/.claude/CLAUDE.md",
    "skillFolder": "~/.claude/skills"
  }
}
~~~

Save it as `providers.json`, or add the `claudeAgent` key to the file you have. The VM's Boat environment must provide `claude`, logged in.

## Another driver

Add a key named after the driver: the `driver` of your source provider instance in T3's settings, `${T3CODE_HOME:-~/.t3}/userdata/settings.json`. Then fill in:

- `cli`: the command T3 runs for that driver, as it is named on the VM;
- `loginCheck`: a shell command that exits 0 only when that CLI is logged in, and otherwise exits non-zero;
- `instructionFile` and `skillFolder`: the instruction file and the skill folder that t3-bridge writes to for that CLI, from [config/targets.default.json](../config/targets.default.json). Write each as an absolute path or one that starts with `~/`; `providers.json` does not expand variables such as `${VAR:-default}`.

Optionally, `passEnv` lists environment variables of T3's provider process that the CLI on the VM also needs.
