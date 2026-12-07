# worker-draw

The worker draw and run record shared by `spawn-worker`, the pi subagent
extension (`pi/extensions/subagent/`) and any repo that sources these scripts,
so they draw from, and log to, the same state. Needs `bun`, `jq`, `bash`.

## Origin

Copied from a product repo's `scripts/lib/`:
`bandit.mjs`, `models.example.json`, `models.sh`, `provider-draw.example.json`,
`provider-quota.mjs`, `provider-quota.sh`, `provider-gate.sh`, `worker-caps.sh`,
`state-dir.sh`; and from `model-runs.sh` the locked `append` (inside `record.sh`).
Logic is as it was, except the env names below and where `state-dir.sh` and
`stateDirFor` in `bandit.mjs` find the state dir (§Env).

New: `draw.sh`, `record.sh`, `worker-draw.test.ts`. The caller chooses which
providers it can run.

## Config

`models.json` and `provider-draw.json` are not in git. Every reader uses
`$AGENT_TOOLS_HOME/config/worker-draw/<name>.json` (`AGENT_TOOLS_HOME` defaults
to `~/.config/agent-tools`) and falls back to `models.example.json` /
`provider-draw.example.json` beside the scripts. Copy an example there to change it.

## Env

The scripts read the [state directory](../README.md#state-directory)
and stop with a message naming `agent.env` when it is unset.

| Export | Value |
|---|---|
| `AGENT_STATE_DIR` | State directory containing `model-runs.jsonl` and `providers/`. |
| `AGENT_WORKTREES_DIR` | Inherited `AGENT_WORKTREES_DIR`, then `<primary checkout>-worktrees` in a Git checkout. |
| `AGENT_RUNTIME_DIR` | Inherited `AGENT_RUNTIME_DIR`, then `${TMPDIR:-/tmp}/agent-tools`. |
| `RUN_RECORD_DIR` | `run-records/` under the runtime directory. |

See [state-dir.sh](state-dir.sh) for derived paths.

| Input | Meaning |
|---|---|
| `AGENT_DRAW_SEED` | Seed for the draw. |
| `AGENT_PROVIDER_WEIGHTS` | JSON provider weights for `bandit.mjs`, set by `draw.sh`. |
| `$AGENT_TOOLS_HOME/worker-caps.json` | Machine-wide limits for active workers. |

## Commands

Run `draw.sh --help` or `record.sh --help` for usage. Use the draw when a
caller needs a model and effort from the shared registry and quota policy.
Use the recorder to make work count toward machine-wide caps until it ends
and include its outcome in future draws.
