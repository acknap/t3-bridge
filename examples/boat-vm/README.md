# Boat VM

## What it is

With this plugin enabled, every subagent delegated in a T3 chat runs its provider process on its own fresh Boat VM. The child thread stays in this machine's T3, with its transcript, its MCP tools and its history; only the provider CLI runs on the VM. After the result, the VM is deleted, and nothing is kept for it on this machine.

For each delegation the agent that delegates:

1. runs `t3-bridge call boat-vm.start` with the target it would otherwise use. The plugin creates a VM, copies this machine's skills and instructions to it, adds a T3 provider instance `boat-<vm>` that runs the provider's command on the VM, and waits until T3 has checked that instance, which shows whether the command works and is logged in. It returns the target to delegate to;
2. calls `delegate_task` with that target, isolation `shared`, and a brief that tells the worker to clone the repository on the VM;
3. copies the result, then runs `t3-bridge call boat-vm.stop`, which deletes the VM, the instance and everything else kept for the run.

| Command | Does |
| --- | --- |
| `boat-vm.start` | Input `{"target": {"providerInstanceId", "model", "options"}}`. Creates a VM and returns `{"vm", "target"}`: the same target with `providerInstanceId` `boat-<vm>` |
| `boat-vm.stop` | Input `{"vm"}`. Detaches the instance's T3 sessions, stops its processes, deletes the VM and waits until Boat confirms the deletion; then deletes the provider instance in T3's settings, the run's folder with its relay's log, and its record. After an error, run it again: it resumes where it stopped, and is done when it reports state `deleted`. After that, `stop` fails with `No VM <vm> exists on this machine`: a VM whose `stop` finished is no longer listed |
| `boat-vm.list` | Every run that is starting or running, or whose release has not finished, with its VM, state, provider instance, model, creation time, retirement and deletion |

How the VM reaches T3. T3 hands each provider process its MCP endpoint and a bearer token. That token never leaves this machine: the VM gets an opaque credential of its own process, and a relay process per run forwards the VM's MCP requests through `boat forward --reverse` to a loopback proxy here. The proxy passes only `initialize`, `ping`, `tools/list`, and `tools/call` for `request_secret` and `send_to_user`; it adds T3's token on this side. A secret that `request_secret` delivers as a file is copied to the same path on the VM before the worker gets its answer.

A worker on the VM can also run `t3-bridge call <command> [json]` for the commands of the plugins enabled on this machine: the command runs here, and only its answer goes back to the VM (see [Calling plugin commands from the VM](#calling-plugin-commands-from-the-vm)).

While a T3 thread bound to the run is running, the relay renews the VM with `boat extend`: once at most 15 minutes are left, it extends it to one hour, for at most 12 hours after creation. A VM whose thread is idle ends with its one-hour lifetime if no one stops it.

## Before the first chat

- **Linux, T3 0.1.14 and Node.js 24 or later.** The plugin is written and tested for T3 Code 0.1.14 on Linux.
- **The `boat` and `t3` commands on the T3 service's `PATH`.** The plugin runs `boat` for every VM step and `t3` for session tokens and thread status. When T3 runs as a background service, they must be on the `PATH` its agents get (see [T3 as a background service](../../docs/background-service.md)). Sign in to Boat once with `boat login`.

  Get `boat` from the `boat-cli` releases of [ariana-dot-dev/agent-server](https://github.com/ariana-dot-dev/agent-server/releases), the source t3-boat's Dockerfile downloads it from. The plugin is tested with boat 1.0.105:

      https://github.com/ariana-dot-dev/agent-server/releases/download/boat-cli-v1.0.105/boat-linux-x64
      https://github.com/ariana-dot-dev/agent-server/releases/download/boat-cli-v1.0.105/boat-linux-arm64

  Save the file for your architecture as `boat` in a folder on the T3 service's `PATH` and make it executable (`chmod 755`). t3-boat's Dockerfile checks these SHA-256 sums: `9f2fb5529ad7ca58e4d724bb6bfcd6ff94cb3077a7c12a0941e501aa0e9335ec` for `boat-linux-x64`, `38c250ea83237c4836367684fdfaf5f8e7de2cec15d50b4a6feae6adb863efa7` for `boat-linux-arm64`. Then sign in with `boat login`.
- **A Boat environment that supplies the logins.** Each VM is created in the Boat environment you name in the config below. It must give the VM the provider CLI you use, logged in, and `gh` signed in, so the worker can clone and push. Create and edit environments with `boat env`.
- **No provider data.** You write no provider file: the plugin takes what it needs from T3 and from t3-bridge (below).
- **T3's port.** The plugin talks to T3 on `127.0.0.1:3773` by default. If your T3 listens on another port, set `t3Port`.

### Where the command, the skills and the login status come from

- **The command.** The provider instance `boat-<vm>` runs, on the VM, the command that the source instance (the `providerInstanceId` of the target) runs here: the file name of its `binaryPath` in T3's settings, when it has one. Otherwise it is the `providerCommands` entry for the source instance's driver in t3-bridge's targets: the defaults in [config/targets.default.json](../../config/targets.default.json), or your `$T3_BRIDGE_HOME/targets.json`. When neither gives a command, `start` fails before it creates a VM, with:

      no command is known for T3 driver <driver>: add "providerCommands": {"<driver>": "<command>"} to <T3_BRIDGE_HOME>/targets.json

  Do what it says, with the command T3 runs for that driver. A key in your `targets.json` replaces the whole default key, so copy the default entries you still use into it ([reference](../../docs/reference.md#skills-and-activation)).
- **The skills and instructions.** Every skill folder and instruction file in t3-bridge's targets that exists on this machine is copied to the VM, without the `boat-vm` skill and without the `boat-vm` instruction block. A target under your home folder goes to the same path under the VM user's home folder; any other target goes to the same absolute path on the VM.
- **The login status.** No login command runs. T3 checks the instance `boat-<vm>` as it checks any provider, by running its command on the VM. `start` waits until T3 lists the instance as installed, with the requested model and a finished check. It fails and rolls back when T3 reports the instance as not logged in (auth status `unauthenticated`) or reports status `error`, and quotes T3's message. An auth status `unknown` is accepted.

## Enable it

    t3-bridge enable boat-vm

Then set the Boat environment, and T3's port if it is not 3773, in t3-bridge's config file, `$T3_BRIDGE_HOME/config.json`, by default `~/.t3-bridge/config.json`:

~~~json
{ "plugins": { "boat-vm": { "environment": "<boat environment>", "t3Port": 3773, "passEnv": "" } } }
~~~

| Key | Meaning |
| --- | --- |
| `environment` | The Boat environment new VMs are created in. `start` fails while it is empty |
| `t3Port` | The loopback port of this machine's T3. Default `3773` |
| `passEnv` | Optional. Names of environment variables of T3's provider process that are also passed to the command on the VM, separated by commas or spaces, for example `"<VARIABLE>, <OTHER_VARIABLE>"`. Default `""`. `T3CODE_THREAD_ID` is always passed. `start` fails, before it creates a VM, when a name is not a valid variable name |

 The plugin is enabled as `always`: every chat loads its skill, so the delegating agent uses it for every delegation. The skill's steps replace any other instruction the delegating agent has about the `target` or the `isolation` of a `delegate_task` call: it passes a target that another instruction names to `boat-vm.start`, and uses isolation `shared` where another instruction asks for `worktree`.

## What enabling changes

Like every plugin, `enable` copies the plugin into `~/.t3-bridge/plugins/boat-vm`, its skill folder into every skill folder of `config/targets.default.json`, and adds one marked block to every instruction file listed there; a conditional entry is written only when its agent's folder or file exists (see the [reference](../../docs/reference.md#skills-and-activation) for the details).

Each `start` then changes, outside the plugin:

- T3's settings, `${T3CODE_HOME:-~/.t3}/userdata/settings.json`: it adds the provider instance `boat-<vm>`, whose binary is the plugin's `bin/boat-provider.mjs`. T3 applies the change live, without a restart. Every write replaces the file atomically and keeps all its other keys. `stop` deletes the instance again;
- `~/.t3-bridge/data/boat-vm/runs/`: one record per run (`<vm>.json`) and a folder with its relay's log, files 0600 in folders 0700. `stop` deletes both;
- the VM: `~/.local/bin/t3-bridge`, the script that forwards `t3-bridge call` to this machine, written by every `start` with mode 0755, replacing a file that is there;
- your Boat account: one VM per delegation, of type `small`, named `t3-boat-vm-<random>`, without snapshots.

A `start` that fails at any step deletes its VM, its instance, its folder and its record before it reports the error. When Boat does not confirm the deletion of the VM, the run is not finished: `boat-vm.list` shows it, and `boat-vm.stop` completes it.

Each `start`, each `stop` and `disable` also remove what is left of finished runs, for example by an earlier version of the plugin: their records and folders, and the provider instances of this plugin that have no record. Those are the entries `boat-<vm>` whose variable `BOAT_VM_RUN` names the same VM and whose `binaryPath` is the wrapper in this bridge home, `$T3_BRIDGE_HOME/plugins/boat-vm/bin/boat-provider.mjs`. The entries of a second bridge home that uses the same T3 are left alone.

## Set up the models

The plugin chooses no model. The worker on the VM uses the provider instance's driver, the model and the options of the target the delegating agent passes to `start`. `start` waits until T3 lists `boat-<vm>` with that model, so the provider CLI on the VM must offer it.

## How a chat behaves

- Every delegation runs on a VM. The delegating agent starts the VM, delegates to the returned target with isolation `shared`, and stops the VM after copying the result. A `start` takes about 30 seconds: 25 to 29 seconds were observed in live and manual runs.
- If `start` fails, the delegating agent tells you its message and does not fall back to a worker on this machine.
- The worker starts in an empty folder on the VM and clones the repository the brief names.
- Workers clone the repository on their VM instead of using a worktree on this machine, so each project must be on a host the VM's `gh` can reach.

### Calling plugin commands from the VM

On the VM, `t3-bridge` is a small script that supports only `t3-bridge call <command> [json]`, with the same interface as here: the command's output on stdout, its stderr and `t3-bridge: <message>` errors on stderr, and the same exit code. Any other subcommand fails with `t3-bridge: only "call" works on a worker VM`. It needs only `sh`, `curl` and the core utilities on the VM.

The call runs on this machine, with this machine's logins and plugin data; nothing of them is copied to the VM. It goes through the run's relay, next to the MCP traffic: each provider process gets its own call credential, and the wrapper hands the CLI on the VM the relay's endpoint and that credential in `T3_BRIDGE_CALL_URL` and `T3_BRIDGE_CALL_TOKEN`. The relay accepts a call only with the credential of a provider process that still runs. A call credential is not accepted for MCP requests, and an MCP credential is not accepted for calls.

Here the relay runs `t3-bridge call <command> <json>`:

- every command of every plugin enabled on this machine can be called, except boat-vm's own commands;
- the input must be JSON, at most 128 KiB; nothing else of the request is used, and no environment variable of the VM is passed on;
- the command runs without a terminal, with the time limit `t3-bridge call` applies here: the command's `timeoutMs`, else the bridge's default;
- its folder and `PWD` are the folder T3 gave the worker's provider process here (for a delegation with isolation `shared`, the parent thread's project folder), and `T3CODE_THREAD_ID` is the worker's thread;
- the folder the call was made from on the VM and the VM's ID reach the command as information, in `BOAT_VM_CALLER_DIR` and `BOAT_VM_CALLER_VM`.

The relay log, `~/.t3-bridge/data/boat-vm/runs/<vm>/relay.log`, gets one line per call: the command name, the thread, the exit code and the duration, never the input or the output. `stop` deletes this log with the run's folder. After `stop`, calls are refused; a call in flight at `stop` ends here by its own time limit, and its answer is dropped.

Limitations of calls from the VM:

- a command sees this machine's folder, not the worker's clone on the VM: it gets neither the clone's files nor its git state;
- a command that needs a terminal or a browser fails;
- boat-vm's own commands are refused: `boat-vm.start`, `boat-vm.stop` and `boat-vm.list` cannot be called from a worker VM;
- the VM needs `curl`; without it, `t3-bridge call` fails with `t3-bridge: curl is needed on the VM to forward calls`.

Hooks do not run on the VM. T3's events for a worker's thread happen in this machine's T3, where `t3-bridge serve` handles them as for any thread.

## Change the models

The model is the target the delegating agent passes to `start`.

## Disable it

    t3-bridge disable boat-vm

This removes the skill and the instruction block. Its `plugin.disabled` hook returns at once and starts, in the background, `boat-vm.stop` for every run whose VM is not deleted yet; it logs to `~/.t3-bridge/data/boat-vm/release.log`. Nothing is kept for a run it released. A run whose release failed is not finished: enable the plugin again and run `boat-vm.stop` for it.

## Tests

The plugin's tests are in `tests/` in this folder. [Test a plugin](../../docs/testing.md) says how to run the tests of an example plugin; `npm run test:examples` runs these tests with those of the other examples. To run only this plugin's tests, from the root of the repository:

    npm run build && node --test examples/boat-vm/tests/*.test.mjs

The tests need the built bridge and `sh`. They never reach Boat or a real T3: they run against the stand-ins in `tests/boat-vm-fakes.mjs`, a Boat command whose VMs are local folders, a `t3` command, a provider command for the VMs, and a T3 server. Each test works in its own temporary folder, which it removes when it ends.

## Known limitations

- Linux and T3 0.1.14 only.
- The worker's thread folder is created on the VM at the same path as on this machine (`mkdir -p`, or `sudo -n install -d` when that fails), and the CLI starts there. Provider-specific handling of other workspace folders that a CLI announces later in its session is not done.
- t3-boat's linked mode, a second T3 on the VM linked as a T3 environment, is not ported.
- `request_secret` accepts only the arguments `label`, `reason`, `url`, `placeholder`, `delivery`, `value`, `timeoutMs` and `clientRequestId`; others, such as `fields`, are refused.
- No VM snapshots and no VM reuse: every delegation gets a new VM.
- A driver that T3 does not run through its `binaryPath` setting cannot run on a VM: T3 would not start the plugin's wrapper for it.
- A driver whose logged-out state T3 reports as authenticated passes `start`: the missing login shows only at the worker's first turn, which then fails.
- A worker on a VM reaches only the T3 tools `request_secret` and `send_to_user`. Other T3 tools are unavailable there, for example `t3_background_wait` and the thread tools. So workers must run their commands in the foreground and must not wait on background tasks through T3 tools. The `boat-vm` skill tells the delegating agent to say this in every worker's brief.
- `t3-bridge call` on the VM runs the command on this machine: the command sees this machine's folder, not the worker's clone; a command that needs a terminal or a browser fails; boat-vm's own commands are refused; the VM needs `curl`. No other `t3-bridge` subcommand works on the VM.
