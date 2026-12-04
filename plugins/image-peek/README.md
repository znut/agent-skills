# image-peek

Draws pictures in the Claude Code terminal, so a screenshot a session mentions shows in place
instead of behind a Finder link. The picture goes to the terminal only; the model never sees it.

It draws under a reply each image path (`/Users`, `/tmp`, `/private`, `/var`) or `https` PNG link
the reply names, up to four, under each finished Read or Write of an image file, and in a pane
on `/peek <absolute path>`. Non-PNG files are converted with macOS `sips`. Pictures need a
terminal that draws them (Ghostty, kitty); elsewhere the path shows as text.

Load it like [lane-wake](../lane-wake/README.md): add this directory to
`CLAUDE_CODE_PLUGIN_DIRS` in the `env` block of `~/.claude/settings.json`.
