---
name: local-sandbox
description: Use for every subagent you delegate with delegate_task. Each delegated worker runs its provider process in its own Docker container on this machine; this skill says how to start that sandbox before the delegation, how to release it after the result, and how to set the plugin up the first time.
---

# Delegating to a local sandbox

With this plugin enabled, every worker you delegate runs in its own sandbox: a fresh Docker container on this machine. The child thread stays in this T3; only its provider process runs in the sandbox. Do these four steps for **every** delegation, in this order.

These steps replace any other instruction you have about the `target` or the `isolation` of a `delegate_task` call. Where another instruction names a target, pass that target to `local-sandbox.start` and delegate to the one it returns. Where another instruction asks for isolation `worktree`, use `shared` and have the worker clone the repository in the sandbox. Follow your other instructions for everything else in the call, such as the rest of the brief.

## 1. Read what this machine has free

    t3-bridge call local-sandbox.status

It prints the memory, swap, load, CPU count and disk space of this machine and the number of active sandboxes. A sandbox has no limit of its own, and `start` does not refuse for lack of resources: you decide. Judge what the work needs; a build or a test suite often takes 2 GiB of memory and several GiB of disk. When it does not fit, wait until one of your running workers has finished and stop its sandbox first. When nothing of yours is running and it still does not fit, tell the user.

## 2. Start a sandbox

Take the target you would otherwise pass to `delegate_task`: its `providerInstanceId`, `model` and `options`. Run:

    t3-bridge call local-sandbox.start '{"target": {"providerInstanceId": "<instance>", "model": "<model>", "options": <options>}}'

It takes some seconds, up to a few minutes. It prints `{"sandbox": "<id>", "target": {...}}`. Keep both values: the returned `target` names the sandbox's own provider instance, `sandbox-<id>`, with the same model and options.

When the worker's task needs a secret that is stored on this machine, name it beside `target`: `"secrets": ["<name>", …]`. Leave `secrets` out otherwise. See [Secrets for one sandbox](#secrets-for-one-sandbox).

If `start` fails because something is not set up, its message begins with `Docker:`, `Host setup:`, `Image:` or `Template:`: tell the user, and do [the first setup](#the-first-setup). If it fails for another reason, tell the user its message and stop there. Do not fall back to a worker outside a sandbox, and do not retry silently: ask the user what to do.

## 3. Delegate to the sandbox

Call `delegate_task` with:

- the returned `target`, exactly as `start` printed it;
- isolation `shared`, not `worktree`: the worker's files are in the sandbox, not in a worktree here;
- a brief that tells the worker it runs in a fresh sandbox that has no checkout: it clones the repository there (give the repository URL and the branch or commit), does all its work there, and delivers by pushing a branch, because everything in the sandbox is deleted afterwards.

Add this line to every brief of a worker in a sandbox: "In this sandbox you can use only the T3 tools `request_secret` and `send_to_user`. Run every command in the foreground, and do not wait on background tasks through T3 tools. There is no `sudo`, and no service of the host or of its local network can be reached. `t3-bridge call` works here for the other plugins' commands: they run on the host, in the host's folder, not in your clone." Other T3 tools, such as `t3_background_wait`, do not reach the sandbox, so a worker that waits through them hangs.

## 4. Copy the result, then stop the sandbox

When the worker's result arrives, copy what you need from it into your own notes or reply first: the sandbox and everything in it are deleted next. Then run:

    t3-bridge call local-sandbox.stop '{"sandbox": "<id>"}'

Run `stop` also when the delegation failed or you abandon it. If `stop` reports an error, run it again: it does only what is left, and is done when it reports state `deleted`.

`stop` deletes the container with every file in it, the sandbox's provider instance in T3 and its record: nothing is kept for a finished sandbox. The child thread and its messages stay in T3. `t3-bridge call local-sandbox.list` shows only the sandboxes that exist: those that are starting or running, and those whose release has not finished. When `stop` says that no sandbox of that id exists on this machine, a `stop` or the lease has already released it, or the id is wrong: a sandbox whose `stop` finished is no longer listed, and there is nothing left to do for it.

A sandbox that nobody stops is deleted too: one hour after its start, or, while its thread is running, at the latest twelve hours after it (the defaults). Do not rely on that: a sandbox you leave behind takes memory and disk space from the next one.

## Secrets for one sandbox

A token or key that only some workers need is stored on this machine under a name, once, and you name it when you start a sandbox that needs it. No other sandbox gets it. `t3-bridge call local-sandbox.secrets` lists the stored ones with their delivery, never a value.

**Give a sandbox only what its task needs.** Name in `start` only the secrets the worker's task needs, and tell the worker in its brief what it has, never the value: read the `delivery` in the list and add the line that fits.

- `{"env": "<NAME>"}`: "The environment variable `<NAME>` holds <what it is for>."
- `{"path": "<path>"}`: "The file `~/<path>` holds <what it is for>."
- `"github"`: "`gh`, and `git` over HTTPS to github.com, are logged in through the environment variable `GH_TOKEN`."

Add to each: "Never print this secret, never write it to a file you commit, and never put it into the input of a `t3-bridge call`: that input is visible in the host's list of processes."

A running sandbox cannot get a secret. When a worker lacks one, stop its sandbox and start another.

**Store a secret only when the user asks for it.** The value comes in one of two ways, and in no other:

- the user types it into a `request_secret` card with `delivery` `file`, one card for each secret; the file you get back is the `file` below;
- it is in a file on this machine whose path the user named in the chat.

Never take a file you chose yourself, and never a value pasted into the chat: ask the user to type it into a card instead. The rule for the template stays: never copy a login of this machine into the template.

Store it with exactly one way of delivery, the one the user's purpose needs: a variable, a file below the home folder of the sandbox, or a GitHub token for `git` and `gh`:

    t3-bridge call local-sandbox.secret-add '{"name": "<name>", "file": "<absolute path>", "env": "<NAME>"}'
    t3-bridge call local-sandbox.secret-add '{"name": "<name>", "file": "<absolute path>", "path": "<path below the home folder>"}'
    t3-bridge call local-sandbox.secret-add '{"name": "<name>", "file": "<absolute path>", "github": true}'

A name has lower-case letters, digits and hyphens. A stored secret of the same name is replaced, so look at the list first. When `secret-add` has succeeded, delete the card's file; leave a file the user named where it is.

When the user no longer wants a secret stored, run `t3-bridge call local-sandbox.secret-remove '{"name": "<name>"}'`. A running sandbox keeps its copy until you stop it.

## The first setup

Do this when `local-sandbox.start` fails because something is not set up, or when the user asks you to set the plugin up or to add a login. You run the commands; the user only gives the secrets.

The secrets come only from the user, through `request_secret`. **Never copy a login of this machine** into the template, never read one to use it here, and never ask the user to paste a secret into the chat. What is in the template can be read by every worker, so the user decides what goes in.

1. **Prepare the machine.** The host setup is a program in the plugin's folder, by default:

        ~/.t3-bridge/plugins/local-sandbox/bin/host-setup.mjs check
        ~/.t3-bridge/plugins/local-sandbox/bin/host-setup.mjs install

   `check` prints a line for Docker, the host setup, the image and the template. When the `Docker` line is not `ok`, give the user the command it names and wait: you do not install Docker. When the `Host setup` line is not `ok`, run `install`; it builds the image, so give the command at least ten minutes. It calls `sudo`: first run `sudo -n true`, and when that fails, tell the user that you need the `sudo` password for this and that a message in the chat closes an open card, ask for it with `request_secret` (`delivery` `file`) and add `--password-file <the file you got>` to `install`.

2. **Read the logins.**

        t3-bridge call local-sandbox.logins

   Under `drivers` it lists each driver with its command, whether the template holds that command already, and its logins (`id`, `label`, `hint` and `url`). Under `githubToken` it has the `hint` and `url` for the GitHub token. Take the driver of the provider instance you want to delegate to. When it has more than one login, ask the user which one to use; do not choose for them.

3. **Tell the user where the secrets come from.** Before you open any card, write in the chat:

   - for each secret, its `hint` and `url`: the chosen login's, and the GitHub token's, with which workers clone and push. The GitHub token is optional; ask whether they want to give one;
   - that they do not write in the chat while a card is open, because a message in the chat closes the card. Questions come before the first card or between two cards.

   Show this in full with `send_to_user`, or end your turn with it, and go on when the user is ready.

4. **Ask for the secrets, one card at a time.** Ask for each secret in its own `request_secret` card: `delivery` `file`, the login's `label` as `label`, its `url` as `url`, and in `reason` that every worker can read it. Never put two secrets in one card with `fields`. Open the card for the GitHub token only when the first one has come back with its file. When a card comes back cancelled, ask what the user needs, then open that card again.

5. **Run the setup** with the paths of the files you got. Leave `githubTokenFile` out when there is none. `gitName` and `gitEmail` are optional: without them the Git identity comes from the GitHub account.

        t3-bridge call local-sandbox.setup '{"driver": "<driver>", "login": "<id>", "secretFile": "<file>", "githubTokenFile": "<file>"}'

   It installs the command, stores the login and checks it with a real request, so give the command at least ten minutes. When it fails, the template is as it was before, and the message names the step: tell the user what it says. After a failed `check` step the secret is wrong or has expired: ask for a new one. After a failed `install` step, try it again once.

6. **Repeat `local-sandbox.start`** as in step 2 of a delegation.

Run steps 2 to 5 again for each further driver or login; every run keeps what the template holds.
