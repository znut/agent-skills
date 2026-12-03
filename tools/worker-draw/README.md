# worker-draw

The worker draw and run record of ez-opd's `scripts/spawn-worker.sh`, copied so
the pi subagent extension (`pi/extensions/subagent/`) and ez-opd draw from, and
log to, the same state. Needs `bun`, `jq`, `bash`.

## Copied from ez-opd

From `services/scripts/lib/` at ez-opd commit `6f14ad1eeffa09143d8bee5081928b0bbe792d80`:
`bandit.mjs`, `models.example.json`, `models.sh`, `provider-draw.example.json`,
`provider-quota.mjs`, `provider-quota.sh`, `provider-gate.sh`, `worker-caps.sh`,
`state-dir.sh`; and from `model-runs.sh` the locked `append` (inside `record.sh`).
Logic is as it was, except the env names below and where `state-dir.sh` and
`stateDirFor` in `bandit.mjs` find the state dir (§Env).

New: `draw.sh`, `record.sh`, `worker-draw.test.ts`. The `codex` and `agy` CLI checks of
`provider-gate.sh` are gone: the caller says which providers it can run (`--providers`).

## Config

`models.json` and `provider-draw.json` are not in git. Every reader uses
`$AGENT_TOOLS_HOME/config/worker-draw/<name>.json` (`AGENT_TOOLS_HOME` defaults
to `~/.config/agent-tools`) and falls back to `models.example.json` /
`provider-draw.example.json` beside the scripts. Copy an example there to change it.

## Env

The state dir is set once per machine in `$AGENT_TOOLS_HOME/agent.env`
(`AGENT_TOOLS_HOME` defaults to `~/.config/agent-tools`), so every repo and
worktree shares it: `key=value` lines, a leading `~/` read as `$HOME`. Its one
key is `state_dir`, e.g. `state_dir=~/src/ez-opd/state`. With neither
`AGENT_STATE_DIR` nor that key, the scripts stop with one line naming the file.
They export the state paths under the names ez-opd's scripts read
(`EZOPD_STATE_DIR`, `EZOPD_GH_STATUS_DIR`, `EZOPD_SESSION_BUS_DIR`,
`EZOPD_SELF_EVENTS_DIR`, `EZOPD_RUNTIME_DIR`, `RUN_RECORD_DIR`), plus
`EZOPD_WORKTREES_DIR`: kept when set, else `<primary checkout>-worktrees`
beside the checkout you run in (e.g. `~/src/ez-opd/services-worktrees`).

| name | meaning |
|---|---|
| `AGENT_STATE_DIR` | state dir (`model-runs.jsonl`, `providers/`). Read first; else `state_dir` in `agent.env`. |
| `AGENT_DRAW_SEED` | seed the draw. Read first; `EZOPD_DRAW_SEED` still works. |
| `AGENT_PROVIDER_WEIGHTS` | JSON provider weights for `bandit.mjs`. Read first; `EZOPD_PROVIDER_WEIGHTS` still works. `draw.sh` sets it. |

Also read (unchanged): `AGENT_TOOLS_HOME/worker-caps.json`, `EZOPD_RUNTIME_DIR`
(run records live under `<runtime>/run-records`, default `$TMPDIR/ez-opd`).

## draw.sh

`draw.sh --class docs|tooling|ui|backend|schema --size s|m|l|xl [--exclude-branch B] [--providers ant,oai,gem]`

The draw block of `spawn-worker.sh --dry-run`: available providers, cells from
the registry × efforts, provider weights, bandit draw. `--providers` names the providers the caller can run (`ant`, `oai`, `gem`); only their
cells are drawn, quota, caps and the bandit as before. `oai` and `gem` are runnable iff listed.
Without it every provider counts as runnable (no `codex` or `agy` CLI check; ez-opd will pass
its own checks' results when it switches). The pi extension passes it from
`~/.pi/agent/auth.json`: `ant` for an anthropic entry, `oai` for openai-codex.
Line 1 is the cell
(`ant:<id>@<effort>`), line 2 the why.

## record.sh

- `record.sh path <name>`: the run-record dir for `<name>`.
- `record.sh <dir> --pid P --provider claude|openai|codex|antigravity --agent worker|reviewer [--model M] [--effort E] [--cwd D]`:
  writes `pid`, `pid-start`, `provider`, `agent`, `start-epoch` (and the optional
  files) as ez-opd's codex child does. `worker-caps.sh` counts it while the pid
  lives and marks it done (exit-code 137) once it is dead.
- `record.sh finish <dir> <row-json>`: appends the row to `model-runs.jsonl` with
  the locked `append` (once per record) and marks the record `done`.
  `finish` and `append` add `repo`, the GitHub repository name of the
  current directory's `origin` (e.g. `ez-opd-services`), to a row without one;
  outside a GitHub checkout the row stays as given.

- `record.sh append <row-json>`: appends one row (the `kind:review` row after each reviewer verdict) to `model-runs.jsonl`.