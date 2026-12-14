import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import prWatch from "./index"

test("Pi delivers only its role's unread lines as one follow-up without calling GitHub", async () => {
	const state = mkdtempSync(join(tmpdir(), "pr-watch-"))
	const prev = process.env.AGENT_STATE_DIR
	const id = crypto.randomUUID()
	const marker = join("/tmp/pi-session-roles", id)
	const delivered: unknown[] = []
	const handlers = new Map<string, Function>()
	try {
		process.env.AGENT_STATE_DIR = state
		mkdirSync(join(state, "events"))
		mkdirSync("/tmp/pi-session-roles", { recursive: true })
		writeFileSync(join(state, "events/pm-cc-platform"), "main:red 123456789\n")
		const lines = 'pr:21 conflict\nbus:pm-cc-product note.md "Hi"'
		writeFileSync(join(state, "events/pm-pi-platform"), lines + "\n")
		prWatch({
			on: (name: string, handler: Function) => handlers.set(name, handler),
			sendUserMessage: (...args: unknown[]) => delivered.push(args),
		} as unknown as Parameters<typeof prWatch>[0])
		const start = () => handlers.get("session_start")!({}, { sessionManager: { getSessionId: () => id } })
		start()
		expect(delivered).toEqual([])
		writeFileSync(marker, "pm-pi-platform")
		for (let i = 0; i < 60 && !delivered.length; i++) await Bun.sleep(30)
		handlers.get("session_shutdown")!()
		start()
		expect(delivered).toEqual([[lines, { deliverAs: "followUp" }]])
	} finally {
		handlers.get("session_shutdown")?.()
		if (prev === undefined) delete process.env.AGENT_STATE_DIR
		else process.env.AGENT_STATE_DIR = prev
		rmSync(marker, { force: true })
		rmSync(state, { recursive: true, force: true })
	}
})
