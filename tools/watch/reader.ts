import { isAbsolute } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { agentStateDir } from "../lib/config.mjs"
import { acknowledge, readEvents, rolePattern } from "./read-events.mjs"
import { codexDelivery } from "./codex.ts"

const usage = `usage: watch-lane <pm-harness-lane> [--mcp-server <absolute server.mjs> | --peek | --ack <position>]
Wait for one batch in <state>/events/<role>, saving its byte position in <state>/event-cursors/<role>.
State comes from AGENT_STATE_DIR or state_dir in $AGENT_TOOLS_HOME/agent.env.
For fyi, --peek returns {text, position} without advancing. Use --ack after submission.
AGENT_WATCH_LANE_MAX_WAIT sets the stdout wait in seconds (default 3300).
Codex app delivery requires CODEX_THREAD_ID, CODEX_MCP_NODE_PATH and CODEX_APP_TOOLS_PIPE_PATH.`
const [role, flag, value, ...extra] = process.argv.slice(2)
const wait = process.env.AGENT_WATCH_LANE_MAX_WAIT || "3300"
const state = agentStateDir()
if (!state || !rolePattern.test(role ?? "") || !/^[1-9]\d*$/.test(wait) || extra.length ||
	(flag !== undefined && !(flag === "--mcp-server" && isAbsolute(value ?? "")) &&
		!(flag === "--peek" && !value) && !(flag === "--ack" && value))) {
	console.error(usage)
	process.exit(2)
}

if (flag === "--ack") {
	acknowledge(state, role, value)
	process.exit(0)
}

const timeout = "timeout: no event in 55m. Check open work (handoff note, unanswered asks, queued workers) and continue it before re-arming"
const delivery = flag === "--mcp-server" ? codexDelivery(role, value) : undefined
try {
	const until = delivery ? Infinity : Date.now() + Number(wait) * 1000
	while (true) {
		const batch = readEvents(state, role)
		if (batch && flag === "--peek") {
			console.log(JSON.stringify({ position: batch.position, text: batch.text }))
			break
		}
		if (batch || Date.now() >= until) {
			const text = batch?.text.trimEnd() ?? timeout
			if (delivery) await delivery.send(text)
			else console.log(text)
			batch?.ack()
			break
		}
		await sleep(Math.min(1000, Math.max(0, until - Date.now())))
	}
} finally {
	delivery?.close()
}
