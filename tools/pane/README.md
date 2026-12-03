# Draw and Runs panes

Install with `bash tools/launchers/install.sh`. Run `agent-draw-pane` or
`agent-runs-pane` from a checkout to print one JSON panel to stdout. The Draw
pane reads `model-runs.jsonl` and `model-runs-handoffs.jsonl` for model draw
weights. The Runs pane reads `model-runs.jsonl` for recent activity and costs.

The commands read `AGENT_STATE_DIR` or the `state_dir` setting in
`$AGENT_TOOLS_HOME/agent.env`. The model registry is
`$AGENT_TOOLS_HOME/config/worker-draw/models.json`, overridden by
`MODELS_JSON` and backed by the bundled example. The Draw pane can use a
fixed `AGENT_DRAW_SEED`.

To display them in the agent-ui plugin, use these commands in the checkout's
panel list:

```json
[
  { "id": "draw", "title": "Draw", "cmd": ["agent-draw-pane"], "refresh_s": 60 },
  { "id": "runs", "title": "Runs", "cmd": ["agent-runs-pane"], "refresh_s": 60 }
]
```
