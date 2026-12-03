# pi extensions

This directory contains extensions for the [`pi`](https://github.com/earendil-works/pi-coding-agent) coding-agent harness.

| extension  | path                        | purpose                                                                        |
| ---------- | --------------------------- | ------------------------------------------------------------------------------ |
| subagent   | `pi/extensions/subagent/`   | `spawn_agent({task, size})`: drawn worker model → worktree → fresh cross-provider review loop → PR/branch, runs recorded via tools/worker-draw; also plain process spawning + parent signalling |
| plan-quota | `pi/extensions/plan-quota/` | OpenAI plan quota footer (`oai 5h:… wk:…`), plus Antigravity `gem` and `agy-c` pools from the cached snapshot |
| pr-watch   | `pi/extensions/pr-watch/`   | Reports a CI failure, a changes-requested review or a stale ready PR as a follow-up message; also merges; silent on green checks |
| web-search | `pi/extensions/web-search/` | `web_search` + `fetch_url` tools (DuckDuckGo, zero-dep, SSRF-guarded) |
| ant-budget | `pi/extensions/ant-budget/` | Anthropic credit left this cycle, a local tally of pi's recorded cost (`ant $…/200 →21 Nov`); header comment holds the settings |

See each extension's README for install and usage instructions.
