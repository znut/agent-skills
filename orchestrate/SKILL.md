---
name: orchestrate
description: >
  Run repo work through subagents so the manager stays free for the user.
  Split work into small tasks, give each worker an isolated git worktree, and
  require the worker to commit, pass a fresh review, and deliver through the
  repo's delivery mode. Read project rules from the repo. Trigger:
  "orchestrate", "fan out agents", "dispatch subagents", "parallel agents",
  "multi-agent", or "/orchestrate".
---

# Orchestrate

This skill is the delivery engine: how a task becomes a reviewed, pushed
branch or a ready PR. The manager decides which work and holds the bar for
it; [worker.md](worker.md) is the worker's procedure; `/review-gate` is the
reviewer's procedure. The user's instructions win over the repo rules, and the
repo rules win over these skills.

## Why delegate

The manager is the session the user talks to. Its first job is to stay
available, so it hands work off instead of doing it:

- Send a worker any task that saves the user's time, improves the result, or
  lets other work proceed: anything longer than a few tool calls, anything
  that can run while you talk, and anything a fresh context does better. Send
  location questions to the harness's read-only search agent.
- Run independent tasks in parallel; run tasks that share files in order.
  Stay within the repo and harness worker limits.
- Never block your own turn. After dispatch, return to the user; workers
  and watchers report back through the harness. Do not poll a worker or ask
  it for progress.
- Delegation keeps the bar. Every change goes through a worktree, the
  checks, a fresh review, and the repo's delivery mode. The manager edits a
  file itself only when the work is too small to brief, such as a few words
  in a decision record, and then follows [worker.md](worker.md) for that
  change.

## Read the repo rules

Run `git fetch origin -q`. Read `.agent/orchestrate.md` and each file it names
from the remote default branch with `git show origin/<default>:<path>`. Skip
the read only when a boot report says the rules tree (`.agent/`) is UNCHANGED
and the rules are still in this context; after a compaction, read again. If
the file does not exist, run setup from [bootstrap.md](bootstrap.md) once.

## Roles

The manager is the session the user talks to. It settles open choices,
splits work, sends tasks, and checks each delivery. It never edits a worker's change: a
failed check goes back to a worker with the exact findings.

The worker owns a task from first edit through checks, review, push, and the
open PR, as [worker.md](worker.md) states. It starts only the review's fresh
reviewer. A reviewer starts no agent.

The manager owns every wait on an external system, and every wait is
asynchronous. When a worker returns `awaiting_external`, arm one one-shot
watcher on the outcome through the harness's watch mechanism and return to
the user; the watcher's event is the only wake. Never poll, sleep, or loop on
the outcome in your own turn. On the event, stop the worker's stray
background tasks, then resume the same worker with the result while its
transcript lives. Start a fresh worker from the saved state only when the
resume fails.

A watcher timeout is a work check: continue open work that needs no user, then re-arm.

## Dispatch chains

When the user approves a dispatch, or a report names ongoing work, the manager MUST rewrite `<state>/chains/<session-id>` (`<state>` per [session-bus.md §State directory](session-bus.md#state-directory)): one line per chain, its issue numbers space-separated in dispatch order (`4545 4549 4552`); remove a chain's line once its last issue is Done. The `agent-ui` pane draws the file as its chain row, and nothing else writes it, so a skipped rewrite shows the user a stale plan.

## Choose the base

Fetch, then start from whichever of local `<default>` and `origin/<default>`
contains the other. Ask the user only when they have split. A PR cut from an
unpushed local tip carries those commits; say so in the report. Record the
base SHA. A replacement worker continues from the pushed `origin/<branch>`
tip, not from the default branch.

## Before dispatch

- Search open PRs and remote branches for the ticket and feature terms. Stop
  and ask if the work already exists.
- Every decision MUST be in the ticket, product doc, or decision record
  before dispatch: the worker and the reviewer both read those, and a
  decision only in the prompt contradicts the reviewer's spec and costs a
  `BLOCK` round. A design choice, scope call, or answer to a worker's
  question goes under the ticket's `## TL decisions`; an implementation
  pointer (the sibling file or idiom to mirror, the trust boundary, the
  performance budget with its data size, the OWASP Cheat Sheet) under
  `## Notes`. A product fact goes in the product doc, a lasting technical
  choice in a decision record. Never guess a product or business choice.
- A change that could harm security, auth, stored data, schema, or money may
  get two workers on the same task in separate worktrees, keeping the better
  result, when the manager judges the comparison worth twice the cost. Say so
  in the dispatch note.

## Worker prompt

The prompt is exactly: work on ticket `#N`; the absolute worktree path and
its branch; follow the repo's working rules, the path of the repo's worker
rules (`.agent/orchestrate.md` unless the repo rules name a worker file) and
the absolute path of [worker.md](worker.md). Nothing else.

- NEVER put a design choice, scope, implementation pointer, test
  instruction, or decision in the prompt: write it into the ticket first
  ([§Before dispatch](#before-dispatch)). The reviewer never sees the
  prompt, so prompt-only text is a second spec the review contradicts.
  NEVER list tests to write, in the prompt or the ticket: the worker applies
  the repo's test rule, which a listed test would override.
- NEVER paste the repo rules or the worker procedure; the worker reads the
  rules from `origin/<default>` and the procedure from its file.
- A resume after a new decision says only that ticket `#N` changed and to
  re-read it. A continuation worker ([§Worker types](#worker-types)) also
  gets the pushed branch and the open review findings verbatim.

## Worker types

The repo rules name logical worker types in order and a reviewer type.
Provider agent files choose their models and effort; this skill never names a
model. Start with the first type.

A PR gets two review rounds, never more. Round 1: the worker fixes every
`BLOCK`. Round 2: `PASS` → the PR goes to the ready check; `BLOCK` → the TL
check decides each open finding, with no third round. NEVER send the branch to
another worker for a round 3 — every extra round finds new edges and spends
commits on them. The TL check:

- **Accept**: an edge, a display nit, or a finding outside the ticket's named
  scope. Record the reason on the ticket and in a PR comment, then ready.
- **Follow-up**: a real defect outside the slice. Cut a ticket, then ready.
- **Park**: a real defect inside the slice, such as a money, data, or
  security error. Leave the PR draft and report; a fresh start needs the
  user's go.

NEVER widen scope mid-PR: a new ask or a reviewer's out-of-scope finding
becomes its own ticket, not more work on the branch.

## Check the PR before it is ready

The manager checks and never fixes:

1. The PR head equals the remote branch tip and the reviewed SHA.
2. The repo's proof of checks is green for that SHA: CI, or the local gate
   result the repo names.
3. The final verdict names that SHA, came from a fresh reviewer (the full
   panel where the repo derives one), and holds no open `BLOCK`.
4. Labels, text, and required artifacts are present; open one artifact.
5. Scope, decision records, secrets, `.env` files, and lockfile changes are
   what the ticket asked for.

Then mark the PR ready and report the URL. A repo may enforce these through
its gh wrapper's ready check; a refusal names what is missing, and the
manager gets that done before trying again. A push after ready voids the
check: flip the PR back to draft, recheck, and re-ready. The poller's
`ready-stale` event flags a push that slipped through. The user reviews and
merges; a merge notice is not approval, and agents never merge. After the
merge, fetch and start work that waited on it.

With push-only delivery, the same checks apply to the pushed branch and the
report ends there.

## Worktree rules

- One new worktree per worker. A reviewer may read the paused worker's
  worktree and writes nothing in it.
- `git fetch origin` is the only git write allowed in the main checkout.
- If a harness worktree holds the branch, start detached at
  `origin/<branch>` and push with `git push origin HEAD:refs/heads/<branch>`.
- Remove a stopped worker's worktree only after its useful work reached the
  remote.
