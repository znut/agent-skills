# User hooks

From the permanent agent-skills checkout, run:

```sh
bash tools/launchers/install.sh
bun tools/hooks/install.ts
```

Review the preview before applying changes. Run the hook installer with
`--help` for usage. Commands point to the installing
checkout, so run the installer from the permanent clone after the change lands.

| Harness | User settings | Installed entries |
| --- | --- | --- |
| Claude Code | `~/.claude/settings.json` | WorktreeCreate, Bash and Monitor guards, native worker prompt, run and SessionEnd hooks |
| Codex | `${CODEX_HOME:-~/.codex}/hooks.json` | Bash guards and the Stop watch guard |
| Pi | `${PI_CODING_AGENT_DIR:-~/.pi/agent}/settings.json` | The PR timeline extension, unless already loaded by its standard extension symlink |

Restart Claude Code and Codex and reload Pi. Open `/hooks` in Codex to inspect
and trust the user hooks. Load [fyi](../../plugins/fyi/README.md) for Claude
Code PM sessions. Remove superseded project hook entries at cutover.

## Commands

- `reset-guard` and `force-push-guard` guard destructive Git commands.
- `worker-bg-guard` guards background Bash in linked worktrees, with a
  single-shot `watch-lane <role> [pr#...]` exception.
- `monitor-loop-guard` guards loop-wrapped watcher commands.
- `binary-source-guard` reports binary files classified as
  source in the current checkout's Git diff. It also works as a standalone CLI.
- `worktree-create` and `model-runs` use the shared
  [launcher configuration](../launchers/README.md). The prompt guard runs in checkouts that declare
  `- native_prompt_guard: on` or already document a `Dispatch with` line for
  `spawn-worker` in `.agent/orchestrate.md`. Set `- native_prompt_guard: off`
  there to turn it off.

## Codex Stop guard

The guard uses the role marker from `boot-report`. A checkout can opt out
with `- watch_guard: off` in `.agent/orchestrate.md`. See the
[watcher commands](../watch/README.md) for re-arming.
