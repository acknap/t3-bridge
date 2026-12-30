# Writing a plan

The plan tells the executor how to reach the spec. Write it for a capable engineer who has never seen this codebase and was not in your conversation with the owner. It fixes what has already been decided, so the executor spends effort on doing the work well, not on re-deciding it.

## What the plan fixes

- **Files**: the exact paths to create or change.
- **Names and signatures**: functions, classes, commands, flags, configuration keys, with their parameters and return types where they matter.
- **Values from the spec**: copied verbatim (formats, limits, messages, versions). Do not paraphrase a value; paraphrase creates a second, slightly different value.
- **Commands**: how to install, build and run the tests, exactly as typed.
- **Acceptance checks**: each in the spec's form (`Check:`, `Manual check:`, `Live check:` or `Owner check:`), its command or its steps and expected observation; never replaced by a weaker command. Per-step verification commands are additional. A `Live check:` is performed by a worker in the spec's live environment. An `Owner check:` is copied as it is and marked as not run by the team.
- **Living documents**: which ones (for example `DESIGN.md`, `README.md`) must be updated, and with what.

What the plan leaves open: anything that is cheap to change and does not affect the result. Say so ("helper names are yours") so the executor does not ask.

## Steps

A step is the smallest unit of work. A step that changes files carries its own test cycle: write a test, see it fail, make it pass, verify. Such a step has:

```markdown
- [ ] **Step 3: Reject reports over the row limit**
  - Serves: acceptance criterion 4
  - Depends on: step 2
  - Test first: `tests/test_export.py::test_rejects_over_limit` — exporting 10 001 rows returns status 413 with body `{"error": "too_many_rows"}`.
  - Change: `app/export.py`, function `export_csv(rows, limit=10_000)`.
  - Verify: `<test runner> tests/test_export.py` → `N passed`, including the new test.
```

Rules for steps:

- Step 1 is always a live smoke check of the spec's `Live environment:`: the worker reaches it, confirms what runs there and its version, and runs the smallest command that shows it works. The step says: "If the environment cannot be reached, report `BLOCKED` before writing code." Reason: a change that cannot be proven where it runs is finished blind, and the gap is found only after review.
- Every step names the acceptance criterion it serves. Delete a step that serves no criterion as unrequested work. Take it to the owner as a missing criterion only when no reading of the approved spec lets the work continue without a new or changed criterion (lead rule 7, step 10, case (iv)).
- Every acceptance criterion is served by at least one step, and the last steps of each pull request run every team-checkable acceptance check (a `Check:`, `Manual check:` or `Live check:`) that applies to it on its final commit, and list each `Owner check:` that applies to it as `awaiting owner`.
- For a step that changes files, state the test to write first and what it asserts, concretely enough that the executor writes the test you mean, and the change (the "Test first" and "Change" lines).
- State the command that verifies the step and the expected output.
- State dependencies, so the executor knows what may be reordered.
- For a step with no behaviour to test (docs, configuration, a workflow file), name an executable check that fits: a linter, a validator, a dry run, a grep for the required content.

## Shape of a good plan

- Top: the goal (see the lead role), the spec version it implements, the repository, base branch and commit, the task branch name.
- Then: a short "approach" paragraph: the design in a few sentences, so the steps make sense as a whole.
- Then: the steps, in order.
- End, per pull request when the plan is split: the final verification step (every `Check:`, `Manual check:` and `Live check:` that applies to this pull request, in the spec's form, and the full test suite, on the final commit; every `Live check:` performed in the live environment before the pull request is opened; every `Owner check:` listed as `awaiting owner`, not run) and the pull request step (open a draft pull request with the spec in the description and the plan, as the ticked checklist, in the collapsed block at its end (lead rule 8), then confirm that its head is the verified commit). These two steps change no file: each states the action, the expected observation and the evidence to record, has no "Test first" line, and serves the acceptance criteria that apply to the pull request as a whole. A check that needs the pull request or hosted CI is ordered after the pull request exists.

## Splitting large work

If the plan has more steps than one reviewer can review well in one sitting, or touches unrelated areas, split it into sequential pull requests. Each slice:

- is a named group of steps in the plan, ending with its own final verification and pull request steps;
- delivers something that works and can be reviewed on its own;
- has its own subset of the spec's acceptance criteria, selected and never reworded; every criterion belongs to some slice;
- starts from the merged result of the previous slice, or from the previous slice's branch only if the owner agreed to stacking before approving the spec. Without that consent, the slices proceed sequentially, each from the merged result of the previous one; do not contact the owner to ask (lead rule 7, step 10).

Every brief for a slice (executor, the reviewer, and arbiter) names the slice and lists the acceptance criteria that apply to this pull request; a brief that lists none means all criteria of the spec apply. The last pull request of the sequence is verified and reviewed against the complete spec: its briefs list every criterion, or none.

## Before sending

Read the plan as the executor would, with only the spec beside it:

- Could you start step 1 without asking anything?
- Is every path, name and command real (confirmed in the repository or created by an earlier step)?
- Does every step that changes files have a test-first instruction, and every step a verification (command or manual steps) with the expected result?
- Is there anything the executor must decide that changes the result? If so, decide it now.
