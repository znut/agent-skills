---
name: review-gate
description: >
  Review one committed change against its spec and the repo's rules, and return
  PASS, BLOCK, or ERROR. Trigger: "/review-gate", "review gate", or a review
  request from a worker.
---

# Review gate

Review one commit that you did not write, and start no other agents. The task
gives you the worktree, the reviewed SHA, the base SHA, the default-branch SHA,
and the spec: a ticket, a link, or a file.

## Review

1. Check that HEAD is the reviewed SHA and the worktree is clean, now and again
   at the end. Change nothing: no edits, fetches, or refs.
2. Read `AGENTS.md`, `.agent/review-checklist.md` if it exists, and any other
   checklist `AGENTS.md` or the task names, with
   `git show <default-branch-sha>:<path>`, so a change can't loosen its own
   rules. If the repo has no review rules, check correctness, access control,
   injection, secrets, dead code, and test quality.
3. Read `git diff <base-sha>...<reviewed-sha>` and the callers it affects. After
   an earlier BLOCK, check that its findings are fixed and read only what
   changed since that SHA.
4. Run `scripts/review-grep.sh <base-sha> <reviewed-sha>` if the repo has it.

BLOCK when the change breaks the spec's Goal or a repo rule in real use. A race
or edge case that is only theoretical is not a blocker. Judge against the
written spec, not against what the worker says they were told.

## Verdict

```yaml
verdict: PASS | BLOCK | ERROR
reviewed_sha: <sha>
blockers:
  - path:line: <place>
    rule: <rule or Goal>
    problem: <problem>
notes: [<path:line: smaller remark>]
error: <why the review could not finish, or null>
```

`notes` never change the verdict. Return `ERROR` when a failed check in step 1,
a broken tool, or a missing input stops the review.

Record the verdict where the repo says. By default, post it as a review on the
PR, starting with the verdict and the reviewed SHA. Without a PR, returning it
is enough.
