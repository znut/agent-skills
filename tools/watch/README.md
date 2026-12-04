# Lane watcher

Run from the checkout being watched. Install the commands with
`bash tools/launchers/install.sh` in the permanent agent-skills clone.

```sh
watch-lane pm-cc-platform 123 --issue 456
"$CODEX_MCP_NODE_PATH" "$(command -v codex-watch-lane)" pm-cc-platform 123 --mcp-server "$server"
```

`watch-lane <pm-<harness>-<lane>> [pr#...] [--issue N...]` waits for one
event or 55 idle minutes. The role name must match `^pm-[a-z0-9]+-[a-z0-9]+$`;
the harness segment names the session (`cc`, `pi`, `cd`, `op`, `ag`) and the
last segment is the lane (`product` or `platform`). The inbox is `<role>-inbox`,
the lane selects worker completions and CI lines for lane `platform`. PR
activity and merges come from PRs labeled `role:<role>` and PR numbers given
on the command line. The command also watches the numbered issues. It prints event details to stdout and exits. Sweep the event before
re-arming the watcher.

In Claude Code PM sessions, [lane-wake](../../plugins/lane-wake/README.md)
runs this command and re-arms after each wake turn. With the plugin,
`worker:<task> <status>` reports `done`, `blocked`, `awaiting_external`,
`review_pending` or `stopped`. Native Claude subagents use Claude Code's
completion notice.

The Codex command requires the app's `CODEX_THREAD_ID`,
`CODEX_MCP_NODE_PATH`, and `CODEX_APP_TOOLS_PIPE_PATH`. Pass an absolute path to
the installed app-tools MCP server. The adapter writes a pending event
before attempting delivery, clears it after acknowledgement, and retries it
on the next arm if delivery failed. `--probe` checks the MCP tool without
delivering a message.

Both commands use [the shared state paths](../worker-draw/README.md#env).
The Bash watcher reads `session-bus/<role>-inbox`, `gh-status/events`,
`self-events/<role>.ids`, and run records. Its cursors default to
`watch-lane-cursors/<role>` in the state directory. The Codex adapter keeps
pending events and cursors in `$AGENT_STATE_DIR/codex-watch` and locks under
`$AGENT_RUNTIME_DIR/codex-watch`.

## Role names

A role is `pm-<harness>-<lane>`, matched by `^pm-[a-z0-9]+-[a-z0-9]+$`. The
harness is `cc`, `pi`, `cd`, `op` or `ag`; the lane is the last segment. The
old names `pm`, `tl-product` and `tl-platform` are refused. Every tool derives
the inbox (`<role>-inbox`), the lane, the handoff note, the rules stamp and the
comment cursor from the name, so a new harness or lane needs no code change.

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
