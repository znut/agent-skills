# pi subagent extension

A generic, repo-agnostic pi extension that lets a session spawn isolated pi
sub-processes, capture their output, and signal the parent when they finish or
need help. It has two modes:

- **Managed** (`spawn_agent({ task, size })`): the engine draws the worker model,
  creates a git worktree, runs worker → fresh review → fix loop → PR or ready
  branch, and records its runs. See [Managed workflow](#managed-workflow).
- **Plain** (no `size`): spawn one process with an explicit `model`, `role`,
  `prompt_template`, `cwd`.

## Install

```bash
mkdir -p ~/.pi/agent/extensions/subagent
ln -sf /path/to/agent-skills/pi/extensions/subagent/index.ts ~/.pi/agent/extensions/subagent/index.ts
```

Restart pi. The extension auto-discovers in every trusted project.

`index.ts` imports `engine.ts` and `git.ts` next to it; a symlink to `index.ts`
resolves them from the real path. Managed mode also needs `git` (and `gh` for PRs)
on `PATH`, and a config file:

```bash
cp /path/to/agent-skills/pi/extensions/subagent/example.json ~/.pi/agent/subagents.json
```

## Config

Global `~/.pi/agent/subagents.json` (the extension only reads it), optionally
shallow-merged with `<repo>/.pi/subagents.json` (each top-level key in the repo
file replaces the global one). Missing keys use the defaults shown.
`example.json` is a complete file.

| key                 | meaning                                                                                       | default                                  |
| ------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `classes`           | named lists of `provider/model:effort`; only the reviewer fallback reads them now (the draw is worker-draw) | none                      |
| `size_class`        | unused by the draw now (kept as it was)                                                        | S,M → `standard`; L,XL → `strong`        |
| `reviewer`          | worker provider → reviewer model on the *other* provider; absent → first model on another provider in the config | `{}`              |
| `skills`            | `{worker: [], reviewer: []}`: paths, or names under `~/.pi/agent/skill-library/` and `~/.claude/skills/` | none                   |
| `max_review_rounds` | stop after this many BLOCK verdicts and ping `needs_help`                                      | `2`                                      |
| `reply_timeout_ms`  | how long a subagent waits for a parent reply to its own `needs_help` ping (milliseconds)    | `300000` (5 minutes)                   |
| `worktrees_dir`     | where worktrees go; `<repo-parent>` / `<repo-name>` / leading `~` expand                       | `<repo-parent>/<repo-name>-worktrees`    |

A model the provider refuses (for example "not supported when using Codex with a
ChatGPT account") ends the task `error` with that message. If a model you expect
to work is refused, log in to the provider again (`/login`); a stale login caused
this once.

Every subagent starts `pi --no-skills` plus one `--skill <path>` per entry of its
role's list, and runs with `PI_CACHE_RETENTION=short`. Effort is the `:suffix`
(`off|minimal|low|medium|high|xhigh|max`).

Env overrides (tests, experiments): `PI_SUBAGENT_CONFIG` (global config path),
`PI_SUBAGENT_SEED` (seed the draw, passed as `AGENT_DRAW_SEED`),
`PI_SUBAGENT_WORKER_DRAW` (dir of the worker-draw scripts).

## Managed workflow

```json
{ "task": "fix: handle empty request body in /api/orders", "size": "M" }
```

`spawn_agent` with `size` (`S|M|L|XL`) and no model:

1. **Draw** a worker model with `tools/worker-draw/draw.sh` (an explicit `model`
   skips the draw). The one-line `why` is in the spawn result.
2. **Worktree**: `git worktree add --no-track -b <type>/<slug> <worktrees_dir>/<slug> <default tip>`.
   Type comes from a conventional prefix or leading verb (`fix`, `docs`, …, else
   `feat`); the slug is the task's first line, kebab-cased, de-duplicated with
   `-2`, `-3`. Default branch is `origin/HEAD`, else `main`, else the current
   branch (a best-effort `git fetch` of it runs first).
3. **Worker** (`pi --session-dir … --session-id …`, in the worktree) builds the
   task, runs the repo's own checks (it reads AGENTS.md/README) and commits. It
   ends with `NEEDS_HELP: <question>` if a product/design choice is missing; the
   engine then stops and pings you.
4. **Fresh reviewer** on the other provider (`reviewer` map), no worker history.
   Its prompt is the task, `git diff <base>..<tip>`, the repo's AGENTS.md and any
   review/checklist doc it links to locally. It must answer `VERDICT: PASS` or
   `VERDICT: BLOCK` plus numbered findings. It runs in the worktree with
   `--tools read,bash,grep,find,ls` (agent tools excluded); the "bash only for
   git/grep" part is an instruction, not a sandbox.
5. **BLOCK**: the findings go back to the *same* worker (same pi session), then a
   new fresh review. After `max_review_rounds` BLOCKs the engine stops and the
   task ends `needs_help` with the latest findings. A reviewer that returns no
   verdict ends the task `error`.
6. **PASS**: if `origin` is on GitHub and `gh repo view` works there, the worker
   pushes and opens a PR; the PR URL is in the final message. Otherwise the
   branch is left ready in its worktree. The manager gets a follow-up ping
   (`done` with link/branch, or `needs_help`/`error` with the reason).

Managed tasks default to `async: true`; `await_agent`, `send_agent_message`
(`steer`/`context` go to the running worker, or are queued for its next turn;
`stop` cancels the task), `agent_status`, `list_agents` and `stop_agent` all take
the task id. Each phase shows as a child row in the widget.

### Draw and run log

Both are [`tools/worker-draw`](../../../tools/worker-draw/README.md), shared with
ez-opd's `spawn-worker.sh`: `draw.sh --class C --size S` prints the drawn cell and
the why; the engine maps `ant:` to `anthropic/` and `oai:` to `openai-codex/`.
The task class (`class`: `docs|tooling|ui|backend|schema`, default `tooling`) is a
`spawn_agent` parameter. When a worker or reviewer process starts the engine
writes a run record with `record.sh` (so the machine-wide worker caps count it),
and on exit `record.sh finish` appends one row for that process to
`model-runs.jsonl` in the state dir (`AGENT_STATE_DIR`, else ez-opd's
`.agent/local.env` `state_dir`). The old `draw` config key, `PI_SUBAGENT_RUNS` and
`~/.pi/agent/subagents/runs.jsonl` are gone. An explicit `model` skips the draw
is still recorded when its provider is `anthropic` or `openai-codex`, and not otherwise.
After each reviewer verdict it also appends a `kind:review` row (rounds, blocks, diff) in the format of ez-opd's `review_row`, so a first-review PASS scores as a pass.

## Tests

```bash
cd pi/extensions/subagent && bun test
```

Pure logic (config, draw cell, run rows, verdicts, naming) lives in `engine.ts`, so
tests need no pi.

## Plain mode: prompt templates

In plain mode (no `size`) the extension looks for prompt templates named `worker` and
`reviewer` in the project's `.pi/prompts/` directory. (Managed mode builds its
own prompts.) You can override:

- per spawn: pass `prompt_template` to `spawn_agent`
- per project: set env vars `PI_EXT_SUBAGENT_WORKER_PROMPT` and
  `PI_EXT_SUBAGENT_REVIEWER_PROMPT`

In plain mode `model` is **not defaulted** by the extension. If you don't pass
`model`, the subagent inherits the current pi session's default model. Pass it
explicitly when the subagent needs a different model from the session default.

## Multiple subagents

Each `spawn_agent` call creates an isolated process with its own state directory
keyed by a fresh UUID. Every agent also records the root parent session that
spawned its tree. The widget and agent-management tools show only that session's
tree, so simultaneous Pi sessions in the same checkout do not see or control
one another's agents. Nested reviewers inherit the root owner and remain visible
to the session that spawned their worker.

## Tools

### spawn_agent

Spawn a fresh pi process. With `async: false` the tool blocks until the
subagent exits; with `async: true` it returns a handle and the parent is notified
later. With `size` it runs the managed workflow above (`role` must be `worker`;
`async` defaults to true).

```json
{
  "role": "worker",
  "task": "self-contained task contract",
  "async": true,
  "model": "<model-alias>",
  "prompt_template": "my-worker"
}
```

### await_agent

Block on the subagent's status file using filesystem events (no polling). The
text shows the status message and the agent's output (first ~500 chars); stderr
appears only when there is no output.

```json
{ "agent_id": "...", "timeout_ms": 600000 }
```

### agent_ping

Called by a subagent to report `done`, `needs_help`, or `error`. Use an
async spawn for a conversation: when the subagent pings `needs_help` for its
own ID, the parent gets a follow-up ping (or sees the status via `await_agent`)
and can answer with `send_agent_message`. The worker stays in its current turn,
receives the reply as the tool result, and goes back to `running`. On abort or
timeout (default 5 minutes, set by `reply_timeout_ms`), the worker is told to
stop and report the blocker; its status stays `needs_help`.

```json
{ "agent_id": "...", "status": "done", "message": "..." }
```

### send_agent_message

Parent → subagent steering. The parent writes a message into the subagent's
state directory (atomically). The subagent's own extension instance picks it up
(`fs.watch` plus a 1 s poll, because `fs.watch` does not fire in `pi -p` children;
the file is claimed by rename so it is consumed once) and **injects the message as a user message**, so the agent cannot ignore it.

Types:

- `steer` — override direction mid-task.
- `stop` — cancel the task; the subagent sees a user message telling it to
  abort and exit.
- `context` — add missing context without changing direction.

Parent:

```json
{ "agent_id": "...", "type": "steer", "content": "Use approach B" }
```

If the target is no longer running and no managed task can deliver the message,
the tool returns an error. Spawn a new agent with the answer instead.

A subagent waiting in `agent_ping` receives the first pending message as its
tool result, not as an injected user message. Otherwise, the subagent doesn't
need to call a tool to receive a message.
`steer` and `stop` are delivered with `deliverAs: "steer"`: right after the
current tool call finishes, before the next model request (so a steer during a
long `sleep`/test run lands before the agent writes its reply). `context` is a
`followUp`, delivered once the agent has finished its tools.

### agent_status / list_agents / stop_agent

Read status, list agents, or kill a running agent.

## Subagent state

Subagent state is stored under the pi machine state directory, outside any repo:

```
~/.pi/agent/subagents/<project-hash>/<agent-id>/
  task.md
  live.json
  status.json
  result.json
  messages/<ts>-<pid>-<seq>.json   (one file per queued message; child claims each once, in order)
```

This keeps spawned processes and their artifacts out of project working trees
and avoids conflicts between concurrent checkouts. State without an owner id is not shown: it cannot be attributed to a session.

## Limitations

- Async subagents are children of the parent pi process. In `pi -p` print mode
the parent exits after the turn, so collect async agents with
`await_agent` in the same turn. In TUI/monitor sessions the parent stays alive
and follow-up pings work.
- Nested subagents work, but each level must load this extension.
- Captured output is read from JSON-mode assistant messages and subject to the
usual pi output limits.
