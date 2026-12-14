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
uses so the launcher links keep pointing at the installed clone.

| Command | Work |
|---|---|
| `spawn-worker` | Dispatches a worker with a task contract. See `spawn-worker --help`. |
| `codex-child`, `agy-child`, `claude-child` | Run and resume workers in their assigned worktrees. |
| `model-runs` | Records worker results and manager decisions for the model draw. |
| `worktree-create` | Prepares the isolated checkout for a worker. |
| `cleanup-worktrees` | Retires idle worktrees whose work is saved elsewhere and stops processes left in deleted worktrees. Preview before applying cleanup and review any trees flagged for unsaved commits. See `cleanup-worktrees --help`. |
| `heavy-slot <command…>` | Runs the command once one of the `heavySlots` CPU slots in `worker-caps.json` is free. |

`reap-worktree.sh` and `watch-wait.sh` are libraries the launchers source.

## Worker contract

The worker's contract must include the absolute path
`$AGENT_WORKTREES_DIR/<task>`. For a sibling repository, dispatch from that
checkout with `AGENT_WORKTREES_DIR` set to its absolute worktrees directory.
Use this contract shape.

```text
Work on #N, lane L. Worktree <abs path>, detached at origin/main <sha>; branch <b>. Follow AGENTS.md.
```

A dispatch waits for earlier queued or running workers on the same ticket.
Use an explicit predecessor for work that depends on a different ticket.
Keep the PR on the branch named in the contract so the launcher can release
the next worker when GitHub reports the PR merged or closed.

The launcher passes the contract through verbatim.

## Worker delivery

Commit on the assigned branch and report its tip. Workers never move the
default branch (`main` here) by merge, fast-forward, or reset. The PO merges.

## Run records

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
| `AGENT_OWNER_SESSION` | Session id that owns a run; falls back to the harness session id. Children get it in their environment. |

A worker reads its own definition from `.claude/agents/<agent>.md` in its
worktree when that file exists.

## User hooks and shared commands

See [hook installation](../hooks/README.md) for the user-level settings.
A native worker stop with neither a `SubagentHandback` nor a `status:` line is
a pause, not the end of the run: it logs no status and keeps the run record open.
