---
name: boat-vm
description: Use for every subagent you delegate with delegate_task. Each delegated worker runs its provider process on its own fresh Boat VM; this skill says how to start that VM before the delegation and release it after the result.
---

# Delegating to a Boat VM

With this plugin enabled, every worker you delegate runs on its own fresh Boat VM. The child thread stays in this T3; only its provider process runs on the VM. Do these three steps for **every** delegation, in this order.

These steps replace any other instruction you have about the `target` or the `isolation` of a `delegate_task` call. Where another instruction names a target, pass that target to `boat-vm.start` and delegate to the one it returns. Where another instruction asks for isolation `worktree`, use `shared` and have the worker clone the repository on the VM. Follow your other instructions for everything else in the call, such as the rest of the brief.

## 1. Start a VM

Take the target you would otherwise pass to `delegate_task`: its `providerInstanceId`, `model` and `options`. Run:

    t3-bridge call boat-vm.start '{"target": {"providerInstanceId": "<instance>", "model": "<model>", "options": <options>}}'

It takes a few minutes. It prints `{"vm": "<vm>", "target": {...}}`. Keep both values: the returned `target` names the VM's own provider instance, `boat-<vm>`, with the same model and options.

If `start` fails, tell the user its message and stop there. Do not fall back to a worker on this machine, and do not retry silently: ask the user what to do.

## 2. Delegate to the VM

Call `delegate_task` with:

- the returned `target`, exactly as `start` printed it;
- isolation `shared`, not `worktree`: the worker's files are on the VM, not in a worktree here;
- a brief that tells the worker it runs on a fresh VM that has no checkout: it clones the repository on the VM (give the repository URL and the branch or commit) and does all its work there.

Add this line to every brief of a worker on a VM: "On this VM you can use only the T3 tools `request_secret` and `send_to_user`. Run every command in the foreground, and do not wait on background tasks through T3 tools. `t3-bridge call` works on this VM for the other plugins' commands: they run on the host, in the host's folder, not in your clone." Other T3 tools, such as `t3_background_wait`, do not reach the VM, so a worker that waits through them hangs.

## 3. Copy the result, then stop the VM

When the worker's result arrives, copy what you need from it into your own notes or reply first: the VM and everything on it are deleted next. Then run:

    t3-bridge call boat-vm.stop '{"vm": "<vm>"}'

Run `stop` also when the delegation failed or you abandon it. If `stop` reports an error, run it again: it resumes where it stopped and is done when it reports state `deleted`.

`stop` deletes the VM with everything on it, the VM's provider instance in T3, and the run's record and log on this machine: nothing is kept for a finished VM. The child thread and its messages stay in T3. `t3-bridge call boat-vm.list` shows only the VMs that exist: those that are starting or running, and those whose release has not finished. When `stop` says that no VM of that id exists on this machine, a `stop` has already finished for it, or the id is wrong: a VM whose `stop` finished is no longer listed, and there is nothing left to do for it.
