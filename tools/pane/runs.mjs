#!/usr/bin/env bun
import { join } from "node:path"
import { shiftDate, tzParts } from "../lib/datetime.mjs"
import { paneCache } from "./cache.mjs"
import { bandit, registry } from "./worker-draw.mjs"

const { branchClassOf, CLASSES, readLines, rowCost, stateDirFor } = bandit

const stateDir = stateDirFor()
const cache = paneCache(stateDir, "runs", [join(stateDir, "model-runs.jsonl")])
if (cache.hit) {
	console.log(cache.hit)
	process.exit(0)
}
const now = Date.now()
const cutoff = now - 14 * 24 * 60 * 60 * 1000
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
const today = tzParts(now, timezone).localDate
const trendDays = Array.from({ length: 14 }, (_, index) => shiftDate(today, index - 13))
const windowDays = Array.from({ length: 20 }, (_, index) => shiftDate(today, index - 19))
const log = readLines(join(stateDir, "model-runs.jsonl"))
const branches = Map.groupBy(log, (row) => row.branch)
const classOf = new Map([...branches].map(([branch, rows]) => [branch, branchClassOf(rows)]))
const outcomes = new Map()
const trendChars = "▁▂▃▄▅▆▇█"

for (const [branchName, rows] of branches) {
	if (!branchName) continue
	const firstWorker = rows.find((row) => row.kind === "run" && row.role === "worker")
	const review = rows.findLast((row) => row.kind === "review")
	if (!firstWorker || !review) continue
	const cls = classOf.get(branchName)
	const cell = `${firstWorker.provider}:${firstWorker.model}@${firstWorker.effort}`
	const passed = review.blocks === 0
	const reviewDay = tzParts(review.ts, timezone).localDate
	for (const key of ["all", cls]) {
		for (const bucket of [cell, "*"]) {
			const tally = outcomes.get(`${key}:${bucket}`) ?? { reviewed: 0, passed: 0, byDay: new Map() }
			tally.reviewed++
			if (passed) tally.passed++
			const dayTally = tally.byDay.get(reviewDay) ?? { reviewed: 0, passed: 0 }
			dayTally.reviewed++
			if (passed) dayTally.passed++
			tally.byDay.set(reviewDay, dayTally)
			outcomes.set(`${key}:${bucket}`, tally)
		}
	}
}
const trendFor = (tally) => {
	return trendDays
		.map((_, index) => {
			let reviewed = 0
			let passed = 0
			for (const day of windowDays.slice(index, index + 7)) {
				const daily = tally?.byDay.get(day)
				if (daily) {
					reviewed += daily.reviewed
					passed += daily.passed
				}
			}
			return reviewed ? trendChars[Math.min(7, Math.floor((passed / reviewed) * 8))] : " "
		})
		.join("")
}
const runs = log
	.filter((row) => row.kind === "run" && Date.parse(row.ts) >= cutoff && Date.parse(row.ts) <= now)
	.map((row) => ({
		...row,
		cls: row.role === "worker" ? (row.task_class ?? classOf.get(row.branch)) : classOf.get(row.branch),
	}))
const columns = [
	{ key: "cell", label: "cell", width: 11 },
	{ key: "n", label: "n", width: 3, align: "right" },
	{ key: "in", label: "in", width: 5, align: "right" },
	{ key: "cache", label: "cache", width: 5, align: "right" },
	{ key: "out", label: "out", width: 5, align: "right" },
	{ key: "wall", label: "wall", width: 5, align: "right" },
	{ key: "cost", label: "$/run", width: 5, align: "right" },
]
const median = (values) => {
	const sorted = values.filter(Number.isFinite).toSorted((a, b) => a - b)
	if (!sorted.length) return null
	const middle = Math.floor(sorted.length / 2)
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}
const percentile90 = (values) => {
	const sorted = values.filter(Number.isFinite).toSorted((a, b) => a - b)
	return sorted.length ? sorted[Math.ceil(sorted.length * 0.9) - 1] : null
}
const compact = (value) => {
	if (value == null) return "—"
	const abs = Math.abs(value)
	if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(abs >= 10_000_000 ? 0 : 1).replace(/\.0$/, "")}M`
	if (abs >= 1_000) return `${(value / 1_000).toFixed(abs >= 10_000 ? 0 : 1).replace(/\.0$/, "")}k`
	return String(Math.round(value))
}
const duration = (value) => {
	if (value == null) return "—"
	if (value >= 60) return `${Math.round(value / 60)}m`
	return `${Math.round(value)}s`
}
const shortModel = (row) => {
	const model = (registry[row.provider] ?? []).find((entry) => entry.id === row.model)
	return `${model?.name ?? row.model ?? "?"}@${row.effort === "medium" ? "med" : (row.effort ?? "?")}`
}
const displayNumber = (value, digits = 1) => (value == null ? "—" : Number(value).toFixed(digits).replace(/\.0$/, ""))
const runCount = (role) => runs.filter((row) => row.role === role).length

const roles = ["worker", "reviewer"]
const classes = ["all", ...CLASSES]
const tabs = roles.flatMap((role) => classes.map((cls) => runsTab(role, cls)))

function runsTab(role, cls) {
	const groups = Map.groupBy(
		runs.filter((row) => row.role === role && (cls === "all" || row.cls === cls)),
		(row) => `${row.provider}:${row.model}@${row.effort}`,
	)
	const rows = [...groups].map(([id, records]) => {
		const cell = shortModel(records[0])
		const ins = records.map((row) => row.tokens_in)
		const outs = records.map((row) => row.tokens_out)
		const cachedShares = records
			.filter((row) => row.tokens_in != null && row.tokens_in > 0 && row.tokens_cached != null)
			.map((row) => row.tokens_cached / row.tokens_in)
		const price = (registry[records[0].provider] ?? []).find((entry) => entry.id === records[0].model)?.usd_per_mtok
		const costValues = records.map((row) => rowCost(row, price))
		const latest = records
			.toSorted((a, b) => Date.parse(b.ts) - Date.parse(a.ts))
			.slice(0, 3)
			.map((row) => (row.ticket != null ? `#${row.ticket}` : row.branch || row.task || "—"))
			.join(" · ")
		const uncached = records.map((row) =>
			row.tokens_in == null
				? null
				: row.tokens_in - (row.tokens_cached ?? 0) - (row.tokens_cache_write ?? 0) - (row.tokens_cache_write_1h ?? 0),
		)
		const cacheRead = records.map((row) => row.tokens_cached)
		const cacheWrite = records.map((row) =>
			row.tokens_cache_write == null && row.tokens_cache_write_1h == null
				? null
				: (row.tokens_cache_write ?? 0) + (row.tokens_cache_write_1h ?? 0),
		)
		const p90in = percentile90(ins)
		const p90out = percentile90(outs)
		const formattedCost = median(costValues)
		const tally = outcomes.get(`${cls}:${id}`)
		return {
			id,
			dim: false,
			cells: {
				cell,
				n: String(records.length),
				in: compact(median(ins)),
				cache: cachedShares.length ? `${Math.round(median(cachedShares) * 100)}%` : "—",
				out: compact(median(outs)),
				wall: duration(median(records.map((row) => row.wall_s))),
				cost: formattedCost == null ? "—" : formattedCost.toFixed(2),
				...(role === "worker" && {
					pass: tally ? `${Math.round((tally.passed / tally.reviewed) * 100)}%` : "—",
					trend: trendFor(tally),
				}),
			},
			hover: [
				`${cell} · ${role} · ${records.length} runs`,
				`in ${compact(median(uncached))} uncached · ${compact(median(cacheRead))} cache read · ${compact(median(cacheWrite))} cache write`,
				`out ${compact(median(outs))} · turns ${displayNumber(median(records.map((row) => row.turns)))}`,
				`p90 in ${compact(p90in)} · p90 out ${compact(p90out)}`,
				`last: ${latest || "—"}`,
			],
		}
	})
	rows.sort((a, b) => Number(b.cells.n) - Number(a.cells.n))
	if (role === "worker") {
		const totalRuns = rows.reduce((sum, row) => sum + Number(row.cells.n), 0)
		const tally = outcomes.get(`${cls}:*`)
		rows.push({
			id: "all",
			dim: false,
			cells: {
				cell: "all",
				n: String(totalRuns),
				pass: tally ? `${Math.round((tally.passed / tally.reviewed) * 100)}%` : "—",
				trend: trendFor(tally),
			},
			hover: [`all · ${totalRuns} worker runs`],
		})
	}
	return {
		id: `${role}/${cls}`,
		label: `${role}/${cls}`,
		columns:
			role === "worker"
				? [
						...columns,
						{ key: "pass", label: "pass", width: 4, align: "right" },
						{ key: "trend", label: "{w}d", width: 7, maxWidth: 14, keep: "right", align: "left" },
					]
				: columns,
		rows,
	}
}

const output = JSON.stringify({
		summary: `${runCount("worker")} worker runs · ${runCount("reviewer")} reviews · 14d`,
		tab: "worker/all",
		filters: [
			{ id: "role", options: roles.map((id) => ({ id, label: id })), default: "worker" },
			{ id: "class", options: classes.map((id) => ({ id, label: id })), default: "all" },
		],
		tabs,
	})
cache.save(output)
console.log(output)
