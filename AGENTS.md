# AGENTS.md

Read [README.md](README.md) first. This file holds the rules a worker builds to
and a reviewer reviews against; both apply the same ones.

## Building

- **Shared state lives in one SQLite file.** State that more than one process
  reads or writes (slots, run rows, caps, provider state) goes in one database
  opened with `bun:sqlite` in WAL mode. Every change that touches more than one
  row is one `BEGIN IMMEDIATE` transaction, so it lands whole or not at all. No
  lock directories, pid files, pending files or claim files; a crashed process
  leaves nothing to clean up because its transaction never committed.
- **A dead process is found by reading, not by sweeping.** Store the pid and
  its start time; a row whose process is gone counts as ended on the next read
  in the same transaction that would use the capacity.
- **Append-only logs are for export.** A JSONL file may be written as an export
  of the database for other readers, never as the store of record.
- **No new third-party dependency** without the owner's approval; bun's
  built-ins come first.
- **Each tool has a README** with its CLI, its files and the env it reads.

## Checks

```
bun test        # every package, from the repo root
```

A change that touches a CLI adds a test that runs the CLI, not only its helpers.

## Review

A worker gets a fresh-context review on the other provider before asking to
merge. BLOCK only for:

- a wrong result on the task's path;
- a security issue, or a secret or personal path committed;
- data loss: a run row, slot or state change that is lost or counted twice.

Never BLOCK on a scenario that needs a process paused or killed between two
statements of one transaction, a scale guess, style, wording or test shape;
report those as NOTE. A state change made outside one transaction is a BLOCK,
because that is the rule above. Return PASS when no BLOCK remains.
