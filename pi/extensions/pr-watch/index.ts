/**
 * pi pr-watch extension
 *
 * Reports pull-request trouble into the session without polling: a CI failure,
 * a review asking for changes, or a ready PR going stale. Merges and successes
 * stay silent — the human reports those.
 *
 * It reads a directory of per-PR JSONL timeline files written by a repo's own
 * PR poller, one line per event:
 *
 *   events/pr-8318.log → {"at":"2026-12-02T05:37:37.797Z","type":"checks-failure",…}
 *
 * Any producer writing that shape works. Settings, all optional:
 *
 *   PR_WATCH_DIR     explicit events directory; skips discovery
 *   PR_WATCH_TYPES   comma-separated event types to report
 *                    (default: merged,conflict,checks-failure,changes-requested,ready-stale)
 *
 * With no PR_WATCH_DIR the extension looks for `<state_dir>/gh-status/events`,
 * taking `state_dir` from the working directory's `.agent/local.env`. Nothing
 * found means the extension stays quiet.
 *
 * `/pr-watch 8318 8320` narrows reporting to those PRs; `/pr-watch` alone
 * restores every PR in the directory.
 */

import { type FSWatcher, watch } from "node:fs"
import { readFile, readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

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

/** `<state_dir>/gh-status/events` from a repo's `.agent/local.env`, when it has one. */
export async function discover(cwd: string): Promise<string | undefined> {
	const explicit = process.env.PR_WATCH_DIR
	if (explicit) return explicit
	let env: string
	try {
		env = await readFile(join(cwd, ".agent/local.env"), "utf8")
	} catch {
		return undefined
	}
	const line = env.split("\n").find((row) => row.startsWith("state_dir="))
	if (!line) return undefined
	const raw = line.slice("state_dir=".length).trim()
	const dir = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : resolve(cwd, raw)
	const events = join(dir, "gh-status/events")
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

	const report = async (file: string) => {
		if (!dir) return
		let text: string
		try {
			text = await readFile(join(dir, file), "utf8")
		} catch {
			return
		}
		for (const found of findings(file, text, { types, since, only })) {
			if (reported.has(found.key)) continue
			reported.add(found.key)
			pi.sendUserMessage(`pr-watch: #${found.pr} ${found.type}${found.detail ? ` — ${found.detail}` : ""}`, {
				deliverAs: "followUp",
			})
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		since = Date.now()
		dir = await discover(ctx.cwd ?? process.cwd())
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
		description: "Limit PR trouble reports to the given PR numbers; no argument reports every PR",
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
				only.size ? `pr-watch: reporting #${[...only].join(", #")}` : `pr-watch: reporting all ${files.length} PRs`,
				"info",
			)
		},
	})

	pi.on("session_shutdown", async () => {
		watcher?.close()
		watcher = undefined
	})
}
