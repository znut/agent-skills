# plan quota

Footer status showing the OpenAI Codex plan quota:

```
oai 5h:78%(1:32am) wk:19%(tue 12:04am)
```

OpenAI is
initialized from `GET https://chatgpt.com/backend-api/wham/usage`, then updated
from the `x-codex-*-used-percent`, window, and reset headers on normal model
responses; after the first header update, the extension stops polling OpenAI.

`%` = used, reset times in local timezone. The segment turns warning-colored
when any window has ≤15% remaining. A trailing `?` marks stale data.

## Antigravity pools

After `oai` the footer shows the Antigravity gemini pool (`gem`) and the
Claude+GPT pool (`agy-c`), the same segments `~/.claude/hooks/statusline.sh`
draws for Claude Code:

```
gem 5h:86%(3pm) wk:47%(sat 3pm) agy-c 5h:0% wk:100%(sat 5am)
```

They come from the snapshot the draw caches at
`$EZOPD_STATE_DIR/providers/agy-quota.json` (state dir default
`~/src/ez-opd/state`); the extension makes no request for them. A cache with no
`groups` key is read as the gemini pool. A window whose reset has passed shows
`0%` with no reset time. Percentages round like `printf %.0f`; resets show the
local hour, plus the weekday for `wk`. A pool turns warning-colored at ≥85%
used in either window. The file is reread at session start, every 30s and after
each agent run. A missing or unreadable cache shows nothing.

## Install

Symlink into pi's extension dir (same pattern as the sibling extensions):

```bash
mkdir -p ~/.pi/agent/extensions/plan-quota
ln -sf "$PWD/index.ts" ~/.pi/agent/extensions/plan-quota/index.ts
```

Then `/reload` (or restart pi). The segment appears after the first fetch.

## Configuration

| Variable             | Default | Meaning                                                                                          |
| -------------------- | ------- | ------------------------------------------------------------------------------------------------ |
| `QUOTA_POLL_SECONDS` | `60`    | Poll interval; `0` disables polling (refreshes after agent turns continue, throttled to 20s) |
| `EZOPD_STATE_DIR`    | `~/src/ez-opd/state` | Holds `providers/agy-quota.json`, the Antigravity pool cache                  |

Credential source: `~/.pi/agent/auth.json` → `openai-codex` (`access` and `accountId`). A missing credential leaves the
segment dimmed.
