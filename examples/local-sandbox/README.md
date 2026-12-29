# Local sandbox

Every subagent delegated in a T3 chat runs its provider process in its own Docker container on this machine. With Docker installed, two commands set it up:

    t3-bridge enable local-sandbox
    ~/.t3-bridge/plugins/local-sandbox/bin/setup.mjs

The first enables the plugin. The second prepares the machine, for which it asks for your `sudo` password ([Host setup](#host-setup)), and then asks for your provider, its token or key, and a GitHub token. It installs the provider's command, checks the login with a real request and saves both for every sandbox ([The template](#the-template)). Run them as the user that runs T3, without `sudo`.

Or enable the plugin and ask an agent in a T3 chat to set up local-sandbox: it runs the same steps and asks you only for the secrets.

At any time, this prints one line for Docker, the host setup, the image and the template, each `ok` or with the exact command that fixes it:

    ~/.t3-bridge/plugins/local-sandbox/bin/host-setup.mjs check

If your bridge home is not `~/.t3-bridge`, use its path in these commands, and set `T3_BRIDGE_HOME` when you run the programs in its folder.

## What it is

The child thread stays in this machine's T3, with its transcript and its history; only the provider's command runs in the container. The container and every file in it are deleted when the work ends, or when its lease runs out, so dependencies, build output and caches of a worker do not stay on your disk. Nothing is kept for a finished sandbox: its provider instance in T3's settings and its record go too.

For each delegation the agent that delegates:

1. reads `t3-bridge call local-sandbox.status` and decides whether there is room for another worker;
2. runs `local-sandbox.start` with the target it would otherwise use. The plugin creates a container, fills its home folder, adds a T3 provider instance `sandbox-<id>` that runs the provider's command in the container, and waits until T3 has checked that instance, which shows whether the command works and is logged in;
3. calls `delegate_task` with the returned target, isolation `shared`, and a brief that tells the worker to clone the repository in the sandbox;
4. copies the result, then runs `local-sandbox.stop`.

| Command | Does |
| --- | --- |
| `local-sandbox.status` | Prints the machine's total and available memory, free swap, 1-minute load, CPU count, total and free space of the disk that holds Docker's data, and the number of active sandboxes |
| `local-sandbox.start` | Input `{"target": {"providerInstanceId", "model", "options"}}`. Creates a sandbox and returns `{"sandbox", "target"}`: the same target with `providerInstanceId` `sandbox-<id>`. With `"secrets": ["<name>", …]` beside `target`, the sandbox also gets these stored secrets ([Secrets for one sandbox](#secrets-for-one-sandbox)) |
| `local-sandbox.stop` | Input `{"sandbox"}`. Detaches the instance's T3 sessions and deletes everything of the sandbox: the container, its volumes, its data and lease, its provider instance in T3's settings and its record. After an error, run it again: it does what is left, and is done when it reports state `deleted`. After that, `stop` fails with `No sandbox <id> exists on this machine`: a sandbox whose `stop` finished is no longer listed |
| `local-sandbox.list` | Every sandbox that exists, with its state, provider instance, model, the names of its `secrets`, creation time and deadline: one that is starting (`starting`) or running (`active`), and one whose release has not finished (`ended`) |
| `local-sandbox.logins` | For each driver that can be set up: its command, whether the template holds the command (`inTemplate`), and its logins as `{"id", "label", "hint", "url"}`, where `hint` and `url` say where you get the secret. Also `githubToken`, the same for the GitHub token |
| `local-sandbox.setup` | Input `{"driver", "login", "secretFile"}` and optionally `"githubTokenFile"`, `"gitName"`, `"gitEmail"`. Puts a driver's command and login into the template ([The template](#the-template)). Returns `{"driver", "login", "command", "version", "checked": true}` |
| `local-sandbox.secret-add` | Input `{"name", "file"}` and one of `"env": "<NAME>"`, `"path": "<path>"` and `"github": true`. Stores the value in the file under the name, in place of an earlier one ([Secrets for one sandbox](#secrets-for-one-sandbox)). Returns `{"name", "delivery", "bytes"}` |
| `local-sandbox.secrets` | Every stored secret with its name, its delivery (`{"env": "<NAME>"}`, `{"path": "<path>"}` or `"github"`), its size in `bytes` and the time it was `stored`, never its value |
| `local-sandbox.secret-remove` | Input `{"name"}`. Deletes the secret from the store. A sandbox that already has it keeps its copy until it is deleted |

When Docker, the host setup or the driver's command in the template is missing, `start` fails with the command to run. When only the default image is missing, `start` and `setup` build it again.

## Requirements

- Linux with systemd and cgroup v2, on which you can use `sudo`.
- T3 Code 0.1.14 or later, and Node.js 24 or later.
- Docker Engine from [Docker's own packages](https://docs.docker.com/engine/install/), with its default iptables firewall, and your user in the `docker` group. When something is missing, `host-setup.mjs check` prints the command that installs it or adds you. A new member of the group normally has to log in again; the plugin does not need that, nor a restart of T3.
- The `docker` and `t3` commands on the T3 service's `PATH` (see [T3 as a background service](../../docs/background-service.md)).

Members of the `docker` group can become root on this machine. That holds for you, not for a sandbox: no sandbox can reach Docker.

## Host setup

`host-setup.mjs` is a separate script, because it needs root and `enable` never does. It calls `sudo` itself. Where there is no terminal to ask for the password, `install` and `uninstall` take `--password-file <file>`, a file that holds it. `setup.mjs` runs `install` when it is missing. `install` can be run again at any time, for example after you moved Node.js, and changes this:

| What | Where |
| --- | --- |
| The reaper: every 60 seconds, as your user, it deletes the sandboxes whose lease has run out, and writes the file of [the status page](#the-status-page) | `t3-sandbox-reaper.timer` and `t3-sandbox-reaper.service` in `/etc/systemd/system` |
| The slice all sandboxes share: `CPUWeight=10`, `IOWeight=10`, `MemoryHigh` at the larger of RAM − 6 GiB and half the RAM, `MemoryMax` at the larger of RAM − 4 GiB and three quarters of it | `t3-sandbox.slice`, and `t3.slice.d/t3-sandbox.conf`: systemd puts this slice below `t3.slice`, which needs the same weights for them to count |
| The firewall rules, applied at boot and whenever Docker starts | `t3-sandbox-firewall.service` and `/usr/local/lib/t3-sandbox/firewall.sh` |
| A Docker network of its own | `t3-sandbox`, on the bridge `br-t3sandbox` |
| The default image, built from [image/Dockerfile](image/Dockerfile): Ubuntu 24.04 with git, `gh`, `ssh`, Node.js 24, a C and C++ toolchain, `make` and `rustup` | `t3-sandbox:latest` |

## The template

The template is the home folder every sandbox starts with: the provider's command, its login, a login for `gh` and `git`, and your Git name and e-mail. It lies in `~/.t3-bridge/data/local-sandbox/template`. Each new sandbox gets a copy of it, so no sandbox can change it.

`bin/setup.mjs` fills it from your answers and says before each question where you get the secret, and `local-sandbox.setup` from files that hold the secrets:

    t3-bridge call local-sandbox.logins
    t3-bridge call local-sandbox.setup '{"driver": "<driver>", "login": "<id>", "secretFile": "<file>", "githubTokenFile": "<file>"}'

Both do this in a container that is as closed as a sandbox:

1. install the driver's command;
2. store the secret, in a variable or with the command's own login, as the driver's setup data says;
3. with a GitHub token, log `gh` in and set it up for `git`;
4. set the Git name and e-mail: those you gave, otherwise those of the GitHub account, with its `noreply` address when its e-mail is not public;
5. send a real, short request to the provider, which uses a little of your quota or credit.

Only when every step succeeded, the container's home folder, without `.cache` and `.npm`, becomes the template. Otherwise the template stays as it was, and the error names the step with the tool's own message. The secret appears in no output and no command-line argument, and the files that held it are left alone: delete them yourself.

### The GitHub token

With a GitHub token, workers can read your repositories and open pull requests. Create a fine-grained token on <https://github.com/settings/personal-access-tokens/new>. Select only the repositories the workers need, private ones included, and give it these repository permissions:

| Permission | Access | For |
| --- | --- | --- |
| `Contents` | Read and write | Cloning, and pushing branches |
| `Pull requests` | Read and write | Opening and updating pull requests |
| `Metadata` | Read | Required by the others |
| `Workflows` (optional) | Read and write | Changing workflow files |

Every worker can read this token, so give it no more than that, and an expiry date.

### More drivers and logins

Run the setup once for each driver; it keeps what the template holds. The variables in the template reach every provider's command, so a key you store for one can also be used by another that reads the same variable; the setup prints a note when that is so.

You are responsible for the terms of the provider whose login you store: check that they allow that kind of login for this use. The setup does not check it.

### The manual way

For a login that needs a browser or a device code, or for anything else every worker needs, open a shell in the same kind of container:

    ~/.t3-bridge/plugins/local-sandbox/bin/template.mjs

Install and log in to what is needed, then type `exit`:

    npm install -g <the package of your provider's command>
    <your provider's login command>
    gh auth login
    gh auth setup-git

The home folder you leave becomes the template. Run the command again to add, renew or remove something: it starts from the template you have.

- **Only what you log in to here reaches every sandbox**; a single one can also get [secrets](#secrets-for-one-sandbox) you stored for that. The plugin never copies a login of this machine by itself. Whatever is in the template can be read by every worker and by everything a worker runs, and the internet is open to them: use logins made for this purpose, with as few rights as the work needs.
- **A login that is only an environment variable** goes into the file `~/.config/t3-sandbox/env` in the template, as lines `NAME=value`, without quotes. Every provider process in a sandbox gets these variables.
- **Without a terminal**, the script runs the commands it reads from its input, for example `template.mjs < commands.sh`. It stops at the first command that fails, and then leaves the template as it was.
- **Size.** Every `start` copies the template, so keep out what a worker can do without.

System packages belong in the image, not in the template: there is no `sudo` in a sandbox. To add one, build an image `FROM t3-sandbox:latest` that installs it as `USER root` and ends with `USER agent`, and name it in the config key `image`. An image of your own needs a user `agent` with the home folder `/home/agent`, a folder `/workspace` this user may write, and `sh`, `tar`, `curl` and Node.js on its `PATH`.

`rustup` comes without a toolchain. A repository's `rust-toolchain.toml` brings its own; otherwise a worker runs `rustup default stable`.

## Secrets for one sandbox

What is in the template reaches every worker. A secret that only some workers need, such as a GitHub token with more rights or an SSH key, you store once under a name, and `start` puts it only into the sandboxes it is named for:

    t3-bridge call local-sandbox.secret-add '{"name": "deploy-token", "file": "/path/to/a/file", "env": "DEPLOY_TOKEN"}'
    t3-bridge call local-sandbox.start '{"target": {…}, "secrets": ["deploy-token"]}'

`file` is a file on this machine that holds the value, so the value is in no command line. `secret-add` copies it and leaves the file alone: delete it yourself when you do not need it. The value has 1 byte to 64 KiB, the name has up to 32 lower-case letters, digits and hyphens, and at most 20 secrets are stored. Each secret is delivered in one of three ways:

| Input of `secret-add` | In the sandbox |
| --- | --- |
| `"env": "DEPLOY_TOKEN"` | The environment variable `DEPLOY_TOKEN` of every provider process, and of what it starts. The value is one line; one newline at its end is dropped. `PATH`, `HOME` and names that begin with `T3_` or `T3CODE_` are refused |
| `"path": ".ssh/id_ed25519"` | The file `~/.ssh/id_ed25519` with the same bytes and mode 0600; folders made for it get 0700. The path is relative to the home folder, without `..`, and not below `.config/t3-sandbox` |
| `"github": true` | A GitHub token as the variable `GH_TOKEN`, which `gh` uses, and `git` over HTTPS to `github.com` too. A sandbox without a Git name or e-mail gets that of the token's account, for which `start` asks GitHub: when GitHub refuses the token then, `start` fails |

- **The store** is `~/.t3-bridge/data/local-sandbox/secrets/`, a folder only you can read (0700), with two files (0600) for each secret: its value and its description. It is not part of the template, and no sandbox sees it. `disable` leaves it, as it leaves the template.
- **To replace** a secret, run `secret-add` again with its name; **to remove** it, run `local-sandbox.secret-remove '{"name": "<name>"}'`. Both change the store only: a sandbox that has the secret keeps its copy until it is deleted, and the token or key stays valid until you revoke it where you made it.
- **A sandbox gets its secrets while it starts**, never later. `start` creates nothing when a name is not stored or when two secrets have the same variable or path. The values go in on the standard input of `docker exec`; the sandbox's record and `local-sandbox.list` hold the names only, and the copies go with the sandbox.
- **A worker can use a secret it was given, and could leak it:** it can read the value, everything it runs can too, and the internet is open to it. Name only what the task needs, and use tokens and keys made for this purpose, with few rights and an expiry date. It cannot get a secret it was not given: this plugin's commands are refused in a sandbox.
- **A worker must not pass a secret to `t3-bridge call`.** The command runs on this machine, and its input is visible there in the list of processes.

`ssh` came into the default image together with these commands. An image built before that does not have it: run `host-setup.mjs install` again, which builds the image.

## Drivers

`start` takes the command from the source instance's `binaryPath` in T3's settings, when it has one, and otherwise from the `providerCommands` entry for its driver in t3-bridge's targets: the defaults in [config/targets.default.json](../../config/targets.default.json), or your `$T3_BRIDGE_HOME/targets.json`. The template must hold that command, in `~/.local/bin` or in npm's global folder; `start` refuses otherwise.

How `setup` installs a driver's command, its logins and their check come from the `providerSetup` entries of the same two files ([reference](../../docs/reference.md#skills-and-activation)). An entry in your own file adds a driver or replaces a default one.

This table lists the default entries in the order of that file:

| Entry | Driver, or what is special about it | State |
| --- | --- | --- |
| 1 | | verified live |
| 2 | | setup verified with a rejected test key |
| 3 | T3 starts it as a server with a port and talks to that port: the plugin makes the port reachable on this machine's loopback | setup verified with a rejected test key |
| 4 | `pi`. Gets T3's MCP endpoint as the variables `T3_MCP_URL` and `T3_MCP_BEARER_TOKEN`: the plugin passes both, with the token replaced | setup verified with a rejected test key |
| 5 | `fx` | setup verified with a rejected test key |
| 6 | `kiro` | setup verified with a rejected test key |
| 7 | `muse` | setup verified with a rejected test key |
| 8 | Its command is `agy` | setup verified with a rejected test key |

"Verified live" means that the full setup with a real login and a worker's turn in a sandbox were observed. "Setup verified with a rejected test key" means that the setup installed the real command and that the provider refused a made-up key in the check; nobody has seen it with a real login or run a worker with it yet. The folder T3 starts a provider in does not exist in a sandbox: where an argument or a message to the provider names exactly that folder, it is replaced by `/workspace`. A server that is told the folder over its port still gets this machine's path.

The drivers `cursor` and `acpRegistry` are refused: T3 runs them inside its own process, not as a command. For a driver without an entry, `start` fails and names the line to add.

## Config

In `$T3_BRIDGE_HOME/config.json`, by default `~/.t3-bridge/config.json`:

~~~json
{ "plugins": { "local-sandbox": { "leaseSeconds": 3600 } } }
~~~

| Key | Meaning | Default |
| --- | --- | --- |
| `image` | The Docker image of new sandboxes | `t3-sandbox:latest` |
| `t3Port` | The loopback port of this machine's T3 | `3773` |
| `passEnv` | Names of environment variables of T3's provider process that the command in the sandbox also gets, separated by commas or spaces. `T3CODE_THREAD_ID` is always passed | empty |
| `leaseSeconds` | The lifetime of a new sandbox, and the lifetime a renewal gives it | `3600` |
| `renewBelowSeconds` | A sandbox is renewed when at most this many seconds remain and its thread is running | `900` |
| `maxLifetimeSeconds` | The longest life of a sandbox after its creation | `43200` |
| `dns` | The public DNS servers of the sandboxes. A sandbox cannot use this machine's resolver, because it cannot reach this machine | `1.1.1.1,8.8.8.8` |

A change applies to sandboxes started after it.

## What a worker can reach

- **Files.** The provider and everything it starts run as an ordinary user without any capability, and cannot gain rights. The container's only mount is a read-only folder with the socket of its relay. It sees no file of this machine, and no other sandbox. Of the stored secrets it has only those `start` was told to give it.
- **Network.** The public internet is open. This machine's own addresses, the private ranges `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` and `100.64.0.0/10`, the link-local range `169.254.0.0/16`, the other sandboxes and everything over IPv6 are not reachable.
- **T3.** Only the tools `request_secret` and `send_to_user`, for its own thread. T3's bearer token stays on this machine: the sandbox gets an opaque value, and a relay process per sandbox replaces it here. A secret that `request_secret` delivers as a file is copied to the same path in the sandbox before the worker gets its answer.
- **Plugin commands.** `t3-bridge call <command> [json]` works in a sandbox for the commands of the other plugins enabled on this machine. The command runs here, with this machine's logins and in the folder T3 gave the worker here, not in the worker's clone, and only its answer goes back. It gets the caller's folder and sandbox in `LOCAL_SANDBOX_CALLER_DIR` and `LOCAL_SANDBOX_CALLER`. This plugin's own commands are refused. The JSON input is visible in this machine's list of processes, so it must not hold a secret. So a plugin you enable is open to your workers: enable plugins you trust with what a worker may ask of them.

This protects against what a worker or a dependency it installs does by mistake or on purpose, not against an attack on the Linux kernel or on Docker itself.

## The lease

A sandbox lives for one hour. While a T3 thread bound to it is running, its relay renews it: when at most 15 minutes are left, it gets one hour again. A renewal is not made when it would end more than 12 hours after the creation of the sandbox. The deadline is a file on this machine that the sandbox cannot see. Every minute the reaper deletes, exactly as `stop` does, each sandbox whose deadline has passed, whose deadline record is missing or whose container does not run any more. So a sandbox also goes when its worker crashed, when nobody stopped it, and after a restart of Docker or of the machine.

`journalctl -u t3-sandbox-reaper.service` shows what the reaper did.

## The status page

`page/page.html` shows the sandboxes of this machine: how many there are and how many of them work, the free memory and disk space and the processor use, and for each sandbox its model, the title of its T3 thread, whether that thread is running, and how long its lease still lasts. The card `CPU` shows the processor use in percent, from the figures T3 Code gives of the server, and under it the load and the number of cores (`load 11.04 · 6 cores`); without those figures it shows `–` over the same line. A sandbox without a thread is shown as `Starting…` for the first two minutes after its creation, and as `No thread` from then on. The page only shows: nothing can be started or stopped from it. A desktop add-on that reads plugin pages can display it; `page/page.json` gives such a program the page's label, its icon and the file it reads. Without such a program nothing shows the page, and nothing else depends on it.

The page reads one file, `~/.t3-bridge/data/local-sandbox/page/status.json`. The reaper writes it every minute, and each `start` and each `stop` begins to write it in the background when it is done, so it is a few seconds behind them. The relay of a sandbox begins to write it too, when a worker with a new thread starts there: it looks every 2 seconds, for at most a minute, whether T3 has bound the thread to the sandbox, and then the title of the thread is in the file a few seconds later. Writing it never makes any of them, or a worker, fail or wait. A figure that could not be read is `null` in the file. To write it by hand and see why that fails:

    ~/.t3-bridge/plugins/local-sandbox/bin/write-status.mjs

`thread` is `null` for a sandbox to which no thread is bound. To learn a thread's title and status, the plugin runs `t3 thread show`, which takes about three seconds of processor time for each sandbox, each time the file is written.

## What it changes

Besides what `enable` does for every plugin and what [Host setup](#host-setup) lists:

- T3's settings, `${T3CODE_HOME:-~/.t3}/userdata/settings.json`: `start` adds the provider instance `sandbox-<id>`, which T3 applies without a restart. `stop`, the reaper and a `start` that fails delete it again;
- `~/.t3-bridge/data/local-sandbox/`: the template, the stored [secrets](#secrets-for-one-sandbox) in `secrets/`, and for each sandbox that exists a record and a folder in `runs/` and its lease. The release of a sandbox deletes its record, folder and lease. `page/status.json` there is the file of [the status page](#the-status-page).

Each `start`, each `stop`, each run of the reaper and `disable` also remove what is left of finished sandboxes, for example by an earlier version of the plugin: their records, and the provider instances of this plugin that have no record. Those are the entries `sandbox-<id>` whose variable `T3_SANDBOX_RUN` names the same id and whose `binaryPath` is the wrapper in this bridge home, `$T3_BRIDGE_HOME/plugins/local-sandbox/bin/sandbox-provider.mjs`. The entries of a second bridge home that uses the same T3 are left alone.

The skill folders and instruction files of t3-bridge's targets that exist here are copied into each sandbox, without this plugin's own skill and block.

## Limits

- No limit applies to a single sandbox: one worker can take the memory and the processor time that all sandboxes share, and can fill the disk. When the sandboxes together reach the slice's memory limit, processes in them are ended first.
- Sandboxes share no package cache: each one downloads its dependencies.
- The rules know this machine's own addresses. If a router outside it forwards a public address back to this machine, a sandbox reaches it there as anyone on the internet does.
- `request_secret` accepts only the arguments `label`, `reason`, `url`, `placeholder`, `delivery`, `value`, `timeoutMs` and `clientRequestId`.
- A provider whose logged-out state T3 reports as logged in passes `start`; its first turn then fails.
- Hooks do not run in a sandbox: T3's events for a worker's thread happen in this machine's T3.

## Remove it

Stop your sandboxes (`t3-bridge call local-sandbox.list` shows them), then:

    ~/.t3-bridge/plugins/local-sandbox/bin/host-setup.mjs uninstall
    t3-bridge disable local-sandbox

`uninstall` removes the units, the slice, the firewall rules, the network and the default image, and leaves Docker installed; it refuses while a sandbox exists. `disable` removes the skill, the instruction block and the plugin's copy, and stops sandboxes that still run, in the background (`~/.t3-bridge/data/local-sandbox/release.log`). The template with its logins and the stored secrets in `secrets/` stay in `~/.t3-bridge/data/local-sandbox`: delete that folder yourself, once `release.log` shows that every sandbox was released. To delete only the secrets, delete its folder `secrets`.

## Tests

From the root of the repository:

    npm run build && node --test examples/local-sandbox/tests/*.test.mjs

They never reach Docker, systemd, `sudo` or a real T3: they run against the stand-ins in `tests/fakes.mjs`, in temporary folders.
