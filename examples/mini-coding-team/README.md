# Mini coding team

## What it is

With this plugin enabled, every new T3 chat has a team lead. The lead talks with you, clarifies what you want, writes a spec for you to approve and a plan, and hands the work to a small team of workers. The workers are native T3 subagents on the same machine, each in its own Git worktree:

| Role | Does |
| --- | --- |
| scout | Reads the code and answers questions about it, with evidence |
| researcher | Answers questions that need sources outside the repository |
| executor | Implements the plan on a task branch |
| reviewer | Reviews the exact commit against the spec, running the checks itself |
| arbiter | Settles disputes about findings and questions about the spec's meaning |

The lead keeps its own context small: it checks each worker's report by its evidence and gives you the result. Every change gets exactly one reviewer. Role limits are instructions to the agents; nothing enforces them technically.

## Before the first chat

- **T3 installed and running.** You need T3 Code 0.1.13 or later, with its server running on this machine. For example, `npm install --global t3` installs it and `t3 serve` starts it without opening a browser. T3's own documentation is the authority on installing and starting T3.
- **A Git project registered in T3.** Add the project in T3, or from the command line with `t3 project add <path>`, where `<path>` is the folder of the Git repository.
- **A provider and a model for a chat started from the command line.** `t3 thread start` uses the project's default model. When the project has no default model, the command fails until you give both `--provider` and `--model`, for example `t3 thread start --provider <instance> --model <model> <project> "<message>"`.
- **No `auth`, no `serve`.** This plugin needs neither `t3-bridge auth` nor `t3-bridge serve`: it has no hooks, and the agents run its commands themselves. `t3-bridge install` and the `enable` step below are all it needs.

## Enable it

You need t3-bridge installed and on the `PATH` of the shells your agents use (see the [main README](../../README.md)), a Git project registered in T3 Code 0.1.13 or later, and at least one provider. From the t3-bridge checkout:

    t3-bridge plugin check ./examples/mini-coding-team
    t3-bridge enable ./examples/mini-coding-team

The plugin is enabled as `always`: every new chat starts as the lead. `auto` also works (`t3-bridge enable ./examples/mini-coding-team --activation auto`); the agent then decides when to load the team skill. `manual` is not supported, because it installs no skill folders and the workers need their role skills.

## What enabling changes

`enable` writes outside the plugin and outside your project:

- it copies the plugin's seven skill folders into every skill folder listed in `config/targets.default.json` of your t3-bridge checkout;
- with `always`, the default, it adds one marked instruction block, which tells the agent to load the team skill at the start of every conversation, to every instruction file listed there.

A `$T3_BRIDGE_HOME/targets.json` overrides that list (see the [reference](../../docs/reference.md)). These folders and files belong to your user account, not to a project, so the change reaches every agent and every project on the machine. Agent sessions that are already open are affected too, not only new ones. `disable` removes the skill folders and the block again.

## Set up the models

Each worker role uses a model you choose once per machine. In your first chat that needs a worker, the lead reads the models T3 offers, proposes one model and effort per role and asks you to confirm. It recommends, by level:

- executor: a strong coding model, at high effort;
- reviewer: the strongest reasoning model, at high effort;
- scout: a fast, inexpensive model;
- researcher: a strong model, at high effort;
- arbiter: the strongest reasoning model, at the highest effort.

One provider is enough. The lead's own model is the model you pick for the chat; the plugin does not set it.

After you confirm, the lead saves the choice in `$T3_BRIDGE_HOME/data/mini-coding-team/models.json` (by default `~/.t3-bridge/data/mini-coding-team/models.json`). Later chats ask nothing about models. To see the saved models yourself:

    t3-bridge call mini-coding-team.models

## How a chat behaves

- The lead is the default for every request, whatever its subject. It handles discussion, planning and questions that need neither the repository nor outside sources itself.
- Everything else goes to a worker. A question about the code goes to a scout: the lead does not read project files itself by default. A question that needs outside sources goes to a researcher. A request to review an existing commit or pull request goes to a reviewer.
- A change starts with the lead's restatement and questions, then a spec you approve. An executor implements it on a task branch, and one reviewer reviews the exact commit. A finding that still stands after two repair rounds comes back to you with options.
- Each time the lead starts a worker, it tells you the role, the model and the effort in one line.
- A change is delivered as a draft pull request when the project has a remote on which one can be opened, and otherwise as a task branch and commit with its full SHA. Only you merge.

## Change the models

Ask the lead in any chat, for example "change the reviewer's model". It proposes the change and saves it once you confirm. You can also save models from your shell, giving only the roles that change, with the provider instance, model and option ids T3 shows:

    t3-bridge call mini-coding-team.set-models '{"scout": {"providerInstanceId": "<instance>", "model": "<model>", "options": {"<option id>": "<value>"}}}'

## Disable it

    t3-bridge disable mini-coding-team

This removes the skill folders and the instruction block that `enable` added. The saved models stay in `$T3_BRIDGE_HOME/data/mini-coding-team/`, and are used again if you enable the plugin later.
