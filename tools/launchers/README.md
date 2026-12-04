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
| `spawn-worker` | Draws a model, makes the worktree, starts the worker. `--dry-run` prints the draw and the caps. |
| `codex-child`, `agy-child`, `claude-child` | `run`, `wait`, `result`, `stop`; `run --resume <session>` continues a session. `codex-child` and `agy-child` also `probe`, `available`, `count-live`. |
| `model-runs` | `child <run-record>` logs a finished run; `tl-return <branch> --reason bounce\|stop\|question` and `po_rework <branch>` log manager events. All append to `model-runs.jsonl` in the state directory. |
| `worktree-create` | Creates a worktree in `<primary checkout>-worktrees/`, detached at the fetched default branch. Takes hook JSON on stdin, or `--name N --harness codex`. |
| `cleanup-worktrees` | Dry run, or `--apply`: removes worktrees whose branch is merged or closed and that run nothing, writes a patch for dirty ones, deletes merged local branches. Needs `gh` and `bgh`. |
| `heavy-slot <command…>` | Runs the command once one of `heavySlots` CPU slots is free (`worker-caps.json`, default 2); runs it directly when there is no caps file or `CI` is set. |

`reap-worktree.sh` and `watch-wait.sh` are libraries the launchers source.

## Worker contract

The file passed to `spawn-worker --prompt-file` must include the absolute path
`$AGENT_WORKTREES_DIR/<task>`. For a sibling repository, dispatch from that
checkout with `AGENT_WORKTREES_DIR` set to its absolute worktrees directory.
Use this contract shape.

```text
Work on #N, lane L. Worktree <abs path>, detached at origin/main <sha>; branch <b>. Follow AGENTS.md.
```

`WORKTREE_PATH_REQUIRED` names the expected path and stops the dispatch before
it draws a provider or creates a worktree or run record. The same check runs
with `--dry-run`. The launcher passes the contract through verbatim.

## Run records

For PR ownership, `spawn-worker` writes the dispatching session's role to the
run record's `role` file. It reads the marker from `boot-report` using
`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, or `PI_SESSION_ID`.

`spawn-worker` and the child runners write the run record
`$AGENT_RUNTIME_DIR/run-records/<task>/` that
[worker-caps.sh](../worker-draw/worker-caps.sh) counts against
`$AGENT_TOOLS_HOME/worker-caps.json` machine-wide, whichever repo started the
run. A repo whose records already sit elsewhere exports `AGENT_RUNTIME_DIR`
(or `EZOPD_RUNTIME_DIR`) to keep them visible.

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
record by matching the prompt text byte for byte. `model-runs review` records
review rounds and blocks as before.

The launcher installer also links the [watcher](../watch/README.md), the
[Draw and Runs panes](../pane/README.md), the [guard CLIs](../hooks/README.md),
and the [daily summary and mailroom](../ops/README.md). `with-heavy-slot
<command…>` uses `heavy-slot` when available and otherwise runs the command
directly.
