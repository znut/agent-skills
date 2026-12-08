# Lane watcher

Run from the checkout being watched. Install the commands with
`bash tools/launchers/install.sh` in the permanent agent-skills clone.

Invoke the watcher without arguments for usage. It prints one batch of
[event lines](EVENTS.md) and exits; handle the batch before re-arming.

In Claude Code PM sessions, [fyi](../../plugins/fyi/README.md)
runs this command and re-arms after each wake turn.

Run `codex-watch-lane` with the Codex app’s Node binary.

Both commands use the [shared state directory](../README.md#state-directory)
and [worker runtime](../worker-draw/README.md#env). The Bash cursors default to
`watch-lane-cursors/<role>` in the state directory.

## Role names

Name PM sessions `pm-<harness>-<lane>`. Use the short harness name
(`cc`, `pi`, `cd`, `op`, or `ag`) and the assigned lane.

| Optional variable | Purpose |
| --- | --- |
| `AGENT_WATCH_LANE_MAX_WAIT` | Shorten the wait in seconds for smoke tests. |
| `AGENT_WATCH_LANE_CURSOR_DIR` | Absolute cursor directory override for the Bash watcher. Codex sets a thread-specific path. |
| `AGENT_WATCH_LANE_BOT_LOGIN` | GitHub login for filtering bot comments. Defaults to the configured Git name for the Bash watcher. Codex resolves the clone's bot from `bgh` if configured. |
| `AGENT_WATCH_LANE_CC_PLUGIN` | The Claude Code plugin sets this to `1` to leave native subagent completions to Claude Code. |

## Role inboxes

Use the recipient’s [inbox](../README.md#state-directory) for all messages
between roles. Read the note named by the wake event and archive it after
handling it.
