# Role sessions and the session bus

Role sessions (PM, one TL per lane) run as separate processes and cannot message each other directly. A **session bus** — one inbox directory of small marker files per role — bridges them. Skip the bus when the [state directory](#state-directory) is unset.

## State directory

The state directory comes from `AGENT_STATE_DIR` or, when unset, the
`state_dir` key in `$AGENT_TOOLS_HOME/agent.env`. The default config directory
is `~/.config/agent-tools`. The file uses one `key=value` per line and supports
`#` comments. Read everything after the first `=` as the value and expand a
leading `~/` to the home directory. Without a configured directory,
`boot-report` skips its state sections, the agent-ui plugin omits state data,
and pi's pr-watch skips discovery unless `PR_WATCH_DIR` is set.

`<state>` is the resolved state directory. Its entries are fixed names: `gh-status/`, `board-snapshot.md`, `session-bus/`, `self-events/`, `comment-cursor/`, `warm-snapshot/`, `gate/`, `chains/`, `notes/`, `rules-read/`. What a role keeps between sessions is keyed by role (`pm-<harness>-<lane>`), never by session: the inbox `<state>/session-bus/<role>-inbox/` with an `archive/` subdirectory, the handoff note `<state>/notes/<role>.md`, the rules-read stamp `<state>/rules-read/<role>.stamp`, and the comment cursor `<state>/comment-cursor/<role>.json`. `boot-report <role>` prints the paths a boot needs, such as a missing inbox or cursor and the stamp command; use those, never a guessed path.

## Inbox

- (a) At boot, sweep your OWN inbox: act on each message, then move it to `archive/`.
- (b) Arm a watcher on your inbox so a peer's ping wakes you mid-session: one standing watch running a SINGLE-SHOT blocking wait (prefer the runtime's monitor facility where background shells are reaped). Re-arm only AFTER each fired message is acted on and archived: bus fires are file-PRESENCE-based, so an auto-re-arm that precedes the sweep re-fires instantly on the unarchived file and floods until the watcher is killed.
- (c) Route cross-lane handoffs (lock requests, unblock notices, decision-landed pings, review handbacks) through the PEER's inbox, never relayed through the user.
- (d) Every message is self-contained: frontmatter `from/subject/refs` plus a body; the reader shares none of your conversation context.
- (e) The bus is NOT chat: only handoffs that would otherwise need the user to copy-paste between sessions.
- (f) Gate and poller events written straight into an inbox are not peer messages: after acting, move them to the same `archive/`.
- Watchers die with machine sleep; the boot sweep is the safety net.

## Wrap

When the user says wrap, run these in order and report each result:

1. In Claude Code, mark the session wrapped so watch-guard allows the stop (other harnesses skip this step): `mkdir -p /tmp/cc-session-roles && touch "/tmp/cc-session-roles/$CLAUDE_CODE_SESSION_ID.wrapped"`.
2. Stop every worker and watcher this session started; name a worker still running and wait for it.
3. Sweep the inbox: act on or forward each pending message, then move it to `archive/`.
4. Overwrite the handoff note (`<state>/notes/<role>.md`) with the state the next boot needs: at most 40 lines, no history.
5. Save the day's lessons to memory, one index line each.
