# image-peek

Draws pictures in the Claude Code terminal, so a screenshot a session mentions shows in place
instead of behind a Finder link. The picture goes to the terminal only; the model never sees it.

Pictures need a terminal that draws them (Ghostty, kitty); elsewhere the path shows as text.

Load it like [fyi](../fyi/README.md): add this directory to
`CLAUDE_CODE_PLUGIN_DIRS` in the `env` block of `~/.claude/settings.json`.
