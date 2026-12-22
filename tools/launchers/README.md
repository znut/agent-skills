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

To change how many workers may run at once, write
`~/.config/agent-tools/worker-caps.json`. Without it these limits apply:

```json
{ "claude": 3, "codex": 3, "antigravity": 3, "total": 6 }
```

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
Use this contract shape, whatever tracker the repo uses. `<agent-skills>` is the
path of this clone.

```text
Work on <#N | spec link or path>, lane L. Worktree <abs path>, detached at <default branch> <sha>; branch <b>. Follow AGENTS.md.
Stay in that worktree, keep scratch files in mktemp paths, stop only processes you started, and use your own headless browser.
Build what the spec says; if it leaves the behaviour undefined, return blocked with the question.
Run the repo's checks, commit, and get the review the repo asks for with spawn-reviewer (--ticket or --spec). After a second BLOCK, stop and return the findings.
Deliver the branch the way the repo says. If that is a PR, push, open it, and describe it by the Writing section of <agent-skills>/pm-v2/SKILL.md.
Wait for your own commands to finish before you return. For an outside wait such as CI, push and return awaiting_external.
End your last message with:
status: pass | blocked | awaiting_external
pr_url: <url or n/a>
reviewed_sha: <sha or n/a>
review: <final verdict and open findings, or n/a>
open_questions: [<question>]
awaiting: <run URL or id and one check command; only with awaiting_external>
```

The [event watcher](../watch/EVENTS.md) and the run log read those last lines.

A dispatch waits for earlier queued or running workers on the same ticket in
the same repo.
It waits until their PRs merge or close, or, without the
[GitHub poller](../README.md), until their runs finish.
Use an explicit predecessor for work that depends on a different ticket.
Keep the PR on the branch named in the contract so the launcher can release
the next worker when GitHub reports the PR merged or closed.

To send a branch back, dispatch with `--continues <branch> --reason block`. In
the contract, write "on branch <b> at <sha>" instead of "detached at …; branch
<b>", and list what to fix.

The launcher passes the contract through verbatim.

## Native or script

A worker from the session's own provider runs as its subagent. Any other runs
through a child script.

| Session | Claude worker | GPT worker | Antigravity worker |
|---|---|---|---|
| Claude Code | subagent | script | script |
| Codex with full access | script | subagent | script |
| Codex in a sandbox, Pi, a plain shell | script | script | script |

For a subagent, `spawn-worker` starts nothing. It prints a `native` line, and you
start the subagent with exactly those values and the text of the `prompt` file:

- Claude Code: the Agent tool, with the printed `agent` value as
  `subagent_type`, and the printed `model` and `effort`.
- Codex: `spawn_agent` with `task_name`, `model`, `reasoning_effort` = `effort`,
  and `fork_turns` = `none`.

The [run hooks](../hooks/README.md) log it. Without them, or before Codex trusts
them in `/hooks`, the script runs instead.

## Worker delivery

Commit on the assigned branch and report its tip. Workers never move the
default branch by merge, fast-forward, or reset. The repo says who merges.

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
worktree when that file exists. No file is needed: without one, a
Claude draw runs as a plain `claude` process at the drawn model and effort.

## User hooks and shared commands

See [hook installation](../hooks/README.md) for the user-level settings.
A native worker stop with neither a `SubagentHandback` nor a `status:` line is
a pause, not the end of the run: it logs no status and keeps the run record open.
