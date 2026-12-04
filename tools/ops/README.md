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

Run `mailroom-session` without arguments for usage. Use the mailroom to bring
Lark messages into [role inboxes](../watch/README.md#role-inboxes). An
`@<role>` mention addresses a specific role. Unaddressed messages go to the
product lane's roles. Login and refresh credentials stay in the macOS keychain.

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

Run `bun tools/launchd/install-ops.ts` without arguments for usage. From the
checkout whose PRs go in the digest, preview the plists before installing
and follow the printed `launchctl` instructions. The mailroom installer
writes one job per role with an accessible login.
