# launchers

Worker launchers that run in any git checkout with no repo edit. They read
paths only from [`worker-draw/state-dir.sh`](../worker-draw/state-dir.sh)
(`AGENT_*`, see [worker-draw/README.md](../worker-draw/README.md) §Env) and the
current checkout. Need `bash` 4+, `bun`, `jq`, `perl`, `git`, and the CLI of
each provider you draw (`codex`, `agy`, `claude`).

## Install

```sh
tools/launchers/install.sh
```

Links each launcher and [review command](../review/README.md) into `~/.local/bin` (`BIN_DIR` overrides) without the
`.sh`, as `boot-report` is linked. Run it from the clone the skills install
uses so the launcher links keep pointing at the installed clone. The installer
also removes dangling symlinks directly inside `~/.claude/skills/`,
`~/.codex/skills/`, `~/.pi/agent/skills/`, and `~/.pi/agent/skill-library/`.

| Command | Work |
|---|---|
| `spawn-worker` | Dispatches a worker with a task contract. See `spawn-worker --help`. |
| `codex-child`, `agy-child`, `claude-child` | Run and resume workers in their assigned worktrees. |
| `model-runs` | Records worker results and manager decisions for the model draw. |
| `worktree-create` | Prepares the isolated checkout for a worker. |
| `cleanup-worktrees` | Retires idle worktrees whose work is saved elsewhere and stops processes left in deleted worktrees. Preview before applying cleanup and review any trees flagged for unsaved commits. See `cleanup-worktrees --help`. |
| `heavy-slot <command…>` | Runs the command once one of `heavySlots` CPU slots is free (`worker-caps.json`, default 2); runs it directly when there is no caps file or `CI` is set. |

`reap-worktree.sh` and `watch-wait.sh` are libraries the launchers source.

## Worker contract

The worker's contract must include the absolute path
`$AGENT_WORKTREES_DIR/<task>`. For a sibling repository, dispatch from that
checkout with `AGENT_WORKTREES_DIR` set to its absolute worktrees directory.
Use this contract shape.

```text
Work on #N, lane L. Worktree <abs path>, detached at origin/main <sha>; branch <b>. Follow AGENTS.md.
```

`WORKTREE_PATH_REQUIRED` names the expected path and stops the dispatch before
it draws a provider or creates a worktree or run record, even in preview
mode. The launcher passes the contract through verbatim.

## Worker delivery

Commit on the assigned branch and report its tip. Workers never move the
default branch (`main` here) by merge, fast-forward, or reset. The PO merges.

## Run records

For PR ownership, `spawn-worker` writes the dispatching session's role to the
run record's `role` file. It reads the marker from `boot-report` using
`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, or `PI_SESSION_ID`.

`spawn-worker` and the child runners write the run record
`$AGENT_RUNTIME_DIR/run-records/<task>/` that
[worker-caps.sh](../worker-draw/worker-caps.sh) counts against
`$AGENT_TOOLS_HOME/worker-caps.json` machine-wide, whichever repo started the
run. A repo whose records already sit elsewhere exports `AGENT_RUNTIME_DIR`
to keep them visible.

## Repo setup hook

`worktree-create` runs `~/.config/<repo-name>/worktree-setup.sh` once the
worktree exists, where `<repo-name>` is the primary checkout's directory name:
`bash worktree-setup.sh <worktree> <primary>` with the worktree as the working
directory and stdout sent to stderr. A failing hook prints a warning and keeps
the worktree. No file means a plain `git worktree add`. A Claude Code
`WorktreeCreate` hook has a 30 s limit, so keep the hook short.

## Env

| Variable | Meaning |
|---|---|
| `AGENT_AUTHOR_GUARD_FILE` | Repo-relative file that proves the repo can review work by a Claude model run through Antigravity. Unset, the draw leaves those cells out and `agy-child` refuses them. |
| `AGENT_CLAUDE_ALLOWED_TOOLS_EXTRA` | Comma-separated `--allowedTools` entries `claude-child` adds to its base list. |
| `AGENT_OWNER_SESSION` | Session id that owns a run; falls back to the harness session id. Children get it, and `AGENT_AUTHOR` and `AGENT_AUTHOR_MODEL`, in their environment. |

A worker reads its own definition from `.claude/agents/<agent>.md` in its
worktree when that file exists.

## User hooks and shared commands

See [hook installation](../hooks/README.md) for the user-level settings.
`model-runs native-prompt`, `subagent-start`, and `subagent-stop` take Claude
hook JSON on stdin. They link a native worker's transcript to the launch
record by matching the prompt text, ignoring trailing newlines. A stop scores
the worker's `SubagentHandback` message, or its last text when it made no
handback. A stop with neither a handback nor a `status:` line is a pause, not
the end of the run: it logs no status and keeps the run record open.
`model-runs exclude-native <before>` marks every native worker row older than
`<before>` in both run logs unscored, once per row, so the draw and the backtest
ignore it. It left out the rows logged before this scoring landed: a missing row
costs only exploration, while a wrongly re-scored one mis-ranks a cell for the
whole window. `model-runs review` records review rounds and blocks as before.

The launcher installer also links the [watcher](../watch/README.md), the
[Draw and Runs panes](../pane/README.md), and the [guard CLIs](../hooks/README.md). `with-heavy-slot
<command…>` uses `heavy-slot` when available and otherwise runs the command
directly.
