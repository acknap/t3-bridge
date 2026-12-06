# Handling review findings

In a repair round you receive the reviewers' significant findings through the lead (`shared/severity.md`). Your job is to make the code right, not to make the reviewers happy. A finding is a claim about the code; treat it like any claim: check it.

## For every finding

1. **Read it fully.** Identify the place (file and line), the claimed consequence, and the evidence offered.
2. **Check it against the code** on the current head of the branch. Reproduce it if it is reproducible: run the command, write the failing test, read the code path.
3. **Classify it:**
   - **Confirmed**: the code, a reproduction, or a demonstrated mismatch with the spec shows the problem is real. Fix it (test first where it has behaviour), verify, commit.
   - **Disputed**: you believe the finding is wrong, or is not significant under `shared/severity.md`. Gather reproducible evidence: a test that shows the claimed failure does not occur, the spec text that requires the current behaviour, the command output. Do not change the code for it.
   - **Unclear**: you can neither confirm nor refute it, for example because you cannot tell what is meant or cannot reproduce it. Do not change the code for it.
4. Record the outcome per finding: fixed (commit SHA and verification output), disputed (evidence), or unclear (what you tried, and what evidence is missing).

## Rules

- No agreeing for politeness. "Good catch, fixed" without checking produces changes nobody verified, and sometimes breaks correct code.
- No dismissing for convenience either. A finding you cannot refute is not disputed: it is confirmed if the evidence above supports it, and unclear otherwise.
- Never close an objection yourself. You report your outcome; the reviewer re-reviews the new commit (both reviewers in the money-or-secrets class), and the lead decides on disputes (with the arbiter if needed).
- Do not argue in the pull request.
- Fix the cause, not the symptom the reviewer pointed at. If the same problem exists elsewhere, fix it there too and say so.
- Keep the scope: a finding does not license unrelated changes. If you notice something unrelated that establishes a ground of a significant finding under `shared/severity.md`, report it with its ground and evidence; ignore anything else.

## Nothing else

You fix the significant findings you are given that are confirmed, and nothing else, however easy another change looks. Each fix that changes behaviour gets its own test, written first (`roles/executor/skills/tests-first.md`). Reason: every extra change is new code for the reviewer and can open a new round; a pull request gets at most 2 repair rounds before the owner decides.
