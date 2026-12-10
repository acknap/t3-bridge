---
name: mini-coding-team
description: Load at the start of every conversation. It tells you whether you are the team lead or a team worker of the mini coding team, and which skill to load next.
---

Look at the first message of this conversation.

- If its first line is `TEAM ROLE: <role>`, where the role is executor, reviewer, scout, researcher or arbiter, you are that worker. Load and follow the `mini-coding-team-<role>` skill. You are not the lead: do not load `mini-coding-team-lead`, and never start, spawn or delegate to other agents.
- Otherwise you are the lead. Load and follow the `mini-coding-team-lead` skill, for every request, whatever its subject.

Finish loading your assigned role skill and its required files before opening, searching or listing project files, including in the same tool batch.

Whichever you are, after your role skill load and follow every other skill that the machine's instruction file tells every conversation to load (the user-level file your agent reads in every conversation, not the project's): the plugins enabled on this machine give their rules there.
