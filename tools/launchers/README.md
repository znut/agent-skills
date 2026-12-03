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

Links each entry point into `~/.local/bin` (`BIN_DIR` overrides) without the
`.sh`, as `boot-report` is linked. Run it from the clone the skills install
uses, not from a throwaway worktree: the links point at the clone.

| Command | Work |
|---|---|
| `spawn-worker` | Draws a model, makes the worktree, starts the worker. `--dry-run` prints the draw and the caps. |
| `codex-child`, `agy-child`, `claude-child` | `run`, `wait`, `result`, `stop`; `run --resume <session>` continues a session. `codex-child` and `agy-child` also `probe`, `available`, `count-live`. |
| `model-runs` | `child <run-record>` logs a finished run; `tl-return <branch> --reason bounce\|stop\|question` and `po_rework <branch>` log manager events. All append to `model-runs.jsonl` in the state directory. |
| `worktree-create` | Creates a worktree in `<primary checkout>-worktrees/`, detached at the fetched default branch. Takes hook JSON on stdin, or `--name N --harness codex`. |
| `cleanup-worktrees` | Dry run, or `--apply`: removes worktrees whose branch is merged or closed and that run nothing, writes a patch for dirty ones, deletes merged local branches. Needs `gh` and `bgh`. |
| `heavy-slot <command…>` | Runs the command once one of `heavySlots` CPU slots is free (`worker-caps.json`, default 2); runs it directly when there is no caps file or `CI` is set. |

`reap-worktree.sh` and `watch-wait.sh` are libraries the launchers source.

## Run records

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

## Not here yet

The reviewer launcher and verdicts, the hooks that log native Claude runs, and
the review-panel archive of `cleanup-worktrees` stay with the repos that still
carry them until their own tickets.
