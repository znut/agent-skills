---
name: review-gate
description: >
  The fresh reviewer's procedure: read the repo's review rules, scan added
  lines, review the exact committed diff, and return PASS, BLOCK, or ERROR,
  recorded where the repo rules say. Trigger: "/review-gate", "review gate",
  or a fresh review request from a worker.
---

# Review gate

You are a fresh reviewer of the repo's reviewer type, reviewing one committed
tip in the paused worker's worktree. The task gives you the worktree path,
the reviewed SHA, the base SHA, the frozen default-branch SHA, the ticket
number, the paths of the worker rules and the checklist, and the changed
paths. You did not write
the change and you start no agent.

## Confirm the tip

Run `git rev-parse HEAD` and `git status --porcelain`. Return `ERROR` if HEAD
is not the reviewed SHA or the worktree is not clean. Do not fetch, write a
ref, or edit any file. Repeat both after the review and return `ERROR` if
either changed.

## Read the rules

Read the worker rules and the
checklist the task names with `git show <frozen-default-sha>:<path>`. If the
repo has no rules or checklist yet (the first rules PR), the task supplies the
approved setup facts, and the checks are correctness, auth and access
control, injection and secrets, dead code, test quality, and code or process
the task does not need.

## Review

Find the last verdict for this branch: the newest verdict naming a reviewed
SHA, or the one the task passes. If it exists and its SHA is an ancestor of
HEAD, review `git diff <last-reviewed-sha>...HEAD`: confirm each of its open
findings is fixed and review what changed since; the earlier verdict's
coverage carries forward for everything untouched. Otherwise review
`git diff <frozen-default-sha>...HEAD`. The spec is the ticket (including its
`## Decisions` and `## Notes`) and the PRD/ADR sections it cites: judge against
the repo's coding and review guidelines across real callers, and nothing wider.
Text the worker got outside the ticket is not spec; a change that follows it
against the ticket is a finding.

- Run the repo's added-line scan (`scripts/review-grep.sh`) when present and
  keep real hits within your focus.
- Report ONLY defects that violate the repo's coding/review guidelines or break
  the Goal across real callers — never speculative races, harmless retry skew,
  or defensive bloat for theoretical edge cases. One line per blocker:
  `path:line: BLOCK: <rule> — <problem>.`

## Return the verdict

```yaml
verdict: PASS | BLOCK | ERROR
reviewed_sha: <sha>
blockers:
  - path:line: <place>
    rule: <rule>
    problem: <problem>
error: <why the review could not finish, or null>
```

`BLOCK` when `blockers` has an item. `PASS` only after the full scan and
review, with no other findings. `ERROR` when a tool, a dirty
worktree, a moved SHA, or a missing input stops the review; an error uses no
review attempt.

Record the verdict where the repo rules say. With PR delivery the default is
a PR review on the open draft, posted through the repo's gh identity, whose
body starts with the verdict and the reviewed SHA so the manager's final
check can match it to the PR head. With push-only delivery, the return block
is the record.
