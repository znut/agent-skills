import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { CLASSES, SIZES, stateDirFor } from "./run-db.mjs"
import { branchOutcomes, readRows } from "./score.mjs"

export { CLASSES, SIZES, stateDirFor }
export { branchOutcomes, readRows, rowCost } from "./score.mjs"

const DAY_MS = 24 * 3600 * 1000
export const HALF_LIFE_DAYS = 14
export const WALL_HALF_LIFE_DAYS = 3
const PRIOR_N = 3
const THETA_POWER = 2
const COST_POWER = 0.50
const WALL_POWER = 0.85
const WALL_REF_S = 600
export const tierOf = (size) => (size == null ? null : size === "s" || size === "m" ? "small" : "large")

export const seededRandom = (seed) => {
	let h = 2166136261
	for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619)
	let a = h >>> 0
	return () => {
		a = (a + 0x6d2b79f5) >>> 0
		let t = Math.imul(a ^ (a >>> 15), 1 | a)
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

const gamma = (shape, rand) => {
	if (shape < 1) return gamma(shape + 1, rand) * (1 - rand()) ** (1 / shape)
	const d = shape - 1 / 3
	const c = 1 / Math.sqrt(9 * d)
	for (;;) {
		const x = Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand())
		const v = (1 + c * x) ** 3
		if (v > 0 && Math.log(1 - rand()) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v
	}
}

const beta = (a, b, rand) => {
	const x = gamma(a, rand)
	return x / (x + gamma(b, rand))
}

const parseCell = (cell) => {
	const [arm, effort] = cell.split("@")
	const [provider, model] = arm.split(":")
	return { provider, model, effort }
}

const EFFORTS = ["low", "medium", "high", "xhigh"]

export const registryCells = (registry, providers = Object.keys(registry)) =>
	providers.flatMap((provider) =>
		(registry[provider] ?? []).flatMap((m) => (m.efforts ?? EFFORTS).map((effort) => `${provider}:${m.id}@${effort}`)),
	)

const weightKey = (registry, weights, cell) => {
	const { provider, model } = parseCell(cell)
	const group = registry[provider]?.find((entry) => entry.id === model)?.quota_group
	return group && !(provider in weights) ? `${provider}:${group}` : provider
}

export const drawCandidates = (registry, weights, cells = registryCells(registry)) =>
	cells.filter((cell) => {
		const { provider, model } = parseCell(cell)
		const entry = registry[provider]?.find((m) => m.id === model)
		const key = weightKey(registry, weights, cell)
		return entry?.draw !== false && (!Object.keys(weights).length || (weights[key] ?? 0) > 0)
	})

export const cellWeights = (registry, weights, cells) => {
	const totals = {}
	for (const [key, share] of Object.entries(weights)) {
		if (!key.includes(":")) continue
		const [provider] = key.split(":")
		totals[provider] = (totals[provider] ?? 0) + share
	}
	const keys = cells.map((cell) => weightKey(registry, weights, cell))
	const remaining = {}
	for (const key of new Set(keys)) {
		const [provider] = key.split(":")
		remaining[provider] = (remaining[provider] ?? 0) + (weights[key] ?? 1)
	}
	return Object.fromEntries(
		cells.map((cell, i) => {
			const key = keys[i]
			const [provider] = key.split(":")
			const scale = totals[provider] && remaining[provider] ? totals[provider] / remaining[provider] : 1
			return [cell, (weights[key] ?? 1) * scale]
		}),
	)
}

const weightedMedian = (pairs) => {
	if (!pairs.length) return null
	const sorted = pairs.toSorted((a, b) => a[0] - b[0])
	const half = sorted.reduce((total, [, w]) => total + w, 0) / 2
	let seen = 0
	for (const [value, w] of sorted) {
		seen += w
		if (seen >= half) return value
	}
	return sorted.at(-1)[0]
}

const emptyTally = () => ({ s: 0, n: 0, count: 0 })

const levelsFor = (taskClass, tier) => ["pool", ...(taskClass === "all" ? [] : ["class"]), ...(tier ? ["bucket"] : [])]

const posterior = (tallies, levels) => {
	const pool = tallies.pool
	if (levels.length === 1) return { alpha: PRIOR_N / 2 + pool.s, beta: PRIOR_N / 2 + pool.n - pool.s }
	let p = (1 + pool.s) / (2 + pool.n)
	for (const level of levels.slice(1, -1)) p = (PRIOR_N * p + tallies[level].s) / (PRIOR_N + tallies[level].n)
	const leaf = tallies[levels.at(-1)]
	return { alpha: PRIOR_N * p + leaf.s, beta: PRIOR_N * (1 - p) + leaf.n - leaf.s }
}

export const cellStats = (cells, outcomes, taskClass, taskSize, now, halfLifeDays = HALF_LIFE_DAYS) => {
	const tier = tierOf(taskSize)
	const levels = levelsFor(taskClass, tier)
	const weightOf = (o) => (halfLifeDays === Infinity ? 1 : 0.5 ** (Math.max(0, now - o.endMs) / DAY_MS / halfLifeDays))
	const wallHalfLife = halfLifeDays === Infinity ? Infinity : Math.min(halfLifeDays, WALL_HALF_LIFE_DAYS)
	const wallWeightOf = (o) => (wallHalfLife === Infinity ? 1 : 0.5 ** (Math.max(0, now - o.endMs) / DAY_MS / wallHalfLife))
	const stats = new Map(
		cells.map((cell) => [
			cell,
			{ tallies: { pool: emptyTally(), class: emptyTally(), bucket: emptyTally() }, costs: [], walls: [] },
		]),
	)
	const allCosts = []
	for (const o of outcomes) {
		if (!o.cell || o.endMs > now) continue
		const s = stats.get(o.cell)
		if (s && o.wall > 0 && (o.y != null || o.reason === "pending")) s.walls.push([o.wall, wallWeightOf(o)])
		if (o.y == null) continue
		const w = weightOf(o)
		if (o.workerCost > 0) allCosts.push([o.workerCost, w])
		if (!s) continue
		const inClass = taskClass === "all" || o.taskClass === taskClass
		const inBucket = inClass && tier != null && tierOf(o.taskSize) === tier
		for (const [level, hit] of [
			["pool", true],
			["class", inClass],
			["bucket", inBucket],
		]) {
			if (!hit) continue
			const t = s.tallies[level]
			t.s += w * o.y
			t.n += w
			t.count++
		}
		if (o.workerCost > 0) s.costs.push([o.workerCost, w])
	}
	const globalCost = weightedMedian(allCosts)
	for (const [, s] of stats) {
		s.cost = weightedMedian(s.costs)
		s.wall = weightedMedian(s.walls)
		s.relCost = s.cost && globalCost ? s.cost / globalCost : 1
		s.relWall = s.wall ? s.wall / WALL_REF_S : 1
		s.level = levels.at(-1)
		s.leaf = s.tallies[s.level]
		Object.assign(s, posterior(s.tallies, levels))
	}
	return stats
}

export const rank = (cells, stats, rand, providerWeights = {}) =>
	cells
		.map((cell) => {
			const s = stats.get(cell)
			const theta = beta(s.alpha, s.beta, rand)
			const weight = providerWeights[cell] ?? providerWeights[parseCell(cell).provider] ?? 1
			return {
				cell,
				level: s.level,
				n: s.leaf.n,
				count: s.leaf.count,
				mean: s.leaf.n ? s.leaf.s / s.leaf.n : null,
				alpha: s.alpha,
				beta: s.beta,
				relCost: s.relCost,
				relWall: s.relWall,
				theta,
				score: (theta ** THETA_POWER / (s.relCost ** COST_POWER * s.relWall ** WALL_POWER)) * weight,
			}
		})
		.sort((a, b) => b.score - a.score)

const workedCells = (branch, runs, cells) => {
	const worked = new Set(
		runs
			.filter((r) => r.role === "worker" && r.status !== "provider_fault" && r.branch === branch)
			.map((r) => `${r.provider}:${r.model}@${r.effort}`),
	)
	return cells.filter((cell) => worked.has(cell))
}

const fmt = (r) =>
	`${r.cell} n=${r.n.toFixed(2)} count=${r.count} a=${r.alpha.toFixed(2)} b=${r.beta.toFixed(2)} rel_cost=${r.relCost.toFixed(2)} rel_wall=${r.relWall.toFixed(2)} theta=${r.theta.toFixed(4)} score=${r.score.toFixed(4)}`

export const drawShare = (cells, stats, providerWeights, draws, rand) => {
	const tally = new Map(cells.map((cell) => [cell, 0]))
	for (let i = 0; i < draws; i++) {
		const [best] = rank(cells, stats, rand, providerWeights)
		tally.set(best.cell, tally.get(best.cell) + 1)
	}
	return new Map([...tally].map(([cell, count]) => [cell, count / draws]))
}

const TEST_DAYS = 3
const HALF_LIVES = [
	["no decay", Infinity],
	["14 d", 14],
	["7 d", 7],
]

const backtest = (cells, providerWeights, rows, registry, now, draws) => {
	const cutoff = now - TEST_DAYS * DAY_MS
	const outcomes = branchOutcomes(rows, registry, now)
	const late = new Set(outcomes.filter((o) => o.endMs > cutoff).map((o) => o.branch))
	const done = new Set(outcomes.map((o) => o.branch).filter((b) => !late.has(b)))
	const before = { runs: rows.runs.filter((r) => done.has(r.branch)), events: rows.events.filter((e) => done.has(e.branch)) }
	const train = branchOutcomes(before, registry, cutoff).filter((o) => o.y != null && o.cell)
	const test = outcomes.filter((o) => o.y != null && o.cell && o.endMs > cutoff)
	const scored = [...train, ...test]
	const totals = HALF_LIVES.map(() => ({ weight: 0, pass: 0, cost: 0 }))
	for (const c of CLASSES)
		for (const size of [null, "s", "l"]) {
			const tier = tierOf(size)
			if (tier && !scored.some((o) => o.taskClass === c && tierOf(o.taskSize) === tier)) continue
			const heldOut = cellStats(cells, test, c, size, now, Infinity)
			const leafCount = (stats, cell) => stats.get(cell).leaf.count
			const weight = cells.reduce((t, cell) => t + leafCount(heldOut, cell), 0)
			const runs = HALF_LIVES.map(([, days]) => {
				const stats = cellStats(cells, train, c, size, cutoff, days)
				return { stats, share: drawShare(cells, stats, providerWeights, draws, seededRandom(`backtest:${c}:${size}`)) }
			})
			console.log(`class ${c} size ${tier ?? "any"} (${draws} draws per window, ${weight} held-out branches)`)
			console.log(["cell", "held-out n", ...HALF_LIVES.flatMap(([label]) => [`${label} n`, `${label} draw%`])].join("\t"))
			for (const cell of cells)
				console.log(
					[
						cell,
						leafCount(heldOut, cell),
						...runs.flatMap(({ stats, share }) => [leafCount(stats, cell), (100 * share.get(cell)).toFixed(1)]),
					].join("\t"),
				)
			runs.forEach(({ share }, i) => {
				const sum = (f) => cells.reduce((t, cell) => t + share.get(cell) * f(heldOut.get(cell)), 0)
				const line = { pass: sum((s) => s.alpha / (s.alpha + s.beta)), cost: sum((s) => s.cost ?? 0) }
				console.log(`${HALF_LIVES[i][0]}\tpass ${line.pass.toFixed(3)}\t$/br ${line.cost.toFixed(3)}`)
				if (!tier) {
					totals[i].pass += weight * line.pass
					totals[i].cost += weight * line.cost
					totals[i].weight += weight
				}
			})
			console.log()
		}
	console.log("all classes, weighted by held-out branches")
	HALF_LIVES.forEach(([label], i) => {
		const { weight, pass, cost } = totals[i]
		console.log(`${label}\tpass ${(pass / weight).toFixed(3)}\t$/br ${(cost / weight).toFixed(3)}`)
	})
}

if (import.meta.main) {
	const [mode, ...rest] = process.argv.slice(2)
	let taskClass = ""
	let taskSize = ""
	let excludeBranch = ""
	const cells = []
	for (let i = 0; i < rest.length; i++) {
		if (rest[i] === "--class") taskClass = rest[++i] ?? ""
		else if (rest[i] === "--size") taskSize = rest[++i] ?? ""
		else if (rest[i] === "--exclude-branch") excludeBranch = rest[++i] ?? ""
		else cells.push(rest[i])
	}
	if (
		!["draw", "scores", "table", "backtest"].includes(mode) ||
		(!["table", "backtest"].includes(mode) && !CLASSES.includes(taskClass)) ||
		(cells.length === 0 && mode !== "backtest") ||
		(taskSize !== "" && !SIZES.includes(taskSize)) ||
		cells.some((c) => !/^\w+:[\w.-]+@\w+$/.test(c))
	) {
		console.error(
			"usage: bandit.mjs <draw|scores|table|backtest> --class <class> [--size s|m|l|xl] [--exclude-branch <branch>] <provider:exact-model-id@effort>...",
		)
		process.exit(2)
	}
	const here = dirname(fileURLToPath(import.meta.url))
	const configPath = (name, override) => {
		if (override) return override
		const home = process.env.AGENT_TOOLS_HOME ?? join(homedir(), ".config", "agent-tools")
		const real = join(home, "config", "worker-draw", `${name}.json`)
		return existsSync(real) ? real : join(here, `${name}.example.json`)
	}
	const registry = JSON.parse(readFileSync(configPath("models", process.env.MODELS_JSON), "utf8"))
	const seed = process.env.AGENT_DRAW_SEED
	let providerWeights = {}
	try {
		providerWeights = JSON.parse(process.env.AGENT_PROVIDER_WEIGHTS ?? "{}")
	} catch {
		console.error("AGENT_PROVIDER_WEIGHTS must be a JSON object")
		process.exit(2)
	}
	let stateDir
	try {
		stateDir = stateDirFor()
	} catch (e) {
		console.error(e.message)
		process.exit(1)
	}
	const now = Date.now()
	const rows = readRows(stateDir, mode === "backtest" ? 0 : now - 60 * DAY_MS)
	const rand = seed ? seededRandom(seed) : Math.random
	const candidates = drawCandidates(registry, providerWeights, cells.length ? cells : registryCells(registry))
	const size = taskSize || null
	const excluded = excludeBranch ? workedCells(excludeBranch, rows.runs, candidates) : []
	const left = candidates.filter((c) => !excluded.includes(c))
	if (!left.length && mode !== "backtest") {
		console.error(`error: every candidate cell already worked ${excludeBranch}`)
		process.exit(1)
	}
	const outcomes = mode === "backtest" ? [] : branchOutcomes(rows, registry, now)
	if (mode === "backtest") {
		backtest(candidates, cellWeights(registry, providerWeights, candidates), rows, registry, now, 4000)
	} else if (mode === "table") {
		const DRAWS = 500
		const weights = cellWeights(registry, providerWeights, left)
		console.log(`class\tmost branches in one cell\ttop cells over ${DRAWS} draws`)
		for (const c of CLASSES) {
			const stats = cellStats(candidates, outcomes, c, size, now)
			const top = [...drawShare(left, stats, weights, DRAWS, rand)].sort((a, b) => b[1] - a[1]).slice(0, 3)
			const classN = Math.max(...[...stats.values()].map((s) => s.tallies.class.count))
			const shares = top.map(([cell, share]) => `${cell} ${(100 * share).toFixed(0)}%`).join("  ")
			console.log([c, `max-cell-n=${classN}`, shares].join("\t"))
		}
	} else {
		const ranked = rank(
			left,
			cellStats(candidates, outcomes, taskClass, size, now),
			rand,
			cellWeights(registry, providerWeights, left),
		)
		if (mode === "draw") {
			const [best, next] = ranked
			const why = [
				`why class=${taskClass} size=${size ?? "-"} tier=${tierOf(size) ?? "-"} draw=thompson half_life=${HALF_LIFE_DAYS}d level=${best.level} ${fmt(best)}`,
				next && `next ${next.cell} score=${next.score.toFixed(4)}`,
				excluded.length && `excluded ${excluded.join(",")}`,
			]
				.filter(Boolean)
				.join(" | ")
			console.log(`${best.cell}\n${why}`)
		} else
			for (const r of ranked)
				console.log(
					[
						r.cell,
						r.level,
						r.count,
						r.alpha.toFixed(2),
						r.beta.toFixed(2),
						r.relCost.toFixed(2),
						r.relWall.toFixed(2),
						r.theta.toFixed(4),
						r.score.toFixed(4),
					].join("\t"),
				)
	}
}
