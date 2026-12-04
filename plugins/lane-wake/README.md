# lane-wake

Claude Code runs lane-wake alongside the agent-ui pane. Install the
[launchers](../../tools/launchers/README.md#install) so `boot-report` and
`watch-lane` are on Claude Code's `PATH`. Link the [pm-v2 skill](../../pm-v2)
as described in the [repo install steps](../../README.md#install).

From the checkout you want to manage, start Claude Code with both plugins.
Replace `<clone>` with the permanent agent-skills checkout.

```sh
claude --plugin-dir <clone>/plugins/agent-ui --plugin-dir <clone>/plugins/lane-wake
```

For every session, add the lane-wake directory alongside agent-ui in
`CLAUDE_CODE_PLUGIN_DIRS` in the `env` block of `~/.claude/settings.json`.
Run the [hook installer](../../tools/hooks/README.md) from that same clone to
remove the old Claude Code Stop guard. Start a fresh Claude Code session
and run `/pm-v2 platform` or `/pm-v2 product`.

The plugin runs both commands in the checkout where the lane booted. It
allows up to ten minutes for `boot-report`, hands the report to the model,
and passes the Claude Code session ID to both commands. `boot-report` writes
the role to `/tmp/cc-session-roles/<session-id>`. The watcher uses the existing
[watch-lane files and environment](../../tools/watch/README.md). Each event
gets its own turn. After that turn ends, the plugin starts the next watcher.
A 55-minute watcher timeout passes silently. An empty watcher exit retries
after 60 seconds. The plugin submits one keep-warm turn after 57 idle
minutes, up to eight per idle stretch. A real turn resets the cap.

Write messages for other roles to their `<role>-inbox` under the session
bus, including when both sessions use Claude Code. A `bus:` wake turn
names the file to read and handle. Move it into the inbox's `archive/`
directory after handling it. Messages left while the lane is closed wake
it after the next lane boot.

The watcher delivers Codex and Antigravity child completions as
`worker:<task> <status>` turns. Use the completion turn to follow up on the
task's recorded result and reported status. Native Claude subagents report
through Claude Code.
For PR, issue, and CI events, check the referenced item and handle the update
under the checkout's PM rules. End each wake turn after handling the event
so the watcher can resume.

```sh
claude plugin validate plugins/lane-wake
claude plugin test plugins/lane-wake
```
