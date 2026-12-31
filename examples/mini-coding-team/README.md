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

- **T3 installed and running.** You need T3 Code 0.1.14 or later, with its server running on this machine. For example, `npm install --global t3` installs it and `t3 serve` starts it without opening a browser. T3's own documentation is the authority on installing and starting T3.
- **A Git project registered in T3.** Add the project in T3, or from the command line with `t3 project add <path>`, where `<path>` is the folder of the Git repository.
- **The project's own toolchain on this machine.** Workers build and test the project here, so install what the project needs to build and run its tests, for example `python3-venv` and `pip` for a Python project, or Node.js and npm for a JavaScript project.
- **At least one commit in the project.** Without a commit, workers do not get their own worktrees. In a new repository, make a first commit before the first chat, for example `git commit --allow-empty -m "Initial commit"`.
- **For pull requests, the host's CLI signed in.** The executor can open a draft pull request for a change only when the project has a remote and the command-line tool of that remote's host is installed and signed in on this machine, for example GitHub CLI (`gh auth login`) for a repository on GitHub, or the CLI of your other host. Without it, the lead tells you why no pull request was opened and asks you how to fix it (see "How a chat behaves").
- **A provider and a model for a chat started from the command line.** `t3 thread start` uses the project's default model. When the project has no default model, the command fails until you give both `--provider` and `--model`, for example `t3 thread start --provider <instance> --model <model> <project> "<message>"`.
- **No `auth`, no `serve`.** This plugin needs neither `t3-bridge auth` nor `t3-bridge serve`: it has no hooks, and the agents run its commands themselves. Installing t3-bridge and the `enable` step below are all it needs.

## Enable it

You need t3-bridge installed and on the `PATH` of the shells your agents use (see the [main README](../../README.md)), a Git project registered in T3 Code 0.1.14 or later, and at least one provider. The plugin ships with t3-bridge, so its name is enough:

    t3-bridge enable mini-coding-team

The plugin is enabled as `always`: every new chat starts as the lead. `auto` also works (`t3-bridge enable mini-coding-team --activation auto`); the agent then decides when to load the team skill. `manual` is not supported, because it installs no skill folders and the workers need their role skills.

## What enabling changes

`enable` writes outside the plugin and outside your project:

- it copies the plugin into `~/.t3-bridge/plugins/mini-coding-team`, from where t3-bridge runs it;
- it copies the plugin's seven skill folders into the skill folders listed in `config/targets.default.json`;
- with `always`, the default, it adds one marked instruction block, which tells the agent to load the team skill at the start of every conversation, to the instruction files listed there, and creates a listed file that does not exist yet;
- a conditional entry of that list is written only when its agent's folder or file exists, so nothing is created for an agent that is not installed.

`config/targets.default.json` is read from the installed t3-bridge package. A `$T3_BRIDGE_HOME/targets.json` overrides that list (see the [reference](../../docs/reference.md)). These folders and files belong to your user account, not to a project, so the change reaches every agent and every project on the machine. Agent sessions that are already open are affected too, not only new ones. `disable` removes the skill folders, the block, the files it created and the copy again.

## Set up the models

Each worker role uses a model you choose once per machine. In your first chat that needs a worker, the lead reads the models T3 offers, proposes one model and effort per role and asks you to confirm. It recommends, by level:

- executor: a strong coding model, at high effort;
- reviewer: the strongest reasoning model, at high effort;
- scout: a fast, inexpensive model, at an effort above its lowest;
- researcher: a strong model, at high effort;
- arbiter: the strongest reasoning model, at the highest effort.

One provider is enough. The lead's own model is the model you pick for the chat; the plugin does not set it.

After you confirm, the lead saves the choice in `$T3_BRIDGE_HOME/data/mini-coding-team/models.json` (by default `~/.t3-bridge/data/mini-coding-team/models.json`). Later chats ask nothing about models. To see the saved models yourself:

    t3-bridge call mini-coding-team.models

## Choose who merges

The setting `owner-review` says whether you review finished pull requests yourself. You choose it once per machine; it applies to every project and every chat.

- `yes`: the lead gives you a draft pull request that the team's reviewer approved, and only you merge.
- `no`: as soon as the team's reviewer approved a pull request, and any check that only you can perform has passed, the lead marks it ready, merges it into its base branch with a merge commit and deletes the task branch. Then it reports to you: the pull request, the merge commit, each acceptance criterion with its evidence, the reviewer's verdict and the known limitations, from which you pick later tasks. The lead does not merge while a hosted check is running, or when one failed, when the branch conflicts with its base branch, or when the host refuses the merge.

You can make the choice right after enabling the plugin:

    t3-bridge call mini-coding-team.set-owner-review '{"owner-review": "no"}'

It prints the saved setting, `{"owner-review":"no"}`. Any value other than `yes` and `no` is refused. To see the saved setting, which is `null` when you have not chosen yet:

    t3-bridge call mini-coding-team.owner-review

If you have not chosen, the lead asks you once, when the first pull request is ready, and saves your answer. When a value is saved, it asks nothing about it. To change the setting, tell the lead in any chat, or run the first command again with the other value. It is saved in `$T3_BRIDGE_HOME/data/mini-coding-team/settings.json`.

With `no`, these still come to you:

- the approval of the spec, before any implementation starts;
- the checks that only you can perform;
- a significant finding that still stands after two repair rounds. If you then choose to merge anyway, the lead merges;
- a change beyond the scope you approved;
- a delivery that is blocked, for example because the host refuses the merge;
- a pull request that could not be opened.

## How a chat behaves

- The lead is the default for every request, whatever its subject. It handles discussion, planning and questions that need neither the repository nor outside sources itself.
- Everything else goes to a worker. A question about the code goes to a scout: the lead does not read project files itself by default. A question that needs outside sources goes to a researcher. A request to review an existing commit or pull request goes to a reviewer.
- A change starts with the lead's restatement and questions, then a spec you approve. An executor implements it on a task branch, and one reviewer reviews the exact commit. The lead itself never changes project files, commits or runs project commands: every change, however small, and every repair after a review, is made by an executor. The one exception is no change to files: with `owner-review: no`, the lead itself marks an approved pull request ready, merges it and deletes its branch. A finding that still stands after two repair rounds comes back to you with options.
- Each time the lead starts a worker, it tells you the role, the model and the effort in one line.
- A change is delivered as a draft pull request that the executor opens on the host of the project's remote; its description holds the spec and, folded at its end, the plan, which is for the team; you do not need to read it. The executor always tries to open the pull request first; when it opens, nobody asks you anything about opening it. After the reviewer approves, the `owner-review` setting decides (see "Choose who merges"): with `yes`, the lead gives you the link to the pull request, ready for merge, and only you merge; with `no`, the lead merges it, deletes the task branch and reports to you.
- When the pull request cannot be opened (no remote, a remote that is not on a pull-request host, no CLI for the host, or the CLI not signed in), the lead tells you the reason and asks you how to fix it, with the options that fit the reason: connect the host's command-line tool and sign in (for example `gh auth login` for GitHub, or your host's tool); put the project on a hosted repository (create one or point the remote at an existing one, and push); or keep the task branch and its full commit SHA. Nothing is connected, created or pushed before your answer. An executor then carries out your choice, shows you any sign-in step only you can do, and opens the pull request; the lead gives you its link.

## Change the models

Ask the lead in any chat, for example "change the reviewer's model". It proposes the change and saves it once you confirm. You can also save models from your shell, giving only the roles that change, with the provider instance, model and option ids T3 shows:

    t3-bridge call mini-coding-team.set-models '{"scout": {"providerInstanceId": "<instance>", "model": "<model>", "options": {"<option id>": "<value>"}}}'

## Disable it

    t3-bridge disable mini-coding-team

This removes the skill folders and the instruction block that `enable` added. The saved models and the saved `owner-review` setting stay in `$T3_BRIDGE_HOME/data/mini-coding-team/`, and are used again if you enable the plugin later.

## Tests

The plugin's tests are in `tests/` in this folder. [Test a plugin](../../docs/testing.md) says how to run the tests of an example plugin; `npm run test:examples` runs these tests with those of the other examples. To run only this plugin's tests, from the root of the repository:

    npm run build && node --test examples/mini-coding-team/tests/*.test.mjs

The tests need only the built bridge. They check the plugin with `t3-bridge plugin check`, then enable it in a temporary home, save models with `mini-coding-team.set-models`, and read, save and refuse values of the `owner-review` setting.
