# plan quota

Footer status showing the OpenAI Codex plan quota:

```
oai 5h:78%(1:32am) wk:19%(tue 12:04am)
```

## Antigravity pools

After `oai` the footer shows the Antigravity gemini pool (`gem`) and the
Claude+GPT pool (`agy-c`), the same segments `~/.claude/hooks/statusline.sh`
draws for Claude Code:

```
gem 5h:86%(3pm) wk:47%(sat 3pm) agy-c 5h:0% wk:100%(sat 5am)
```

They come from the snapshot the draw caches at
`<state dir>/providers/agy-quota.json`; the extension makes no request for them.

## Install

Symlink into pi's extension dir (same pattern as the sibling extensions):

```bash
mkdir -p ~/.pi/agent/extensions/plan-quota
ln -sf "$PWD/index.ts" ~/.pi/agent/extensions/plan-quota/index.ts
```

Then `/reload` (or restart pi). The segment appears after the first fetch.

Credential source: `~/.pi/agent/auth.json` → `openai-codex` (`access` and `accountId`).
