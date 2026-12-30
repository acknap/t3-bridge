# Severity

A review finding is a significant finding, written `[SIGNIFICANT]` at the start of the finding in a report. There is no other class. A defect that needs a condition outside normal use is a known limitation, not a finding: it is listed, and it never blocks the merge (section "Known limitations"). Any other observation that establishes no ground of a significant finding is not a finding: it is ignored. Reason: delivery must converge in a few review rounds; spec violations, regressions and findings that are likely to happen and cause real damage in normal use still stop the merge until they are repaired or the owner decides otherwise after 2 repair rounds (`roles/lead/ROLE.md`, rule 7, step 8), and nothing else holds the pull request open.

## Threat model

Judge every finding against the spec's threat model. The threat model is the one stated anywhere in the approved spec: in its section "Threat model and quality bar", under its Decisions, or in any other part of it. Only when the spec states none, the default of the spec template applies: the local machine and the project's own files are trusted, and injected I/O faults are out of scope.

## Normal use

Grounds (a), (b) and (c) below apply only within normal use as the spec defines it. Normal use is what the spec's section "Normal use" lists as normal use. When the spec has no such section, the default of the spec template applies: normal use is the documented commands and workflows, run one at a time by one user on the trusted machine; manual edits of the tool's own state files, killing the tool mid-operation, concurrent invocations of the tool and injected I/O faults are outside.

What the spec states anywhere about normal operation is part of its threat model and of its normal use. A scenario that the spec says happens in normal operation is normal use, even when the spec also says, in general terms, that the same thing is trusted.

Normal use includes the plausible failures that happen during it: a network error or timeout, a documented or observed response of an external service, a normal process restart, a user mistake made with a documented command. A failure that the spec's "Normal use" section places outside normal use is outside it.

## [SIGNIFICANT]

A finding is significant when it does at least one of these:

- **(a)** it violates a decision or an acceptance criterion of the spec;
- **(b)** it breaks behaviour that existed before the change;
- **(c)** it is likely to happen and causes real damage.

**Likely** means it reproduces with high probability in normal use, including after one of the plausible failures it includes (section "Normal use").

**Real damage** means harm of any kind to the user or the system, for example:

- a wrong calculation or result;
- corrupted, lost or inconsistent state or data;
- loss or misdirection of money or assets;
- exposure of a secret;
- an irreversible action done twice, or done without the required approval;
- a false statement to the user about the state of things;
- a function the user relies on that stops working.

A purely cosmetic effect is not real damage. For example, a display glitch that changes no data or state and is gone on the next refresh is purely cosmetic. A value shown to the user that is wrong every time it is shown is not cosmetic: it is a wrong result.

A finding claimed under (c) states its preconditions and why they are likely. Without them, (c) is not established.

Grounds (a), (b) and (c) are evaluated independently, each within normal use. For (a), the finding identifies the applicable decision or acceptance criterion and shows how the change violates it in normal use. For (b), it shows the behaviour before the change and how the change breaks it under the same conditions, in normal use. Either ground is sufficient on its own. The likelihood and damage requirements apply to (c) only. A condition outside normal use establishes no ground: neither a spec violation, nor a regression, nor a likely harm.

When a scenario is not likely, it is not significant under (c), however bad its consequence would be. It is significant only if it establishes (a) or (b).

## Known limitations

A defect that needs a condition outside normal use is a known limitation, not a finding, however bad its effect. Examples of such conditions, under the default normal use: a manual edit of the tool's own state files; killing the tool mid-operation; concurrent invocations of the tool; another program editing the project's files at the same time; injected I/O faults, such as `EIO` or a partial write; values from an external service that are neither documented nor observed.

- The reviewer lists each known limitation it meets in one line, in a section "Known limitations" of its report: the condition, the effect, and how to reproduce it. It does not search for them. Reason: a search outside normal use is the open-ended work that kept the pull request from converging.
- A known limitation does not affect the verdict and is never sent to a repair. It is not repaired in the pull request.
- The lead copies the known limitations into a section "Known limitations" of the pull request description. The owner decides at merge, or after it when the lead merged under `owner-review: no`, which of them, if any, become later tasks.

These are examples, not exemptions. A case like these is a significant finding when the spec places it within normal use, for example when the spec states that it happens in normal operation, and it establishes a ground.

## Everything else is ignored

An observation within normal use that establishes none of (a), (b) and (c) is not a finding. Examples:

- a case in normal use that needs an unlikely coincidence and violates no decision or acceptance criterion and no prior behaviour;
- a purely cosmetic effect;
- naming, comments, formatting, duplication.

Such an observation is not reported as a finding and is not listed as a known limitation. It does not affect the verdict. It is not fixed in the pull request. It is not filed anywhere. It is not sent to the owner.

## Only with evidence

Report a significant finding only when you can state its ground with evidence. When you cannot, there is no finding. Do not inflate uncertainty into a significant finding. Reason: a significant finding costs a repair round and a review.

Whether a claim is significant can be disputed. The arbiter rules on such a dispute (`roles/arbiter/ROLE.md`).

## Writing a finding

```
[SIGNIFICANT] (c) src/submit.py:88 - a timeout after an external service accepted an irreversible request is reported as "nothing was done".
Preconditions: the service accepts the request, then its reply times out; a network timeout is a plausible failure, so this is likely.
Consequence: the user is told nothing happened and may repeat the action: a false statement about the state of things, and an irreversible action done twice.
Evidence: `<test runner> tests/test_submit.py` (timeout test only) -> 1 failed: expected "done, unconfirmed", got "nothing was done"
          (from a modified copy: this test added in a throwaway copy of the tree).
```

A significant finding names the ground it rests on: (a), (b) or (c).

## Worked examples

Generic cases. Unless a case says otherwise, the spec's threat model is: the local machine and the project's own files are trusted, and injected I/O faults are out of scope; and normal use is the default of the spec template.

- An external service's observed or documented response differs from what the code assumes (a code, a field name, a format), so a function the spec requires fails every time it is used: **significant** under (a); the required function does not work.
- A step the spec requires, such as an approval or confirmation dialog, cannot be completed in normal use, for example because it closes on a timer while the user is still reading it: **significant** under (a); normal use reaches it.
- After an irreversible action is done at an external service, a network error or an error reply from a later call makes the tool tell the user that nothing happened: **significant** under (c); a network or service error is a plausible failure, so it is likely, and a false statement about whether an irreversible action happened is real damage.
- A command that worked before the change now fails: **significant** under (b).
- An injected `EIO` or a partial write while writing a local file changes the reported state: **known limitation**, not a finding; injected I/O faults are outside normal use, so no ground applies.
- A test on the base commit shows that a local file survives an injected `EIO`, and the same test on the head commit shows that it is now lost: **known limitation**, not a finding; the trigger is outside normal use, so (b) does not apply either, although the behaviour changed.
- The user edits the tool's own state file by hand, and the next run of the tool loses data because of that edit: **known limitation**, not a finding; a manual edit of the tool's own state files is outside normal use, however bad the data loss is.
- Another program replaces one of the project's files with a symbolic link while the tool runs, and the tool then writes through the link: **known limitation**, not a finding; another program editing the project's files at the same time is outside normal use, and nothing in the spec says this happens.
- Another program replaces one of the project's files with a symbolic link while the tool runs, as above, but the spec states under its Decisions that other local programs may modify the project's files in normal operation, and the replacement loses user data: **significant** under (c); the spec's own statement makes the scenario normal use, so it is likely, and lost data is real damage.
- An external service returns a value that is neither documented nor observed, and the code misreads it: **known limitation**, not a finding; the value is not a documented or observed response, so the case is outside normal use.
- A new view briefly shows a duplicate row on a normal refresh, and the row is gone on the next refresh; no decision or acceptance criterion governs that display, and no data or state changes: **not significant**, so not a finding; the glitch is likely, but it is purely cosmetic, so there is no real damage, and neither (a) nor (b) is established.
- A computed total shown to the user is wrong every time for a common input, for example 1% too low whenever a fee applies; no decision or acceptance criterion covers that total: **significant** under (c); a common input makes it likely, and a wrong calculation is real damage.
- After a normal process restart, a list of pending operations is empty although operations are still pending; no decision or acceptance criterion covers the restart: **significant** under (c); a process restart is named as likely, and lost state and a false statement to the user about the state of things are real damage.
- A misleading variable name, a stale comment, two copies of the same code: **not significant**, so not a finding.
