# worker-draw

The worker draw and run record of ez-opd's `scripts/spawn-worker.sh`, copied so
the pi subagent extension (`pi/extensions/subagent/`) and ez-opd draw from, and
log to, the same state. Needs `bun`, `jq`, `bash`.

## Copied from ez-opd

From `services/scripts/lib/` at ez-opd commit `d0f845d36d4308a104139ab13dc9e7b1b9536cb0`:
`bandit.mjs`, `models.json`, `models.sh`, `provider-draw.json`,
`provider-quota.mjs`, `provider-quota.sh`, `provider-gate.sh`, `worker-caps.sh`,
`state-dir.sh`; and from `model-runs.sh` the locked `append` (inside `record.sh`).
Logic is as it was. The only edits are the env names below.

New: `draw.sh`, `record.sh`, `codex-available.sh` (the `codex_cli_ready` check
that `provider-gate.sh` gets from `codex-child.sh`), `worker-draw.test.ts`.

## Env

| name | meaning |
|---|---|
| `AGENT_STATE_DIR` | state dir (`model-runs.jsonl`, `providers/`). Read first; else `EZOPD_STATE_DIR`; else `state_dir` in `.agent/local.env` of the repo you run in. Point both callers at `~/src/ez-opd/state` to share them. |
| `AGENT_DRAW_SEED` | seed the draw. Read first; `EZOPD_DRAW_SEED` still works. |
| `AGENT_PROVIDER_WEIGHTS` | JSON provider weights for `bandit.mjs`. Read first; `EZOPD_PROVIDER_WEIGHTS` still works. `draw.sh` sets it. |

Also read (unchanged): `AGENT_TOOLS_HOME/worker-caps.json`, `EZOPD_RUNTIME_DIR`
(run records live under `<runtime>/run-records`, default `$TMPDIR/ez-opd`).

## draw.sh

`draw.sh --class docs|tooling|ui|backend|schema --size s|m|l|xl [--exclude-branch B]`

The draw block of `spawn-worker.sh --dry-run`: available providers, cells from
the registry × efforts, provider weights, bandit draw. Line 1 is the cell
(`ant:<id>@<effort>`), line 2 the why. Only `native` (`ant:`) and `gpt`
(`oai:`) are drawn, so with antigravity signed in the weights differ from
`--dry-run`'s.

## record.sh

- `record.sh path <name>`: the run-record dir for `<name>`.
- `record.sh <dir> --pid P --provider claude|openai|codex|antigravity --agent worker|reviewer [--model M] [--effort E] [--cwd D]`:
  writes `pid`, `pid-start`, `provider`, `agent`, `start-epoch` (and the optional
  files) as ez-opd's codex child does. `worker-caps.sh` counts it while the pid
  lives and marks it done (exit-code 137) once it is dead.
- `record.sh finish <dir> <row-json>`: appends the row to `model-runs.jsonl` with
  the locked `append` (once per record) and marks the record `done`.

- `record.sh append <row-json>`: appends one row (the `kind:review` row after each reviewer verdict) to `model-runs.jsonl`.