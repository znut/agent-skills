#!/usr/bin/env bun
import { join } from "node:path"
import { paneCache } from "./cache.mjs"
import { bandit, registry } from "./worker-draw.mjs"

const {
	branchClassOf,
	branchSizeOf,
	CLASSES,
	cellStats,
	cellWeights,
	drawCandidates,
	drawShare,
	rank,
	readLines,
	registryCells,
	rowCost,
	SIZES,
	seededRandom,
	stateDirFor,
	WINDOW_DAYS,
} = bandit

const stateDir = stateDirFor()
const cache = paneCache(stateDir, "draw", [join(stateDir, "model-runs.jsonl"), join(stateDir, "model-runs-handoffs.jsonl")])
if (cache.hit) {
	console.log(cache.hit)
	process.exit(0)
}
const log = readLines(join(stateDir, "model-runs.jsonl"))
const handoffs = readLines(join(stateDir, "model-runs-handoffs.jsonl"))
const recentRun = log.findLast((row) => row.kind === "run" && row.role === "worker")
const providerWeights =
	recentRun?.draw_weights && Object.keys(recentRun.draw_weights).length
		? recentRun.draw_weights
		: Object.fromEntries(Object.keys(registry).map((provider) => [provider, 1]))
const providers = [...new Set(Object.keys(providerWeights).map((key) => key.split(":")[0]))]
const models = registryCells(registry, providers)
const drawModels = drawCandidates(registry, providerWeights, models)
const weights = cellWeights(registry, providerWeights, drawModels)
const shortNames = new Map(
	Object.entries(registry).flatMap(([provider, entries]) => entries.map((e) => [`${provider}:${e.id}`, e.name])),
)
const cellParts = new Map(
	models.map((cell) => {
		const [provider, rest] = cell.split(":")
		const [model, effort] = rest.split("@")
		return [cell, { provider, model, effort }]
	}),
)
const branches = [...Map.groupBy(log, (row) => row.branch)].map(([branch, rows]) => ({
	branch,
	rows,
	first: rows.find((row) => row.kind === "run" && row.role === "worker"),
	taskClass: branchClassOf(rows),
	taskSize: branchSizeOf(rows),
	handoff: handoffs.find((row) => row.branch === branch),
	review: rows.findLast((row) => row.kind === "review"),
	returns: rows.filter((row) => row.kind === "tl_return"),
}))
const now = Date.now()
const eligibleBranches = branches.filter(
	({ branch, first, handoff, review, rows }) =>
		branch &&
		first &&
		handoff?.reason !== "quota" &&
		(review || now - Date.parse(rows.at(-1).ts) > 3 * 24 * 3600 * 1000) &&
		now - Date.parse(rows.at(-1).ts) <= WINDOW_DAYS * 24 * 3600 * 1000,
)
const short = (cell) => {
	const [arm, effort] = cell.split("@")
	return `${shortNames.get(arm) ?? arm.split(":")[1]}@${effort === "medium" ? "med" : effort}`
}
const columns = [
	{ key: "cell", label: "cell", width: 11 },
	{ key: "n", label: "n", width: 3, align: "right" },
	{ key: "pass", label: "pass", width: 10, kind: "bar" },
	{ key: "worker", label: "w$", width: 5, align: "right" },
	{ key: "reviewer", label: "r$", width: 5, align: "right" },
	{ key: "total", label: "t$", width: 5, align: "right" },
	{ key: "minutes", label: "min", width: 5, align: "right" },
	{ key: "draw", label: "draw", width: 5, align: "right" },
]
const outcomeOf = (branch) => {
	if (branch.handoff) return "handoff"
	if (branch.returns.length) return branch.returns.at(-1).reason === "bounce" ? "bounce" : "stop"
	const workers = branch.rows.filter((row) => row.kind === "run" && row.role === "worker")
	const oneCell = workers.every(
		(row) =>
			row.provider === branch.first.provider && row.model === branch.first.model && row.effort === branch.first.effort,
	)
	return oneCell && branch.review?.blocks + branch.returns.length <= 1 ? "ok" : "block"
}

const paneRow = ({ cell, tally, share, matching, dim, heading, score }) => {
	const n = tally.successes + tally.failures
	const frac = tally.successes / n
	const label = short(cell)
	const passTone = frac >= 0.7 ? "good" : frac >= 0.5 ? "mid" : "bad"
	const costOf = (row) => {
		const price = registry[row.provider]?.find((entry) => entry.id === row.model)?.usd_per_mtok
		return rowCost(row, price)
	}
	const pricedBranches = matching.map(({ rows }) => {
		const runs = rows.filter((row) => row.kind === "run")
		const workerCosts = runs.filter((row) => row.role === "worker").map(costOf)
		const reviewerCosts = runs.filter((row) => row.role === "reviewer").map(costOf)
		const worker = workerCosts.every((value) => value != null)
			? workerCosts.reduce((sum, value) => sum + value, 0)
			: null
		const reviewer = reviewerCosts.every((value) => value != null)
			? reviewerCosts.reduce((sum, value) => sum + value, 0)
			: null
		return {
			worker,
			reviewer,
			total: worker != null && reviewer != null ? worker + reviewer : null,
		}
	})
	const averageCost = (key) => {
		const priced = pricedBranches.filter((branch) => branch.total != null).map((branch) => branch[key])
		return priced.length ? (priced.reduce((sum, value) => sum + value, 0) / priced.length).toFixed(2) : "—"
	}
	const workerCost = averageCost("worker")
	const reviewerCost = averageCost("reviewer")
	const totalCost = averageCost("total")
	const wall = matching
		.map(({ first }) => first?.wall_s)
		.filter(Number.isFinite)
		.sort((a, b) => a - b)
	const minutes = wall.length ? wall[Math.floor(wall.length / 2)] / 60 : 0
	const last = matching
		.toSorted((a, b) => Date.parse(b.rows.at(-1).ts) - Date.parse(a.rows.at(-1).ts))
		.slice(0, 3)
		.map(({ branch, ...item }) => {
			const ticket = branch.match(/\d+/)?.[0]
			return `${ticket ? `#${ticket}` : branch} ${outcomeOf(item)}`
		})
		.join(" · ")
	return {
		id: cell,
		dim,
		cells: {
			cell: label,
			n: String(n),
			pass: { frac, text: `${Math.round(frac * 100)}%`, tone: passTone },
			worker: workerCost,
			reviewer: reviewerCost,
			total: totalCost,
			minutes: minutes.toFixed(1),
			draw: `${Math.round(share * 100)}%`,
		},
		hover: [
			heading(label, n),
			`pass ${tally.successes} / fail ${tally.failures} · TL returns ${matching.reduce((total, branch) => total + branch.returns.length, 0)}`,
			`cost w$${workerCost} r$${reviewerCost} t$${totalCost}/branch · median ${minutes.toFixed(1)} min${score == null ? "" : ` · score ${score.toFixed(2)}`}`,
			...(last ? [`last: ${last}`] : []),
		],
	}
}

const classes = ["all", ...CLASSES]
const sizes = ["all", ...SIZES]
const seed = process.env.AGENT_DRAW_SEED || "pane"
const branchCount = (taskClass, size) =>
	branches.filter(
		({ first, taskClass: c, taskSize }) =>
			first && (taskClass === "all" || c === taskClass) && (size === "all" || taskSize === size),
	).length
const sharesOf = new Map()
const sharesFor = (taskClass, size) => {
	const key = `${taskClass}/${size}`
	if (!sharesOf.has(key)) {
		const taskSize = size === "all" ? null : size
		let shares
		if (taskClass === "all") {
			shares = new Map(models.map((cell) => [cell, 0]))
			const total = CLASSES.reduce((sum, c) => sum + branchCount(c, size), 0)
			for (const c of CLASSES)
				for (const [cell, share] of sharesFor(c, size))
					shares.set(cell, shares.get(cell) + (total ? (share * branchCount(c, size)) / total : 0))
		} else {
			const stats = cellStats(models, taskClass, log, handoffs, registry, now, taskSize)
			shares = drawShare(drawModels, stats, taskClass, weights, 500, seededRandom(`${seed}:${key}`), taskSize)
		}
		sharesOf.set(key, shares)
	}
	return sharesOf.get(key)
}

const tabFor = (taskClass, size) => {
	const taskSize = size === "all" ? null : size
	const stats = cellStats(models, taskClass, log, handoffs, registry, now, taskSize)
	const shares = sharesFor(taskClass, size)
	const scored = rank(models, stats, seededRandom(`${seed}:${taskClass}/${size}:rank`), undefined, weights)
	const own = taskSize ? "bucket" : "class"
	const rows = scored
		.filter((item) => item.n > 0)
		.map((item) => {
			const cell = item.cell
			const tally = {
				bucket: stats.get(cell).inBucket,
				class: stats.get(cell).inClass,
				pooled: stats.get(cell).pooled,
			}[item.src]
			const { provider, model, effort } = cellParts.get(cell)
			const matching = eligibleBranches.filter(
				({ first, taskClass: c, taskSize: z }) =>
					first.provider === provider &&
					first.model === model &&
					first.effort === effort &&
					(item.src === "pooled" || taskClass === "all" || c === taskClass) &&
					(item.src !== "bucket" || z === taskSize),
			)
			const scope = `${taskClass}${taskSize ? ` ${taskSize}` : ""}`
			return paneRow({
				cell,
				tally,
				share: shares.get(cell) ?? 0,
				matching,
				dim: item.src !== own && taskClass !== "all",
				heading: (label, count) => `${label} · ${scope} (${item.src}: ${count} branches)`,
				score: item.score,
			})
		})
		.sort((a, b) => (shares.get(b.id) ?? 0) - (shares.get(a.id) ?? 0))
	return {
		id: `${taskClass}/${size}`,
		label: `${taskClass}/${size}`,
		columns,
		rows,
		note: `dim = fewer than 5 runs in this ${taskSize ? "bucket" : "class"}; last ${WINDOW_DAYS}d only`,
	}
}

const tabs = classes.flatMap((taskClass) => sizes.map((size) => tabFor(taskClass, size)))
const summaryTop = [...sharesFor("all", "all")].sort((a, b) => b[1] - a[1]).slice(0, 2)
const summary = `all  ${short(summaryTop[0]?.[0] ?? "—")} ${Math.round((summaryTop[0]?.[1] ?? 0) * 100)}% · ${short(summaryTop[1]?.[0] ?? "—")} ${Math.round((summaryTop[1]?.[1] ?? 0) * 100)}%`
const output = JSON.stringify({
		summary,
		tab: "all/all",
		filters: [
			{ id: "class", options: classes.map((id) => ({ id, label: id })), default: "all" },
			{ id: "size", options: sizes.map((id) => ({ id, label: id })), default: "all" },
		],
		tabs,
	})
cache.save(output)
console.log(output)
