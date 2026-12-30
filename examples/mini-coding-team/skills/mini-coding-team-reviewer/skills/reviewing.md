# Reviewing

A review answers one question: does this exact commit do what the spec requires, correctly and safely in normal use, without breaking anything else? Everything you report must help answer it.

## Setup

1. Find the merge base with the target branch (`git merge-base HEAD origin/<base>`) and list the change: `git diff --stat <merge-base>..HEAD`, then `git log --oneline <merge-base>..HEAD`.
2. Read the spec in full, including its "Normal use" section and its `Live environment:`, then the plan, then the project's instruction file.
3. Perform every `Live check:` criterion first, in the live environment, and record its live evidence (`shared/verification.md`). Reason: the defects that break ordinary use show up in live runs, and they decide where to look.
4. Then run the other team-checkable checks and the test suite (role rule 3), before reading the code in depth. Failing checks tell you where to look first.
5. A check you cannot run (the live environment cannot be reached, access is missing): record it `not run` with what is needed, and continue the rest of the review. The report is then `NEEDS_CONTEXT` (role rule 3), never `REQUEST_CHANGES` for that reason alone.

## What to check

Go through the whole diff. For each area, ask the questions; anything you cannot answer "yes" to with evidence is a candidate finding. A candidate becomes a finding only when it establishes a ground of a significant finding (`shared/severity.md`).

- **Requirements.** Is every team-checkable acceptance criterion met (a `Check:`, `Manual check:` or `Live check:`), with the check passing when you run it? An `Owner check:` is not yours to run: report it `awaiting owner` (role rule 3). Is every decision in the spec implemented exactly (names, formats, values)? Is anything in the non-goals implemented anyway?
- **Architecture.** Does the change fit the existing structure, or does it duplicate, bypass or contradict it? Are the responsibilities in the right place? Are the project's living documents updated if the design changed?
- **Correctness.** Trace the main paths by reading the code. Are conditions, loops and boundaries right? Are errors handled and surfaced, not swallowed? Are resources released? Is concurrency safe where it matters?
- **Edge cases, within normal use.** Empty, missing, maximum, malformed and duplicate inputs; unexpected types; first run and repeated run; the plausible failures normal use includes (`shared/severity.md`). A defect you meet that needs a condition outside normal use (for example a manual edit of the tool's state files, a kill mid-operation, concurrent invocations, an injected I/O fault) is a known limitation: list it in one line and move on (role rule 10). Do not search for such cases.
- **Regressions.** What existing behaviour could this change affect? Do callers of changed functions still work? Do the old tests still pass, and were any removed or weakened (check the diff of the test files specifically)?
- **Compatibility.** Public interfaces, file formats, configuration, database schema, supported versions and platforms. Is anything removed or changed that someone depends on? Is there a migration where one is needed?
- **Security.** Input validation at trust boundaries, injection (SQL, shell, path, template), authentication and authorization checks, secrets in code or logs, unsafe deserialization, dependency additions and their source.
- **Tests.** Do the new tests test the behaviour the spec describes, through public interfaces? Would they fail if the code were wrong? Try it for the important ones in a throwaway copy of the tree (`shared/verification.md`): break the code there, run the test, see it fail, then delete the copy. Are the edge cases above covered?
- **Records.** Does the diff contain no spec, plan or report files? Does the pull request description carry the spec, and the plan in the collapsed block at its end?
- **Readability.** Can the next engineer understand and change this code? Naming, comments, formatting and style are not findings unless they establish a ground of a significant finding, for example by violating a decision of the spec.

## A repaired commit

When the brief gives the previously reviewed commit and its findings (role rule 8):

1. Check out the new commit, as always. List the repair: `git diff --stat <previous>..HEAD` and `git log --oneline <previous>..HEAD`.
2. Rerun every applicable acceptance check, live checks first, and the test suite.
3. For each earlier finding, check that it is fixed on the new commit: rerun its evidence (the command, the test, the steps) and record the result.
4. Read only the diff since the previously reviewed commit for new defects, with the questions above. Raise a defect in code the repair did not change only if an acceptance check now fails or the repair diff causes it.

## A same-head recheck

When the brief gives the earlier review report on the same commit and the checks to run (role rule 9): confirm `git rev-parse HEAD` is that commit, run only the checks named, and do not re-read the change. Report each check with its evidence. If any applicable team-checkable check is still `not run`, the report is `NEEDS_CONTEXT` again, with no verdict, naming each check not run and what is needed to run it, and listing the significant findings of the earlier report that still stand (role rules 3 and 5). Otherwise give the verdict for the commit: `REQUEST_CHANGES` if a significant finding of the earlier report still stands or a check fails, otherwise `APPROVE`.

## Writing findings

Each finding starts with the marker `[SIGNIFICANT]` and names its ground, (a), (b) or (c) (`shared/severity.md`):

```
[SIGNIFICANT] (a) src/export.py:42 — rows over the limit are silently truncated instead of rejected.
Consequence: users lose data without an error; violates acceptance criterion 4.
Evidence: `<test runner> tests/test_export.py` (limit test only) → 1 failed: expected 413, got 200
          (from a modified copy: this test added in a throwaway copy of the tree).
```

- Be precise and neutral. Say what is wrong and why it matters; propose a fix only when it helps understanding.
- One problem per finding. If the same problem appears in several places, list the places in one finding.
- A significant finding claimed under (c) adds a `Preconditions:` line saying why they are likely (`shared/severity.md`).
- Report a significant finding only when you can state its ground with evidence. When you cannot, there is no finding: do not inflate uncertainty into a significant finding, and do not report the observation (`shared/severity.md`).
