# agent-skills

These skills help one person run product and engineering work through
subagents. Workers use separate git worktrees and own each task through checks,
review, and push. Repos that use PRs get one small PR per task.

The skills contain no project facts or model choices. Each repo keeps its rules
in `.agent/orchestrate.md` and its agent definitions in the active harness's
project files. Claude Code and Codex can read the same repo rules while each
uses its own agent file format.

## Skills

| Skill or procedure | Work |
| --- | --- |
| `pm-v2` | Settle product choices, prepare a ticket, and dispatch a worker. |
| [Worker procedure](worker/worker.md) | Own one task through checks, review, and delivery. |
| `review-gate` | Review the committed diff and return PASS, BLOCK, or ERROR. |
| `upload-screenshot` | Upload synthetic UI screenshots to R2 and print Markdown for the PR body. |

## Install

Clone this repo. Link `pm-v2/`, `review-gate/`, and `upload-screenshot/` into
the skill folder for the harness you use:

- Claude Code: `~/.claude/skills/`
- Codex: `~/.codex/skills/`
- Pi: `~/.pi/agent/skill-library/` for the subagent extension

A link lets a pull in this repo update the installed skill at once.
The [launcher installer](tools/launchers/README.md#install) clears dangling skill links.

In cloud environments, install the agent-skills skills in the environment's
setup script using the same links for the harness that runs the task.

## Upload screenshot

Run [`upload-screenshot/upload-screenshot.sh`](upload-screenshot/upload-screenshot.sh)
from the target checkout. Run it without arguments to print usage. It needs
Bun and one image converter (`cwebp`, ImageMagick, or macOS `sips`). It prints
the public URL and Markdown. Upload only synthetic screenshots.

- Set `R2_ACCOUNT_ID`, `R2_BUCKET`, and `R2_PUBLIC_HOST` (a hostname without a
  scheme). Provide `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` together.
- Environment values take precedence. On a laptop, put all five values,
  including credentials, in `~/.config/<repo>/r2-screenshots.env` as shell
  assignments. `<repo>` is the repository name in the checkout's GitHub
  `origin`.
- In cloud tasks, inject all five variables in the environment. Set the
  credentials in the environment's secret settings.

## Tools

For pipeline sessions, see the [state directory layout](tools/README.md#state-directory),
[role names](tools/watch/README.md#role-names), [role inboxes](tools/watch/README.md#role-inboxes),
and [worker delivery rules](tools/launchers/README.md#worker-delivery).

`tools/` contains optional local programs: a PR status poller that turns
GitHub into local files, a board snapshot, a per-clone gh identity wrapper, a session boot report,
a worktree hook, and [user-level hooks](tools/hooks/README.md). The
[lane watcher](tools/watch/README.md), [Draw and Runs panes](tools/pane/README.md),
and [daily summary and mailroom](tools/ops/README.md) also run from the shared
install. See [tools/README.md](tools/README.md) for machine setup.

## Plugins

`plugins/` holds Claude Code plugins. `plugins/agent-ui` adds `/workers`, a
pane of the session's child runs (GPT, Claude, Claude review panels) with each
run's live tail on click, opens itself at start in
PM and TL sessions. Above its
child runs it draws the session's dispatch chains, one line each,
`#4545 → #4549 → #4552`: the newest issue Done on the board ticked green (older Done ones
dropped), an issue a running row's label names in the accent colour, each `#N` linked to its
issue with its board title shown on hover. Load it for one session with
`claude --plugin-dir <clone>/plugins/agent-ui`, or for every session by adding
that path to `CLAUDE_CODE_PLUGIN_DIRS` in the `env` block of
`~/.claude/settings.json`. Its paths are `userConfig` options in `/config`;
each option's description in its `plugin.json` says what an empty value does.
Set `childrenDir` to the folder of child run out-dirs: empty, the pane lists no
child runs from disk and says to set it. The pane also reads the `run-records`
folder beside it, so a `childrenDir` still on the older `kimi-children` name
finds the newer runs. The pane lists only runs whose `owner-session` file holds
this session's id, and reads each run's kind from its `provider` file alone.
Running rows come first and are never capped; a finished worker whose reviewer
still runs sorts with them and shows that reviewer. Review panels come from the clone's git common
directory (`.review-panel/`), gh-status and board state from
the [state directory](tools/README.md#state-directory), and
ticket links from the GitHub repository of the session clone's `origin` remote
(no GitHub remote, no link). The avatars draw as terminal
pictures, which kitty and Ghostty show.
Check it with `claude plugin validate`, `claude plugin test` and `tsc -p` on
that folder.

Load [fyi](plugins/fyi/README.md) alongside agent-ui for Claude Code
PM sessions. It runs the boot report on `/pm-v2 <lane>`, delivers watcher
[event lines](tools/watch/EVENTS.md) as turns, and keeps the prompt cache warm
while the lane is idle.

Load [image-peek](plugins/image-peek/README.md) to see the images sessions name drawn in place.
Run each plugin's tests with `claude plugin test` in addition to the repo's
`bun test`.

A repo adds its own panels at the top of the pane by listing them in
`.agent/pane-panels.json` at the main checkout's root (no file, no panels):
`[{ "id": "acme", "title": "Acme", "cmd": ["bun", "scripts/pane/acme.mjs"], "refresh_s": 60 }]`.
The pane runs `cmd` as an argv (no shell) in that root, stdin closed, 10 s
limit: at most once per `refresh_s` (default 60, at least 5), collapsed or
expanded, so the collapsed summary stays fresh too; never two runs at once. The
command prints one JSON object on stdout and exits 0; anything else shows
`panel error: <first stderr line>` and keeps the last good rows. The pane runs
the listed commands without asking, with the user's environment: list only
commands you trust, as with a repo hook. The output:

```json
{
  "summary": "north  alpha 78%",
  "tab": "north",
  "tabs": [{
    "id": "north", "label": "north",
    "columns": [
      { "key": "name", "label": "cell", "width": 11 },
      { "key": "n", "label": "n", "width": 3, "align": "right" },
      { "key": "pass", "label": "pass", "width": 10, "kind": "bar" }
    ],
    "rows": [{
      "id": "alpha", "dim": false,
      "cells": { "name": "alpha@med", "n": "9", "pass": { "frac": 0.78, "text": "78%", "tone": "good" } },
      "hover": ["alpha@med · north", "pass 7 / fail 2"]
    }],
    "note": "dim = few runs"
  }]
}
```

`summary` follows the title while collapsed; `tab` is the default tab, and the
user's pick persists per panel id. Cells are strings, or for a `bar` column
`{ frac 0..1, text, tone }`: a bar the column wide in `good`, `mid`, `bad` or
`dim` over a dark track, its text right-aligned inside it. A `dim` row draws
dimmed; `hover` (up to 6 lines) is the row's hover card.
Only `tabs[].id`, `columns` and `rows` are required; a row is cut to the pane
width, never wrapped. Keep cells to narrow single-width text: a wide glyph (CJK, emoji) can
wrap a row. A panel draws at most 12 tabs, 12 columns up to 200 wide, and 100
rows; control characters in any text draw as spaces.

Contract v1.2 adds three optional column keys. `maxWidth` (at least `width`):
after the columns are laid out at their `width` with one space between, the
cells left in the pane width go left to right to columns with a `maxWidth`, each
up to it; `width` stays the minimum. `"keep": "right"` keeps an over-long
value's right end (cut from the left); the default keeps the left end. `{w}` in
a `label` becomes the column's laid-out width: `{ "key": "trend", "label":
"{w}d", "width": 7, "maxWidth": 14, "keep": "right" }` draws its header
as `9d` with 2 spare cells, and the header and rows use that one width.
A header label longer than the column is cut at its right like any cell.

An optional `filters` list replaces the tab chips with one chip row per filter;
together the picks name the tab, whose `id` is the picked option ids joined by
`/` in filter order (`worker/docs`):

```json
"filters": [
  { "id": "role", "options": [{ "id": "worker", "label": "worker" }, { "id": "reviewer", "label": "reviewer" }], "default": "worker" },
  { "id": "class", "options": [{ "id": "all", "label": "all" }, { "id": "docs", "label": "docs" }] }
]
```

Each filter's pick persists per panel and filter; an unset pick, or one the
output no longer offers, falls back to `default`, else the first option. A
combination with no tab draws the columns header and `no data`. With filters a
panel takes at most 3 filters of 12 options and 48 tabs; without them, the tab
chips and `tab` work as above.
