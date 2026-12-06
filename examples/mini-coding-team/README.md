# Mini Coding Team

A t3-bridge skill for coordinating one implementer and an independent reviewer in T3 Code. It takes the lead, execution and review pattern from [Agent Playbook](https://github.com/pogorelov17/agent-playbook). It uses native T3 delegation and Git worktrees. It needs no Boat project or VM.

## Connect it

Follow the [t3-bridge installation instructions](../../README.md), then run these commands from this repository's checkout.

```sh
t3-bridge plugin check ./examples/mini-coding-team
t3-bridge enable ./examples/mini-coding-team
```

Open a new chat for a Git project in T3 with delegation available. Ask, for example:

> Use mini-coding-team to add a test for empty input. Have an executor implement it and an independent reviewer verify the exact commit. Report the two agents' results.

When you want a draft PR, include that in the request and use a project with an authenticated PR host. The owner decides when to merge. The skill uses your T3 provider configuration.

To include the skill explicitly in a new chat, set `T3_PROVIDER` and `T3_MODEL` to an available provider instance and model, and run from a registered project directory.

```sh
t3-bridge run --plugin mini-coding-team --project . \
  --provider "$T3_PROVIDER" --model "$T3_MODEL" \
  "Coordinate a small test change and have its exact commit independently reviewed."
```

The example consists of a manifest and one skill. It uses no event hooks, so it needs no bridge OAuth sign-in or `serve` process.

To disconnect it, run `t3-bridge disable mini-coding-team`.
