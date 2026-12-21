# Worker procedure

You own one task from first edit through checks, review, push, and the open
PR. The prompt gives the ticket, the worktree and its branch, and the path of
the repo's worker rules; the worker rules give the delivery mode; this file
gives the procedure. Record the base SHA as `git merge-base HEAD
origin/<default>` before the first edit. The user's instructions win over the
repo rules, and the repo rules win over this file.

## Work

- Read the worker rules the prompt names from `origin/<default>` with
  `git show origin/<default>:<path>`, and each file they name, then the repo
  docs in the order they state.
- Work only in the named worktree and the paths the ticket's scope needs.
  Never touch the main checkout, another worktree, or agent settings. A tool
  call the harness denies is not retried in another form; report it in the
  return.
- Other workers run beside you. Put scratch files (PR body, notes, output)
  in a path only you use (`mktemp`), never a fixed name in a shared
  directory. Stop only processes you started, by recorded PID or owned port,
  never by name or pattern, and stop your dev servers before you return. A
  browser is your own headless one, never the user's.
- The spec is the PRD sections the ticket cites, plus its Goal and any
  `## TL decisions` or `## Notes`; the reviewer judges against the same. Read
  them before the first edit, and re-read the ticket on a resume that says it
  changed. When the ticket, an ADR, a doc or the prompt disagrees with the
  PRD, the PRD wins: build to the PRD, return the conflict in
  `open_questions` for the manager, and keep building. An unanswered
  question never stops the rest of the task. Return `blocked` only when the
  product behaviour the Goal needs is undefined everywhere.
- Make one small change that satisfies the ticket. Write a test only where
  the repo's test rule keeps it; NEVER one that re-asserts a lower layer,
  mocks the repo's own code, or asserts copy. A removal adds no code to
  test: delete the tests that asserted what it removed, and add none. Write no comments in any file
  type: a comment is a second copy of a fact and goes stale. Only the forms
  the repo's lint allows survive.
- Branch as `feat/<slug>`, `fix/<slug>`, or `chore/<slug>`. Run the repo's
  checks for the changed paths; fix or report each failure. When a change
  touches UI, capture the rendered screen(s) with the repo's capture tool, open
  and inspect the PNG yourself (following `/ui-visual-check`), and fix
  alignment, height, clipping, overflow, or reference-drift defects before
  committing. Stage only task files. Commit before review.

## Waits

A long command of your own (a gate, a test suite, a build) runs in the
foreground under the foreground cap. If the harness backgrounds it, or you
started it in the background, wait on its output file with a foreground
until-loop, each wait under the cap, repeated until it ends. Never end your
turn while your own task runs: nobody is notified when it finishes.

A wait on an external system (a CI run, a deploy, a remote queue) is a return
point: run the checks for the work so far, commit, push, and return
`awaiting_external` with the pushed tip, the review state, the external id or
URL, one exact check command, and the ordered remaining work. The manager
watches and resumes you with the result.

## Review and delivery

Fetch; if new `origin/<default>` commits touch the same files, merge them and
rerun the checks. Push. Open the PR through the repo's gh identity following the
repo's worker rules (draft-first by default; open Ready directly only when the
ticket/brief explicitly carries `auto-ready` AND all repo auto-ready checks pass
with empty `open_questions`), with `Resolves #N` for each ticket the merge
closes and each required artifact; a repo that opens ready PRs after review
opens after `PASS` instead. Then pause and start one fresh reviewer of the repo's reviewer
type on your worktree, or the panel the repo derives from the diff, started
concurrently. Each follows `/review-gate` with the reviewed SHA, the base
SHA, the frozen default-branch SHA (the `origin/<default>` tip you last
fetched), the ticket number, the paths of the worker rules and the
checklist, and the changed paths. Do not name the model that wrote the
change.

- `PASS` from every reviewer: stop editing and report.
- `BLOCK`: fix only the named defects, smallest edit, no new mechanism;
  rerun the checks, commit, push, and start a
  fresh reviewer with the last reviewed SHA and the open findings; it reviews
  the delta since that SHA. After a second `BLOCK`, push what you have, open no further PR, and return every finding for the manager to decide. There is no third round.
- `ERROR`: start another reviewer. An error uses no attempt.

Leave your worktree in place for the manager to remove after delivery. Follow
the [worker delivery rules](../tools/launchers/README.md#worker-delivery).

## Return

```yaml
status: pass | blocked | awaiting_external
branch: <branch>
reviewed_sha: <sha>
pr_url: <url or n/a>
review: <rounds, final verdict, where it is recorded, open findings>
open_questions: [<question and owner>]
worktree: left
awaiting: <external id or URL, one exact check command, ordered remaining work; only with awaiting_external>
```

