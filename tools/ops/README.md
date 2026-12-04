# Daily summary and mailroom

Install the commands with `bash tools/launchers/install.sh` in the
permanent agent-skills checkout. Both read settings from the environment
first, then literal `name=value` lines in `$AGENT_TOOLS_HOME/agent.env`
(default `~/.config/agent-tools/agent.env`). Keep the existing `state_dir`.

## Daily summary

Run `daily-summary [YYYY-MM-DD]` from the checkout whose merged PRs go in
the digest. It uses that checkout's `bgh` identity. It writes the report,
card JSON, last-run stamp and failure diagnostics under the output directory.
A date argument selects a single day. Set `AGENT_DAILY_POST_TO_LARK=1` in the
process environment to send a digest. The scheduled job sets it.

| Setting | Purpose |
| --- | --- |
| `AGENT_DAILY_REPO_DIR` | Absolute path to the checkout. Defaults to the working directory. |
| `AGENT_DAILY_SCREENSHOT_HOST` | Required host for approved screenshot links. |
| `AGENT_DAILY_OUTPUT_DIR` | Output directory. Defaults to `$AGENT_STATE_DIR/daily-summary`. Point it at the existing reports directory during migration to retain the stamp and reports. |
| `AGENT_DAILY_TITLE` | Digest and notification title. Defaults to `Daily digest`. |
| `AGENT_DAILY_LARK_CHAT_ID` | Destination for scheduled or explicitly enabled posting. |
| `AGENT_LARK_KEYCHAIN_SERVICE` | Service holding the existing Lark `app_id` and `app_secret` items. Defaults to `lark-app`. |

## Mailroom

```sh
mailroom-session login --role pm-cc-platform
mailroom-session poll --role pm-cc-platform
mailroom-session post --role pm-cc-platform --text-file message.md
mailroom-session fetch --role pm-cc-platform <messageId>
```

A role is `pm-<harness>-<lane>` (`^pm-[a-z0-9]+-[a-z0-9]+$`). A message with no
`@<role>` mention goes to the product lane's roles; a mention addresses exactly
the named role. Post to the internal channel
by default or use `--channel <channel>`. The tool uses the existing
`mailroom-cursors`, `mailroom-files`, `mailroom-channels.json`, and
`session-bus` under the shared state directory. Login and refresh credentials
stay in the macOS keychain.

| Setting | Purpose |
| --- | --- |
| `AGENT_MAILROOM_ISSUER` | HTTPS OAuth issuer. |
| `AGENT_MAILROOM_RESOURCE` | HTTPS mailroom MCP URL. |
| `AGENT_MAILROOM_KEYCHAIN_SERVICE` | Set to the existing service name to retain existing role logins. Defaults to `agent-tools-mailroom-session`. |
| `AGENT_MAILROOM_BRIDGE_CONFIG` | Optional path to the existing Lark bridge JSON for fetching documents. |
| `AGENT_LARK_KEYCHAIN_SERVICE` | Lark application keychain service for fetching attachments. |

## launchd reinstall

Set the configuration above before rendering either job. For an in-place
replacement, set `AGENT_LAUNCHD_PREFIX` to the common prefix of the existing
job labels. The default is `com.agent-tools`.

From the checkout whose PRs go in the digest:

```sh
bun /path/to/agent-skills/tools/launchd/install-ops.ts daily-summary --apply
bun /path/to/agent-skills/tools/launchd/install-ops.ts mailroom-session --apply
```

These commands write validated plists to `~/Library/LaunchAgents`
(`AGENT_LAUNCH_AGENTS_DIR` overrides) and print the exact `launchctl bootout`
and `launchctl bootstrap` commands for the operator to run. Omit `--apply`
to preview the rendered plists. The mailroom installer writes one 60-second
job per role with an accessible login. The daily job runs at 08:00 local
time. Both log to the existing state directory.
