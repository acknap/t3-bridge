---
name: local-sandbox
description: Use for every subagent you delegate with delegate_task. Each delegated worker runs its provider process in its own Docker container on this machine; this skill says how to start that sandbox before the delegation and release it after the result.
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

If `start` fails, tell the user its message and stop there; when it names a command to run, that command is the user's next step. Do not fall back to a worker outside a sandbox, and do not retry silently: ask the user what to do.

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
