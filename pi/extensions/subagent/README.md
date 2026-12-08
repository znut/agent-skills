# pi subagent extension

A generic, repo-agnostic pi extension that lets a session spawn isolated pi
sub-processes, capture their output, and signal the parent when they finish or
need help. It has two modes:

- **Managed** (`spawn_agent({ task, size })`): the engine draws the worker model,
  creates a git worktree, runs worker → fresh review → fix loop → PR or ready
  branch, and records its runs. The draw and run log are
  [`tools/worker-draw`](../../../tools/worker-draw/README.md), shared with
  `spawn-worker`, so machine-wide worker caps count these runs too.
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

## Tests

```bash
cd pi/extensions/subagent && bun test
```

## Plain mode: prompt templates

In plain mode (no `size`) the extension looks for prompt templates named `worker` and
`reviewer` in the project's `.pi/prompts/` directory. (Managed mode builds its
own prompts.)

## Limitations

- Async subagents are children of the parent pi process. In `pi -p` print mode
the parent exits after the turn, so collect async agents with
`await_agent` in the same turn. In TUI/monitor sessions the parent stays alive
and follow-up pings work.
- Nested subagents work, but each level must load this extension.
- The managed reviewer runs with `bash`; "bash only for git/grep" is a prompt
  instruction, not a sandbox.
