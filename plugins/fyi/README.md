# fyi

Claude Code runs fyi alongside the agent-ui pane. Install the
[launchers](../../tools/launchers/README.md#install) so `boot-report` and
`watch-lane` are on Claude Code's `PATH`. Link the [pm-v2 skill](../../pm-v2)
as described in the [repo install steps](../../README.md#install).

From the checkout you want to manage, start Claude Code with both plugins.
Replace `<clone>` with the permanent agent-skills checkout.

```sh
claude --plugin-dir <clone>/plugins/agent-ui --plugin-dir <clone>/plugins/fyi
```

For every session, add the fyi directory alongside agent-ui in
`CLAUDE_CODE_PLUGIN_DIRS` in the `env` block of `~/.claude/settings.json`,
in place of the old `plugins/lane-wake` entry.
Run the [hook installer](../../tools/hooks/README.md) from that same clone to
remove the old Claude Code Stop guard. Start a fresh Claude Code session
and run `/pm-v2 platform` or `/pm-v2 product`.

The plugin runs both commands in the checkout where the lane booted. It
allows up to ten minutes for `boot-report`, hands the report to the model,
and passes the Claude Code session ID to both commands. `boot-report` writes
the role to `/tmp/cc-session-roles/<session-id>` and prints the standing rule
for event lines. The watcher uses the existing
[watch-lane files and environment](../../tools/watch/README.md).

Each watcher batch becomes one turn: the [event lines](../../tools/watch/EVENTS.md)
exactly as `watch-lane` printed them, with no wrapper text. After that turn
ends, the plugin starts the next watcher. A 55-minute watcher timeout passes
silently. An empty watcher exit retries after 60 seconds. After 57 idle
minutes the plugin submits `keep-warm N/8: just end turn`, up to eight per
idle stretch. A real turn resets the count. An edit or checkout in the clone
reloads the plugin; the reloaded copy starts the lane's watcher again without
another `/pm-v2`.

`/fyi` toggles the lane's watcher and keep-warm, for a session you wrap at
night and `--continue` in the morning. `/fyi off` stops both; `/fyi on`
starts them again for the lane `/pm-v2` set (read from
`/tmp/cc-session-roles/<session-id>`), so `/pm-v2` is not needed again. With
no lane role, it answers with usage. A reload keeps the lane only while fyi
is on.

A comment line ends with `[reply r7]`, one ref per comment. Answer it with the
`fyi_reply` tool.

Native Claude subagents report their completion through Claude Code's own
notice; the watcher reports every other child, and a native draw that never
starts.

```sh
claude plugin validate plugins/fyi
claude plugin test plugins/fyi
```
