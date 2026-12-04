import { type FSWatcher, watch } from "node:fs"
import { readFile, readdir, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { agentStateDir } from "../../../tools/lib/config.mjs"

const DEFAULT_TYPES = ["merged", "conflict", "checks-failure", "changes-requested", "ready-stale"]

export interface TimelineEntry {
	at?: string
	type?: string
	body?: string
	actor?: string
	sha?: string
}

export interface Finding {
	pr: number
	type: string
	at: number
	detail: string
	/** Repeats of a state, such as a PR still stale, carry no sha and report once. */
	key: string
}

/** Parse one PR timeline file into the findings worth reporting. */
export function findings(
	file: string,
	text: string,
	opts: { types: ReadonlySet<string>; since: number; only?: ReadonlySet<number> },
): Finding[] {
	const match = /^pr-(\d+)\.log$/.exec(file)
	if (!match) return []
	const pr = Number(match[1])
	if (opts.only?.size && !opts.only.has(pr)) return []
	const out: Finding[] = []
	for (const line of text.split("\n")) {
		if (!line.trim()) continue
		let entry: TimelineEntry
		try {
			entry = JSON.parse(line) as TimelineEntry
		} catch {
			continue
		}
		if (!entry.type || !opts.types.has(entry.type)) continue
		const at = Date.parse(entry.at ?? "")
		if (!Number.isFinite(at) || at < opts.since) continue
		const first = entry.body?.split("\n").find((part) => part.trim())
		const detail = [entry.actor, first?.slice(0, 160)].filter(Boolean).join(": ")
		out.push({ pr, type: entry.type, at, detail, key: `${pr}:${entry.type}:${entry.sha ?? ""}` })
	}
	return out
}

export async function discover(cwd: string): Promise<string | undefined> {
	const explicit = process.env.PR_WATCH_DIR
	if (explicit) return explicit
	const state = agentStateDir()
	if (!state) return undefined
	const events = resolve(cwd, state, "gh-status/events")
	try {
		await stat(events)
	} catch {
		return undefined
	}
	return events
}

export default function (pi: ExtensionAPI) {
	const types = new Set(
		(process.env.PR_WATCH_TYPES ?? DEFAULT_TYPES.join(",")).split(",").map((t) => t.trim()).filter(Boolean),
	)
	const reported = new Set<string>()
	const only = new Set<number>()
	let watcher: FSWatcher | undefined
	let dir: string | undefined
	let since = 0
	let session: { id: string; cwd: string } | undefined

	const report = async (file: string) => {
		if (!dir) return
		let text: string
		try {
			text = await readFile(join(dir, file), "utf8")
		} catch {
			return
		}
		const candidates = findings(file, text, { types, since, only }).filter((found) => !reported.has(found.key))
		if (!candidates.length) return
		const { pr } = candidates[0]
		if (!only.has(pr)) {
			if (!session?.id || session.id.includes("/") || session.id.includes("..")) return
			const role = await readFile(join("/tmp/pi-session-roles", session.id), "utf8").then(
				(value) => value.trim(),
				() => "",
			)
			if (!/^pm-[a-z0-9]+-[a-z0-9]+$/.test(role)) return
			const result = await pi.exec("bgh", ["pr", "view", String(pr), "--json", "labels"], {
				cwd: session.cwd,
				timeout: 10000,
			}).catch(() => undefined)
			if (!result || result.code !== 0) return
			try {
				const { labels } = JSON.parse(result.stdout) as { labels: { name: string }[] }
				if (!labels.some(({ name }) => name === `role:${role}`)) return
			} catch {
				return
			}
		}
		for (const found of candidates) {
			if (reported.has(found.key)) continue
			reported.add(found.key)
			pi.sendUserMessage(`pr-watch: #${found.pr} ${found.type}${found.detail ? ` — ${found.detail}` : ""}`, {
				deliverAs: "followUp",
			})
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		since = Date.now()
		session = { id: ctx.sessionManager.getSessionId(), cwd: ctx.cwd ?? process.cwd() }
		dir = await discover(session.cwd)
		if (!dir) return
		try {
			watcher = watch(dir, (_type, file) => {
				if (file) void report(String(file))
			})
		} catch {
			ctx.ui.notify("pr-watch: could not watch the events directory", "warn")
		}
	})

	pi.registerCommand("pr-watch", {
		description: "Watch specific PR numbers or clear them to watch PRs owned by this role",
		handler: async (args, ctx) => {
			only.clear()
			for (const part of args.split(/[\s,#]+/).filter(Boolean)) {
				const n = Number(part)
				if (Number.isFinite(n)) only.add(n)
			}
			if (!dir) {
				ctx.ui.notify("pr-watch: no events directory; set PR_WATCH_DIR", "warn")
				return
			}
			const files = (await readdir(dir).catch(() => [])).filter((f) => /^pr-\d+\.log$/.test(f))
			ctx.ui.notify(
				only.size ? `pr-watch: reporting #${[...only].join(", #")}` : `pr-watch: reporting this role's PRs across ${files.length} timelines`,
				"info",
			)
		},
	})

	pi.on("session_shutdown", async () => {
		watcher?.close()
		watcher = undefined
	})
}
