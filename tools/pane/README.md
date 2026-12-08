# Draw and Runs panes

Install with `bash tools/launchers/install.sh`. Run `agent-draw-pane` or
`agent-runs-pane` from a checkout to print one JSON panel to stdout. The Draw
pane shows model draw weights. The Runs pane shows recent activity and costs.

To display them in the agent-ui plugin, use these commands in the checkout's
panel list:

```json
[
  { "id": "draw", "title": "Draw", "cmd": ["agent-draw-pane"], "refresh_s": 60 },
  { "id": "runs", "title": "Runs", "cmd": ["agent-runs-pane"], "refresh_s": 60 }
]
```
