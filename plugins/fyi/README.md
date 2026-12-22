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
and run `/pm-v2`, alone or with a request. Without a lane it watches every
PR. `/pm-v2 platform` watches only PRs labelled `lane:platform`.

`/fyi` toggles this session’s local reader and keep-warm. The
[machine watcher](../../tools/watch/README.md) continues to collect
events while the reader is off. Re-enabling it resumes at this role’s
saved position.

Native Claude subagents report their completion through Claude Code's own
notice; the watcher reports every other child, and a native draw that never
starts.

```sh
claude plugin validate plugins/fyi
claude plugin test plugins/fyi
```
