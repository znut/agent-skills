# Lane watcher

Run from the checkout being watched. Install the commands with
`bash tools/launchers/install.sh` in the permanent agent-skills clone.

Invoke the watcher without arguments for usage. It prints one batch of
[event lines](EVENTS.md) and exits; handle the batch before re-arming.
`event-lines.ts` beside it formats the lines. GitHub calls stay bounded: CI
logs only for failed jobs, and Codex reactions only for ready lane PRs between
a head push and Codex's reply, at most once a minute.

Each inbox note fires once. `boot-report` records the notes it lists in the
inbox's `.seen` file, so they do not fire again.

In Claude Code PM sessions, [fyi](../../plugins/fyi/README.md)
runs this command and re-arms after each wake turn. Native Claude subagents
report their completion through Claude Code's notice.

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
| `AGENT_WATCH_LANE_CC_PLUGIN` | The Claude Code plugin sets this to `1` to leave native subagent completions to Claude Code. |

## Role inboxes

Use the recipient’s [inbox](../README.md#state-directory) for all messages
between roles. Read the note named by the wake event and archive it after
handling it.
