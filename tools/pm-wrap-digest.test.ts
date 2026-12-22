import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { extractDigest, resolveSessionFile } from "./pm-wrap-digest.mjs"

test("extractDigest keeps pre-compaction PO turns, strips fyi/tool noise, and pairs latest PM reply", () => {
	const dir = mkdtempSync(join(tmpdir(), "pm-wrap-"))
	try {
		const now = Date.parse("2026-12-16T15:00:00Z")
		const rows = [
			// Older than 24h & untimestamped early line — excluded
			{ message: { role: "user", content: "Untimestamped ancient line" } },
			{ timestamp: "2026-12-14T10:00:00Z", message: { role: "user", content: "Old message" } },
			// Real morning PO turn before compaction
			{ timestamp: "2026-12-16T02:00:00Z", message: { role: "user", content: "The user sent a new message while you were working:\nKeep d1-move for DR, drop HOSTNAME_CACHE\n\nThis is how Claude Code surfaces messages the user sends mid-turn — foo" } },
			{ timestamp: "2026-12-16T02:00:05Z", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", id: "t1", input: {} }, { type: "text", text: "Checking..." }] } },
			{ timestamp: "2026-12-16T02:00:10Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "huge tool dump" }] } },
			{ timestamp: "2026-12-16T02:00:15Z", message: { role: "assistant", content: [{ type: "text", text: "Dispatched drop HOSTNAME_CACHE; kept d1-move untouched." }] } },
			// Noise wakeups + system-reminder with id + compaction boundary
			{ timestamp: "2026-12-16T03:00:00Z", message: { role: "user", content: "The fyi plugin sent a message:\npr:10300 merged abc123" } },
			{ timestamp: "2026-12-16T03:05:00Z", message: { role: "user", content: '<system-reminder id="abc">\nAnother Claude session sent a message:\n</system-reminder>' } },
			{ timestamp: "2026-12-16T03:06:00Z", message: { role: "user", content: "<command-message>pm-v2</command-message>\n<command-name>/pm-v2</command-name>" } },
			{ timestamp: "2026-12-16T04:00:00Z", type: "system", subtype: "compact_boundary" },
			{ timestamp: "2026-12-16T04:00:01Z", message: { role: "user", content: "This session is being continued from a previous conversation" } },
			{ timestamp: "2026-12-16T05:00:00Z", message: { role: "user", content: [{ type: "text", text: "<task-notification><summary>done</summary></task-notification>" }] } },
			// Afternoon PO turn after compaction
			{ timestamp: "2026-12-16T08:00:00Z", message: { role: "user", content: [{ type: "text", text: "Use opt-in auto-ready label only" }] } },
			{ timestamp: "2026-12-16T08:00:20Z", message: { role: "assistant", content: [{ type: "text", text: "Updated skills and sent Platform the 4 guardrails." }] } },
			// A request typed after a slash command
			{ timestamp: "2026-12-16T09:00:00Z", message: { role: "user", content: "<command-message>pm-v2</command-message>\n<command-name>/pm-v2</command-name>\n<command-args>Work through the specs tonight</command-args>" } },
			{ timestamp: "2026-12-16T09:00:00Z", type: "api-request-blob", message: { role: "user", content: [{ type: "text", text: "<system-reminder>x</system-reminder>" }, { type: "text", text: "<command-name>/pm-v2</command-name>\n<command-args>Work through the specs tonight</command-args>" }] } },
			{ timestamp: "2026-12-16T09:00:20Z", message: { role: "assistant", content: [{ type: "text", text: "Both are built." }] } },
		]
		const file = join(dir, "sess-1.jsonl")
		writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n")

		const turns = extractDigest(file, { hours: 24, now })
		expect(turns).toHaveLength(3)
		expect(turns[0].user).toBe("Keep d1-move for DR, drop HOSTNAME_CACHE")
		expect(turns[0].reply).toBe("Dispatched drop HOSTNAME_CACHE; kept d1-move untouched.")
		expect(turns[1].user).toBe("Use opt-in auto-ready label only")
		expect(turns[1].reply).toBe("Updated skills and sent Platform the 4 guardrails.")

		expect(turns[2]).toMatchObject({ user: "Work through the specs tonight", reply: "Both are built." })

		const projects = join(dir, "projects")
		const slugDir = join(projects, "-tmp-my-repo-v1")
		mkdirSync(slugDir, { recursive: true })
		const s1 = join(slugDir, "abc.jsonl")
		writeFileSync(s1, "")
		expect(resolveSessionFile({ sessionId: "abc", cwd: "/tmp/my_repo.v1", projectsRoot: projects })).toBe(s1)
		expect(resolveSessionFile({ cwd: "/tmp/my_repo.v1", projectsRoot: projects })).toBe(s1)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})
