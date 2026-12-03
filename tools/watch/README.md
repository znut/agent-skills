# Lane watcher

Run from the checkout being watched. Install the commands with
`bash tools/launchers/install.sh` in the permanent agent-skills clone.

```sh
watch-lane tl-platform 123 --issue 456
"$CODEX_MCP_NODE_PATH" "$(command -v codex-watch-lane)" tl-platform 123 --mcp-server "$server"
```

`watch-lane <pm|tl-product|tl-platform> [pr#...] [--issue N...]` waits for one
event or 55 idle minutes. The role selects its session bus inbox, worker
completions, and lane PRs. The command also watches the numbered PRs and
issues. It prints event details to stdout and exits. Sweep the event before
re-arming the watcher.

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

| Optional variable | Purpose |
| --- | --- |
| `AGENT_WATCH_LANE_MAX_WAIT` | Shorten the wait in seconds for smoke tests. |
| `AGENT_WATCH_LANE_CURSOR_DIR` | Absolute cursor directory override for the Bash watcher. Codex sets a thread-specific path. |
| `AGENT_WATCH_LANE_BOT_LOGIN` | GitHub login for filtering bot comments. Defaults to the configured Git name for the Bash watcher. Codex resolves the clone's bot from `bgh` if configured. |
| `AGENT_WATCH_LANE_EXCLUDE_PM` | Set to `1` to exclude PM-labelled PRs from the TL lane label scan. Codex sets this automatically. |
