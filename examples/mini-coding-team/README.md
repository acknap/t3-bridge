# Mini Coding Team

A t3-bridge skill for coordinating one implementer and an independent reviewer in T3 Code. It takes the lead, execution and review pattern from [Agent Playbook](https://github.com/pogorelov17/agent-playbook). It uses native T3 delegation and Git worktrees. It needs no Boat project or VM.

## Connect it

Follow the [t3-bridge installation instructions](../../README.md), then run these commands from this repository's checkout.

```sh
t3-bridge plugin check ./examples/mini-coding-team
t3-bridge enable ./examples/mini-coding-team
```

The default activation is `auto`. Open a new chat in a Git project with T3 delegation available. The agent can discover the skill from a request to delegate a change and have it reviewed independently. Ask, for example:

> Use mini-coding-team to add a test for empty input. Have an executor implement it and an independent reviewer verify the exact commit. Report the two agents' results.

When you want a draft PR, include that in the request and use a project with an authenticated PR host. The owner decides when to merge.

## Choose the team models

After enabling, ask in a new chat: **Set up my mini coding team.** The skill proposes options from the models already available in T3 and asks you to choose before the first delegation. It recommends a capable coding model for implementation, a stronger reasoning model for review, and a top reasoning model for arbitration if needed. One provider is enough. The chat's agent is the lead.

The skill can save confirmed choices under `plugins.mini-coding-team` in the bridge's `config.json` for later chats. The keys are `executor`, `reviewer`, `secondReviewer` and `arbiter`; each takes a `provider-instance/model` string. Leave roles you do not need unset.

## Use alongside T3 Boat

Enabling the example installs its skill without adding an always-on instruction block. A chat with T3 Boat configured as its active team still follows that team's instructions. Test this example in a separate T3 project and new chat without the Boat lead configuration.

## Start explicitly

To include the skill explicitly in a new chat, set `T3_PROVIDER` and `T3_MODEL` to an available provider instance and model, and run from a registered project directory.

```sh
t3-bridge run --plugin mini-coding-team --project . \
  --provider "$T3_PROVIDER" --model "$T3_MODEL" \
  "Coordinate a small test change and have its exact commit independently reviewed."
```

The example contains a skill and a command that reads the team model choices. It uses no event hooks, so it needs no bridge OAuth sign-in or `serve` process.

To disconnect it, run `t3-bridge disable mini-coding-team`.
