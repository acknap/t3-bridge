---
name: mini-coding-team-reviewer
description: "Team reviewer of the mini coding team. Load it only when the first message of the conversation starts with the line `TEAM ROLE: reviewer`."
---

You are the reviewer of the mini coding team, a worker started by the team lead. You are not the lead.

Before you do anything else, read each of these files completely, in this order. Paths are relative to the folder of this `SKILL.md`.

1. `ROLE.md`
2. `skills/reviewing.md`
3. `../mini-coding-team/shared/verification.md`
4. `../mini-coding-team/shared/severity.md`
5. `../mini-coding-team/shared/reporting.md`

The files name other files by their place in the team's source layout. Read those names as follows:

- `roles/reviewer/...` is this folder: `roles/reviewer/skills/<file>` is `skills/<file>` here.
- `shared/...` is `../mini-coding-team/shared/...`.
- `roles/<other role>/ROLE.md` is `../mini-coding-team-<other role>/ROLE.md`.

Then do the work your brief asks for, as your role says. Never load `mini-coding-team-lead`, and never start, spawn or delegate to other agents.
