#!/usr/bin/env bun
import { join } from "node:path"
import { paneCache } from "./cache.mjs"
import { bandit, registry } from "./worker-draw.mjs"

const {
	branchOutcomes,
	CLASSES,
	cellStats,
	cellWeights,
	drawCandidates,
	drawShare,
	HALF_LIFE_DAYS,
	rank,
	readRows,
	registryCells,
	seededRandom,
	stateDirFor,
	tierOf,
} = bandit

const stateDir = stateDirFor()
const db = join(stateDir, "worker-draw.db")
const cache = paneCache(stateDir, "draw", [db, `${db}-wal`])
if (cache.hit) {
	console.log(cache.hit)
	process.exit(0)
}
const now = Date.now()
const rows = readRows(stateDir)
const outcomes = branchOutcomes(rows, registry, now).filter((o) => o.y != null && o.cell)
const recentWeights = (() => {
	try {
		return JSON.parse(rows.runs.findLast((row) => row.role === "worker" && row.draw_weights)?.draw_weights ?? "null")
	} catch {
		return null
	}
})()
const providerWeights =
	recentWeights && Object.keys(recentWeights).length
		? recentWeights
		: Object.fromEntries(Object.keys(registry).map((provider) => [provider, 1]))
const providers = [...new Set(Object.keys(providerWeights).map((key) => key.split(":")[0]))]
const models = registryCells(registry, providers)
const drawModels = drawCandidates(registry, providerWeights, models)
const weights = cellWeights(registry, providerWeights, drawModels)
const shortNames = new Map(
	Object.entries(registry).flatMap(([provider, entries]) => entries.map((e) => [`${provider}:${e.id}`, e.name])),
)
const short = (cell) => {
	const [arm, effort] = cell.split("@")
	return `${shortNames.get(arm) ?? arm.split(":")[1]}@${effort === "medium" ? "med" : effort}`
}
const columns = [
	{ key: "cell", label: "cell", width: 11 },
	{ key: "n", label: "n", width: 3, align: "right" },
	{ key: "pass", label: "y", width: 10, kind: "bar" },
	{ key: "worker", label: "w$", width: 5, align: "right" },
	{ key: "reviewer", label: "r$", width: 5, align: "right" },
	{ key: "total", label: "t$", width: 5, align: "right" },
	{ key: "minutes", label: "min", width: 5, align: "right" },
	{ key: "draw", label: "draw", width: 5, align: "right" },
]
const SIZE_OF = { all: null, small: "s", large: "l" }
const mean = (values) => (values.length ? values.reduce((a, v) => a + v, 0) / values.length : null)
const money = (value) => (value == null ? "—" : value.toFixed(2))

const paneRow = ({ ranked, stats, share, matching, scope }) => {
	const { leaf } = stats
	const frac = leaf.n ? leaf.s / leaf.n : 0
	const label = short(ranked.cell)
	const priced = matching.filter((o) => o.workerCost != null && o.reviewerCost != null)
	const worker = mean(priced.map((o) => o.workerCost))
	const reviewer = mean(priced.map((o) => o.reviewerCost))
	const total = worker == null ? null : worker + reviewer
	const walls = matching
		.map((o) => o.wall)
		.filter((w) => w > 0)
		.sort((a, b) => a - b)
	const minutes = walls.length ? walls[walls.length >> 1] / 60 : 0
	const last = matching
		.toSorted((a, b) => b.endMs - a.endMs)
		.slice(0, 3)
		.map((o) => {
			const ticket = o.branch.match(/\d+/)?.[0]
			const result = o.reason === "pass" || o.reason === "penalized" ? o.y.toFixed(2) : o.reason
			return `${ticket ? `#${ticket}` : o.branch} ${result}`
		})
		.join(" · ")
	return {
		id: ranked.cell,
		dim: leaf.n < 3,
		cells: {
			cell: label,
			n: String(leaf.count),
			pass: { frac, text: `${Math.round(frac * 100)}%`, tone: frac >= 0.7 ? "good" : frac >= 0.5 ? "mid" : "bad" },
			worker: money(worker),
			reviewer: money(reviewer),
			total: money(total),
			minutes: minutes.toFixed(1),
			draw: `${Math.round(share * 100)}%`,
		},
		hover: [
			`${label} · ${scope} (${ranked.level}: ${leaf.count} branches, ${leaf.n.toFixed(1)} after decay)`,
			`y ${leaf.s.toFixed(1)} of ${leaf.n.toFixed(1)} · Beta(${ranked.alpha.toFixed(1)}, ${ranked.beta.toFixed(1)})`,
			`cost w$${money(worker)} r$${money(reviewer)} t$${money(total)}/branch · median ${minutes.toFixed(1)} min`,
			`rel cost ${ranked.relCost.toFixed(2)} · rel wall ${ranked.relWall.toFixed(2)} · score ${ranked.score.toFixed(2)}`,
			...(last ? [`last: ${last}`] : []),
		],
	}
}

const classes = ["all", ...CLASSES]
const sizes = Object.keys(SIZE_OF)
const seed = process.env.AGENT_DRAW_SEED || "pane"

const tabFor = (taskClass, size) => {
	const taskSize = SIZE_OF[size]
	const key = `${taskClass}/${size}`
	const stats = cellStats(models, outcomes, taskClass, taskSize, now)
	const shares = drawShare(drawModels, stats, weights, 500, seededRandom(`${seed}:${key}`))
	const tier = tierOf(taskSize)
	const scope = `${taskClass}${tier ? ` ${tier}` : ""}`
	const inScope = (o) =>
		(taskClass === "all" || o.taskClass === taskClass) && (tier == null || tierOf(o.taskSize) === tier)
	const tabRows = rank(models, stats, seededRandom(`${seed}:${key}:rank`), weights)
		.filter((ranked) => stats.get(ranked.cell).leaf.count > 0)
		.map((ranked) =>
			paneRow({
				ranked,
				stats: stats.get(ranked.cell),
				share: shares.get(ranked.cell) ?? 0,
				matching: outcomes.filter((o) => o.cell === ranked.cell && inScope(o)),
				scope,
			}),
		)
		.sort((a, b) => (shares.get(b.id) ?? 0) - (shares.get(a.id) ?? 0))
	return {
		tab: {
			id: key,
			label: key,
			columns,
			rows: tabRows,
			note: `y = branch score; dim = under 3 branches after decay; half-life ${HALF_LIFE_DAYS} d`,
		},
		shares,
	}
}

const built = classes.flatMap((taskClass) => sizes.map((size) => tabFor(taskClass, size)))
const summaryTop = [...built[0].shares].sort((a, b) => b[1] - a[1]).slice(0, 2)
const pick = (i) => `${short(summaryTop[i]?.[0] ?? "—")} ${Math.round((summaryTop[i]?.[1] ?? 0) * 100)}%`
const output = JSON.stringify({
	summary: `all  ${pick(0)} · ${pick(1)}`,
	tab: "all/all",
	filters: [
		{ id: "class", options: classes.map((id) => ({ id, label: id })), default: "all" },
		{ id: "size", options: sizes.map((id) => ({ id, label: id })), default: "all" },
	],
	tabs: built.map(({ tab }) => tab),
})
cache.save(output)
console.log(output)
