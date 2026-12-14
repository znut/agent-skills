import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { agentStateDir } from "../../../tools/lib/config.mjs"
import { readEvents } from "../../../tools/watch/read-events.mjs"

export default function (pi: ExtensionAPI) {
	let timer: ReturnType<typeof setInterval> | undefined
	pi.on("session_start", (_event, ctx) => {
		clearInterval(timer)
		const state = agentStateDir()
		const id = ctx.sessionManager.getSessionId()
		if (!state || !id || id.includes("/") || id.includes("..")) return
		// boot-report can assign the role after session_start.
		const tick = () => {
			try {
				const role = readFileSync(join("/tmp/pi-session-roles", id), "utf8").trim()
				if (!/^pm-pi-[a-z0-9]+$/.test(role)) return
				const batch = readEvents(state, role)
				if (!batch) return
				pi.sendUserMessage(batch.text.trimEnd(), { deliverAs: "followUp" })
				batch.ack()
			} catch (error) {
				if (error.code !== "ENOENT") ctx.ui.notify(`pr-watch: ${error.message}`, "warn")
			}
		}
		timer = setInterval(tick, 1000)
		timer.unref()
		tick()
	})
	pi.on("session_shutdown", () => clearInterval(timer))
}
