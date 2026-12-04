# Lane watcher

Run from the checkout being watched. Install the commands with
`bash tools/launchers/install.sh` in the permanent agent-skills clone.

Invoke the watcher without arguments for usage. Handle the reported event
before re-arming.

In Claude Code PM sessions, [lane-wake](../../plugins/lane-wake/README.md)
runs this command and re-arms after each wake turn. With the plugin,
`worker:<task> <status>` reports `done`, `blocked`, `awaiting_external`,
`review_pending` or `stopped`. Native Claude subagents use Claude Code's
completion notice.

Run `codex-watch-lane` with the Codex app’s Node binary. It retries pending
events on the next arm if delivery failed.

Both commands use the [shared state directory](../README.md#state-directory)
and [worker runtime](../worker-draw/README.md#env). The Bash cursors default to
`watch-lane-cursors/<role>` in the state directory. The Codex adapter keeps
pending events and cursors in `$AGENT_STATE_DIR/codex-watch` and locks under
`$AGENT_RUNTIME_DIR/codex-watch`.

## Role names

Name PM sessions `pm-<harness>-<lane>`. Use the short harness name
(`cc`, `pi`, `cd`, `op`, or `ag`) and the assigned lane.

One-time state rename, before the sessions restart on the new names (merge the
files when both exist):

| Old | New |
| --- | --- |
| `session-bus/pm-inbox` | `session-bus/pm-cc-product-inbox` |
| `session-bus/tl-product-inbox` | `session-bus/pm-cc-product-inbox` |
| `session-bus/tl-platform-inbox` | `session-bus/pm-cc-platform-inbox` |
| `notes/pm.md`, `notes/tl-product.md` | `notes/pm-cc-product.md` |
| `notes/tl-platform.md` | `notes/pm-cc-platform.md` |
| `rules-read/` and `comment-cursor/` files, same pattern | same pattern |
| `mailroom-cursors/pm.cursor`, `tl-product.cursor`, `tl-platform.cursor` | `mailroom-cursors/pm-cc-product.cursor`, `pm-cc-platform.cursor` |
| `mailroom-channels.json` keys `pm`, `tl-product`, `tl-platform` | `pm-cc-product`, `pm-cc-platform` |

| Optional variable | Purpose |
| --- | --- |
| `AGENT_WATCH_LANE_MAX_WAIT` | Shorten the wait in seconds for smoke tests. |
| `AGENT_WATCH_LANE_CURSOR_DIR` | Absolute cursor directory override for the Bash watcher. Codex sets a thread-specific path. |
| `AGENT_WATCH_LANE_BOT_LOGIN` | GitHub login for filtering bot comments. Defaults to the configured Git name for the Bash watcher. Codex resolves the clone's bot from `bgh` if configured. |
| `AGENT_WATCH_LANE_CC_PLUGIN` | The Claude Code plugin sets this to `1` to report successful workers as `done` and leave native subagent notices to Claude Code. |

## Role inboxes

Use the recipient’s [inbox](../README.md#state-directory) for all messages
between roles. Read the note named by the wake event and archive it after
handling it.
