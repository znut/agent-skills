# pr watch

Reports events for PRs owned by this session role, without polling:

```
pr-watch: #8318 checks-failure
pr-watch: #8320 changes-requested — reviewer: Body is 17 lines; cap 15
```

A merge, a CI failure, a review asking for changes, or a ready PR gone stale
arrives as a follow-up message, so it never cuts into a turn. A merge is
reported so the agent never asks for one that already happened; green checks
and approvals stay silent, since announcing them costs context all session.

The extension reads per-PR JSONL timeline files written by a repo's own PR
poller, one line per event:

```
events/pr-8318.log → {"at":"2026-12-02T05:37:37.797Z","type":"checks-failure","sha":"7248437"}
```

Any producer writing that shape works. A line with no `at`, an unknown type, or
an event older than the session start is skipped.

## Install

Symlink into pi's extension dir (same pattern as the sibling extensions):

```bash
mkdir -p ~/.pi/agent/extensions/pr-watch
ln -sf "$PWD/index.ts" ~/.pi/agent/extensions/pr-watch/index.ts
```

Then `/reload` (or restart pi). The watcher starts at `session_start` and stops
at `session_shutdown`.

## Configuration

| Variable         | Default                                              | Meaning                                         |
| ---------------- | ---------------------------------------------------- | ----------------------------------------------- |
| `PR_WATCH_DIR`   | discovered                                           | Events directory; set it to skip discovery      |
| `PR_WATCH_TYPES` | `merged,conflict,checks-failure,changes-requested,ready-stale`| Event types worth reporting                     |

With no `PR_WATCH_DIR`, the extension looks for `gh-status/events` under the
[state directory](../../../tools/README.md#state-directory).
Discovery stays quiet if the state directory is unset or the events directory
is missing.

## Command

`/pr-watch 8318 8320` reports only those PRs. With no argument, the extension
looks up each event's PR labels through `bgh` and reports PRs with
`role:<role>` for the current session. Run `boot-report <role>` to write the
session marker, or use explicit PR numbers in sessions without a marker.

## Test

```bash
bun test pi/extensions/pr-watch/index.test.ts
```
