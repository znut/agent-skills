# AGENTS.md

Read [README.md](README.md) first. This file holds the rules a worker builds to
and a reviewer reviews against; both apply the same ones.

## Building

- **No new third-party dependency** without the owner's approval; bun's
  built-ins come first.
- A fact lives in code or in a doc, never both. Each tool's README explains
  why it exists, when to use it, and the rules sessions follow. Put CLI
  flags, files, and environment variables in the tool's own usage output.
- **Code copied from another repo stays as it was** unless the task says to
  change it; its known bugs are fixed there or in a later task, not in the copy.

## Checks

```
bun test        # from the repo root; skips plugins/*, whose tests README.md covers
```

A change that touches a CLI adds a test that runs the CLI, not only its helpers.

## Review

A worker gets a fresh-context review before asking to merge. BLOCK only for:

- a wrong result on the task's path;
- a security issue, or a secret or personal path committed;
- data loss: a run row, slot or state change that is lost or counted twice.

Never BLOCK on a race that needs a process paused or killed at a chosen
moment, a scale guess, style, wording or test shape, or a defect in code copied
as is from another repo; report those as NOTE. Return PASS when no BLOCK
remains.
