# Lane watcher

The [launchd poller](../README.md#install) watches GitHub, workers and role
inboxes for the machine. Use the poller's project directory as the
[shared state directory](../README.md#state-directory). A symlink to the
same directory works. The first poll skips existing GitHub history.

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
(`cc`, `pi`, `cd`, `op`, or `ag`) and the assigned lane.

## Routing

Each PR reaches every role subscribed to any of its lane labels once.
Without a [machine lane table](../README.md#config-contract-agent_tools_homeconfignamejson), PRs reach all PMs known
by their role inbox, event stream or issue watch list, even before labeling.
Boot creates the role inbox so a new PM can receive events.
Workers report to the dispatching PM. A main or release failure goes to
the PM who dispatched the merged branch. Without a matching record, the
subscriber with the latest owned merge in an affected lane takes it.
Ties without any merge history use role name order. Platform takes
unmatched failures, step time limits with exit 124 and runner faults.

Platform receives deploys. The QA role `pm-cd-qa` receives only demo
deploys and its own inbox, regardless of its lane subscriptions.

## Role inboxes

Use the recipient’s [inbox](../README.md#state-directory) for all messages
between roles. Read the note named by the wake event and archive it after
handling it.
