# worker-draw

The worker draw and run record shared by `spawn-worker`, the pi subagent
extension (`pi/extensions/subagent/`) and any repo that sources these scripts,
so they draw from, and log to, the same state. Needs `bun`, `jq`, `bash`.

## Origin

Copied from a product repo's `scripts/lib/`:
`bandit.mjs`, `models.example.json`, `models.sh`, `provider-draw.example.json`,
`provider-quota.mjs`, `provider-quota.sh`, `provider-gate.sh`, `worker-caps.sh`,
`state-dir.sh`.
Logic is as it was, except the env names below, where `state-dir.sh` and
`stateDirFor` find the state dir (§Env), and the draw in `bandit.mjs` (§Draw).

New: `draw.sh`, `record.sh`, `run-db.mjs`, `score.mjs`, `sync-github.mjs`, `worker-draw.test.ts`, `slot-count.test.ts`. The caller
chooses which providers it can run.

## Config

`models.json` and `provider-draw.json` are not in git. Every reader uses
`$AGENT_TOOLS_HOME/config/worker-draw/<name>.json` (`AGENT_TOOLS_HOME` defaults
to `~/.config/agent-tools`) and falls back to `models.example.json` /
`provider-draw.example.json` beside the scripts. Copy an example there to change it.

## Env

The scripts read the [state directory](../README.md#state-directory).

See [state-dir.sh](state-dir.sh) for derived paths.

| Input | Meaning |
|---|---|
| `AGENT_DRAW_SEED` | Seed for the draw. |
| `$AGENT_TOOLS_HOME/worker-caps.json` | Machine-wide limits for active workers (optional `lanes` map caps a single lane). |

## Slots

Reviewers never count; liveness = live pid + start time, or owner session alive + subagent not finished; marker files never decide. See [slot-count.test.ts](slot-count.test.ts).

## Commands

Run `draw.sh --help`, `record.sh --help` or `run-db.mjs --help` for usage. Use the draw when a
caller needs a model and effort from the shared registry and quota policy.
Use the recorder to make work count toward machine-wide caps until it ends
and include its outcome in future draws.

## Run log

Every run row goes to `worker-draw.db` (SQLite, in the state directory) and to
`model-runs.jsonl` or `model-runs-handoffs.jsonl`. The draw and the panes read
the database. The JSON logs are still written because `model-runs.sh` reads
them: `exclude-native` selects rows by `agent` and `tokens_out_exact`, which the
database does not keep, and a finished run's first-cell and ticket lookups.
Writes go through `record.sh append`, which hands the row to `run-db.mjs`: the
log append happens inside the database's write transaction, so the database
lock keeps appends from interleaving. If the database cannot be written, the
row still reaches the log and `run-db.mjs import` rebuilds the database from
the logs.

`runs.run_id` is not unique: a run_id names an agent session, and a resumed
session logs one more row, sometimes at another effort or on another branch.
A `run_revision` row updates the matching run (same run_id, or task when there
is none, and same ts) in the database; it stays in the log, where
`exclude-native` reads it to skip the rows it already left out.

## Draw

`draw.sh` uses `bandit.mjs` on `worker-draw.db`. `sync-github.mjs` backfills `pr_merged` and `codex_finding` (`P0`/`P1`/`P2`) events from GitHub into `branch_events` (and `model-runs.jsonl`), and `draw.sh` triggers a non-blocking background refresh at most every 5 minutes so routine auto-merged PRs without local reviews score accurately.

`score.mjs` gives each branch one score in [0, 1], or none while it is pending
or its result says nothing about the cell (a quota hand-off, a provider fault,
a question). The draw, the Draw pane and the Runs pane all read this one score.
A branch belongs to the cell of its first worker run.

`bandit.mjs` draws by Thompson sampling: each cell's Beta posterior shrinks
from all its branches, to the task class, to the size tier (`s`/`m` small,
`l`/`xl` large), and every branch counts with a 14-day half-life. A cell with
no branches samples from Beta(1.5, 1.5). The score is `theta^2 / (relCost^0.50 * relWall^0.45) * providerWeight`, where `relCost` is the cell's median worker cost relative to its provider's median and `relWall` is its median wall time relative to 10 minutes. There is no separate explore step.

### Known limits

- A database the earlier writer created before any import lacks the older
  log history until `run-db.mjs import`.
- `--exclude-branch` and the Runs pane's class of a reviewer run match a branch
  by name across repos.
- The backtest drops a branch from training when another repo has a newer
  branch of the same name, and drops a branch that was pending at the cut-off
  and failed by timing out later.
- A row without `cost_usd` prices all cache writes at the 5-minute rate: the
  database keeps one cache-write count.
