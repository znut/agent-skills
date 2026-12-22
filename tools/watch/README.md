# Lane watcher

The [launchd poller](../README.md#install) watches GitHub, workers and role
inboxes for the machine, with one [state directory](../README.md#state-directory)
per repo. A repo without a GitHub remote gets worker results and inbox notes
only. The first poll skips existing GitHub history.

Install the [launchers](../launchers/README.md#install) from the permanent
checkout. Run `watch-lane` without arguments for reader usage.
[Claude Code fyi](../../plugins/fyi/README.md) and
[Pi](../../pi/extensions/pr-watch/README.md) deliver the role's unread
[event lines](EVENTS.md) automatically. Readers resume at the role's
saved position, including across session restarts.

From inside the Codex app session, run the `watch-lane` command printed
at boot with the absolute path to the app's MCP server. The launcher uses
the app's bundled Node for delivery. Handle the batch before re-arming
the reader.

## Role names

Name PM sessions `pm-<harness>-<lane>`. Use the short harness name
(`cc`, `pi`, `cd`, `op`, or `ag`). The lane decides which PRs the session watches:

- `main`, the default, watches every PR.
- Any other lane watches the label `lane:<lane>`. `boot-report` and
  `bgh pr create` create the label when it is missing.

## Routing

A PR event reaches only its owner: the PM whose worker run record dispatched
the branch, else the PM that ran `bgh pr create` for the PR, else the PM named
by its `role:` label. Without an owner, the event reaches the lanes its labels
name. `main` gets every PR event either way. The watcher logs an event when no owner and no lane
label exist. The agent-ui pane's Needs you uses the same owner order
([`owners.ts`](../../plugins/agent-ui/hooks/owners.ts)).
The watcher skips a role’s own recent [bgh](../bgh/README.md) writes on
that PR or a watched issue. A shared GitHub login does not identify a role.
Workers report to the dispatching PM. A main or release failure goes to
the PM who dispatched the merged branch. Without a matching record, the
subscriber with the latest owned merge in an affected lane takes it.
Ties without any merge history use role name order. Platform takes
unmatched failures, step time limits with exit 124 and runner faults. `main`
gets all of these too, so a repo without lanes needs no platform session.

Platform receives deploys. The QA role `pm-cd-qa` receives only demo
deploys, promoted releases and its own inbox.

## Role inboxes

Use the recipient’s [inbox](../README.md#state-directory) for all messages
between roles. Read the note named by the wake event and archive it after
handling it.
