# Writing a spec

The spec says what will be true when the work is done, and how anyone can check it. It is read by workers who were not in your conversation with the owner: anything not in the spec does not exist for them.

## Template

```markdown
# Spec: <short title>   (version 1)

**Goal.** One or two sentences: what changes for whom, and why.

**Non-goals.** What this work deliberately does not do, including tempting adjacent improvements.

**Decisions.**
1. <Decision the owner took, stated as a fact.> (Reason, if not obvious.)
2. ...

**Threat model and quality bar.**
- Project class: <prototype | internal tool | handles money or secrets>.
- Trusted: <for example the local machine, the project's own files, the responses of named external services>.
- Out of scope: <failures and actors this work does not defend against>.
- Required tests: <the tests the change must have>.
(If the owner gives no answer: the local machine and the project's own files are trusted; injected I/O faults are out of scope.)

**Normal use.**
- In normal use: <the commands, workflows, users and conditions the change must handle>.
- Outside normal use: <the conditions it does not have to handle>.
(If the owner gives no answer: normal use is the documented commands and workflows, run one at a time by one user on the trusted machine; manual edits of the tool's own state files, killing the tool mid-operation, concurrent invocations of the tool and injected I/O faults are outside.)

**Live environment:** <where the real system runs and how a worker reaches it; for a change that uses only the repository and its tests, the repository checkout itself>.

**Acceptance criteria.**
1. <Observable outcome.>
   Check: `<exact command>` → <what output or exit status means it passed>.
2. <Observable outcome.>
   Manual check: <steps a person performs> → <what they must see>.
3. <Observable outcome in the real system.>
   Live check: <steps in the live environment> → <what must be seen>.
4. <Observable outcome that only the owner can check.>
   Owner check: <steps the owner performs> → <what they must see>.
```

## Writing the parts

**Goal.** State the outcome, not the activity. "Users can export a report as CSV" rather than "Implement CSV export".

**Non-goals.** List what someone might reasonably assume is included but is not. Reason: workers fill silence with their own guesses; a non-goal stops scope creep before it starts.

**Decisions.** Every answer from the clarification gate, as a declarative fact: names, formats, versions, file paths, limits, the exact values. If a value appears in the spec, workers must use it verbatim, so get it right.

**Threat model and quality bar.** Mandatory. State the project's class (prototype, internal tool, or handles money or secrets); what is trusted (for example the local machine, the project's own files, the responses of named external services); what is explicitly out of scope; and the required tests. Take the answers from the clarification gate; never fill them in by assumption. If the owner gives no answer, write the default: the local machine and the project's own files are trusted, and injected I/O faults are out of scope. Reason: reviewers judge every finding against the spec's threat model (`shared/severity.md`), so it decides what blocks the merge. A threat-model statement made elsewhere in the spec, for example under Decisions, also counts; keep them in this section so they are easy to find.

**Normal use.** Mandatory. List what is normal use and what is explicitly outside it, from the owner's answer to the normal-use question (`roles/lead/skills/clarifying.md`). If the owner gives no answer, write the default of the template. Reason: grounds of a significant finding apply only within normal use, so this section decides what blocks the merge (`shared/severity.md`); a defect that needs a condition outside it is a known limitation, listed in the pull request and decided by the owner at merge, or after it when the lead merged under `owner-review: no`.

**Live environment.** Where the real system the change talks to runs (a staging server, a device, a service account, the repository checkout itself) and how a worker reaches it (URL, access, the command that starts it). Every spec names one. When the change uses only the repository and its tests, the live environment is the repository checkout itself: name it, how a worker gets it, and what the live check runs or reads there (for example the printed output a real consumer reads). Reason: the defects that break ordinary use are found by running the change where it really runs, and the plan's first step checks that the environment can be reached.

**Acceptance criteria.**

- Each criterion is observable from outside: a command and its output, a file and its content, a page and what it shows.
- Each has its check: the exact command to run and the observation that means it passed ("exits 0 and prints `OK`", "the response has status 201 and a `Location` header"). If no command can check it, write an explicit manual check with steps and the expected observation.
- Use the third form, `Live check:`, for behaviour that depends on the real system the change talks to (a service, a device, a deployed instance, the printed output a real consumer reads). Its steps are performed in the live environment, by a worker: the executor before it opens the pull request, and the reviewer first in its review. Do not replace a live check with a test against a fake of that system; keep the test as an additional `Check:` if you want it.
- Use the fourth form, `Owner check:`, only for a check that only the owner can perform (the owner's money, accounts or devices), when no worker can perform it with the access the owner has given. Any check a worker can run, including live read-only calls to external services, stays a `Check:` or `Manual check:`. Reviewers do not run owner checks: they report them `awaiting owner`, and an owner check never causes `REQUEST_CHANGES`. You send them to the owner (`roles/lead/ROLE.md`, rule 7).
- Each is independent and numbered, so reports can say "criterion 3: passed".
- Bound every absolute requirement by normal use. Do not write "never", "exactly" or "always" unless the sentence states the conditions under which it holds. Unbounded: "The state file is never corrupted." Bounded: "In normal use, the state file is never corrupted: after any sequence of documented commands, it parses and lists every saved item." Reason: an unbounded absolute turns every condition outside normal use into a spec violation, and the review never converges.
- Cover the failure paths that matter, not only the happy path: invalid input, missing permissions, empty data.
- Include "existing tests still pass" when there are existing tests.

## Keeping it short and unambiguous

- One fact per sentence. No "should", "ideally", "where possible": a requirement is either required or not in the spec.
- Use the same name for the same thing everywhere. If the endpoint is `/reports/export`, never call it "the download route" elsewhere.
- Prefer numbers to adjectives: "under 200 ms at p95 for 1 000 rows", not "fast".
- Leave out implementation detail that is not a decision. The plan says how; the spec says what and how to tell.
- Read it as a stranger would: could two competent engineers implement it differently and both claim to satisfy it? If yes, and the difference matters, add a decision or a criterion.

## Versioning

Put a version number in the title. When the owner changes anything, increment it and say what changed. Reviews and approvals refer to a spec version.
