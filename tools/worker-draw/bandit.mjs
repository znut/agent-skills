import { existsSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const DAY_MS = 24 * 3600 * 1000
const STALE_MS = 3 * DAY_MS
const MTOK = 1e6
const MIN_CLASS_N = 5
const EXPLORE_MIN_N = 10
const COST_POWER = 0.5
const EXPLORE_P = 0.2
export const WINDOW_DAYS = 30
const WALL_CAP_S = { s: 30 * 60, m: 60 * 60, l: 120 * 60, xl: 180 * 60 }
export const CLASSES = ["docs", "tooling", "ui", "backend", "schema"]
export const SIZES = ["s", "m", "l", "xl"]
const SCORED_RETURNS = new Set(["bounce", "stop"])
const isWorkerRun = (r) => r.kind === "run" && r.role === "worker"
const isWorkerFault = (r) => r.kind === "provider_fault" && r.role === "worker"
const runKey = (r) => JSON.stringify([r.run_id ?? r.task, r.ts])

export const readLines = (path) => {
	try {
		const rows = readFileSync(path, "utf8")
			.split("\n")
			.flatMap((l) => {
				try {
					return l.trim() ? [JSON.parse(l)] : []
				} catch {
					return []
				}
			})
		const revisions = new Map(rows.filter((r) => r?.kind === "run_revision").map((r) => [runKey(r), r]))
		return rows
			.filter((r) => r?.kind !== "run_revision")
			.map((r) => {
				const revision = r && isWorkerRun(r) && revisions.get(runKey(r))
				return revision
					? { ...r, start_rev: revision.start_rev, end_rev: revision.end_rev, question: revision.question }
					: r
			})
	} catch {
		return []
	}
}

export const stateDirFor = (root) => {
	const dotGit = join(root, ".git")
	const gitDir = statSync(dotGit).isDirectory() ? dotGit : resolve(root, readFileSync(dotGit, "utf8").trim().slice(8))
	const commonDir = statSync(dotGit).isDirectory()
		? gitDir
		: resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim())
	const primary = dirname(commonDir)
	if (process.env.AGENT_STATE_DIR) return process.env.AGENT_STATE_DIR
	if (process.env.EZOPD_STATE_DIR) return process.env.EZOPD_STATE_DIR
	const file = join(primary, ".agent/local.env")
	let localEnv = ""
	try {
		localEnv = readFileSync(file, "utf8")
	} catch {}
	const configured = localEnv.match(/^state_dir=(.+)$/m)?.[1]
	if (!configured) throw new Error(`state-dir: missing ${file} (or its state_dir key) — see README §Machine setup`)
	return configured.replace(/^~\//, `${process.env.HOME || ""}/`)
}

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

export const rowCost = (row, price) => {
	if (typeof row.cost_usd === "number") return row.cost_usd
	if (!price || row.tokens_in == null || row.tokens_out == null) return null
	const [cached, w5, w1h] = [row.tokens_cached, row.tokens_cache_write, row.tokens_cache_write_1h].map((n) => n ?? 0)
	const parts = [
		[row.tokens_in - cached - w5 - w1h, price.in],
		[cached, price.cached_in],
		[w5, price.cache_write],
		[w1h, price.cache_write_1h],
		[row.tokens_out, price.out],
	]
	if (parts.some(([n, p]) => n > 0 && p == null)) return null
	return parts.reduce((sum, [n, p]) => sum + n * (p ?? 0), 0) / MTOK
}

const parseCell = (cell) => {
	const [arm, effort] = cell.split("@")
	const [provider, model] = arm.split(":")
	return { provider, model, effort }
}

const cellKey = (provider, model, effort) => `${provider}|${model}|${effort}`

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
		return entry?.draw !== false && (!Object.keys(weights).length || weightKey(registry, weights, cell) in weights)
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

const entryOf = (registry, provider, match) => (registry[provider] ?? []).find(match)

const emptyTally = () => ({ successes: 0, failures: 0, cost: 0, priced: 0 })
const tallyN = (t) => t.successes + t.failures

const USAGE_FIELDS = ["tokens_in", "tokens_cached", "tokens_cache_write", "tokens_cache_write_1h", "tokens_out"]
const tokenSum = (rows, field) => rows.reduce((total, r) => total + (r[field] ?? 0), 0)

const handoffMapOf = (rows, handoffs) => {
	const handoffOf = new Map()
	const continuations = [...handoffs, ...rows.filter((r) => r.kind === "run" && r.continues)]
	for (const h of continuations.toSorted((x, y) => Date.parse(x.ts) - Date.parse(y.ts)))
		if (!handoffOf.has(h.branch)) handoffOf.set(h.branch, h.reason)
	return handoffOf
}

const isQuit = (r) =>
	isWorkerRun(r) &&
	(r.status === "blocked" || r.status === "stopped") &&
	Boolean(r.start_rev) &&
	r.start_rev === r.end_rev &&
	!r.question

const groupKey = (r) => (isQuit(r) ? `quit:${runKey(r)}` : r.branch)

const neutralRunsOf = (rows, handoffs) => {
	const neutral = new Set()
	const lastWorker = new Map()
	const quotaDispatches = new Set()
	const events = [...rows, ...handoffs].filter((r) => isWorkerRun(r) || isWorkerFault(r) || r.kind === "tl_return")
	for (const r of events.toSorted((a, b) => Date.parse(a.ts) - Date.parse(b.ts))) {
		if (r.kind === "tl_return" && r.reason === "question") {
			neutral.add(lastWorker.get(r.branch))
		}
		if (!r.branch || r.kind === "tl_return") continue
		if (r.continues && r.reason === "quota") {
			const dispatch = JSON.stringify([r.continues, r.task, r.run_id])
			if (!quotaDispatches.has(dispatch)) neutral.add(lastWorker.get(r.continues))
			quotaDispatches.add(dispatch)
		}
		lastWorker.set(r.branch, r)
	}
	return neutral
}

const outcomeOf = (rows, handoffOf, now) => {
	const workers = rows.filter(isWorkerRun)
	const [first] = workers
	if (!first?.branch || handoffOf.get(first.branch) === "quota") return null
	const tlReturns = rows.slice(rows.indexOf(first) + 1).filter((r) => r.kind === "tl_return")
	if (first.question || tlReturns.some((r) => r.reason === "question")) return null
	const review = rows.findLast((r) => r.kind === "review")
	const sameCell = (r) => r.provider === first.provider && r.model === first.model && r.effort === first.effort
	const status = workers.findLast((r) => sameCell(r) && r.status)?.status
	if (!review && !status && now - Date.parse(rows.at(-1).ts) <= STALE_MS) return null
	const returns = tlReturns.filter((r) => SCORED_RETURNS.has(r.reason))
	const bounced = returns.some((r) => r.reason === "bounce")
	const oneCell = !handoffOf.has(first.branch) && workers.every(sameCell)
	const underWallCap =
		first.task_size == null || (Number.isFinite(first.wall_s) && first.wall_s <= WALL_CAP_S[first.task_size])
	const finished = oneCell && !bounced && (status ?? "finished") === "finished" && underWallCap
	const blocks = (review?.blocks ?? Infinity) + returns.length
	const ok = finished && blocks <= 1 ? (blocks === 0 ? 1 : 0.5) : 0
	return { first, workers, ok }
}

export const branchClassOf = (rows) =>
	rows.find((r) => r.kind === "run" && r.role === "worker")?.task_class ?? rows.find((r) => r.task_class)?.task_class

export const branchSizeOf = (rows) => rows.find((r) => r.kind === "run" && r.role === "worker")?.task_size ?? null

export const cellStats = (
	cells,
	taskClass,
	rows,
	handoffs,
	registry,
	now,
	taskSize = null,
	windowDays = WINDOW_DAYS,
	neutralRuns = neutralRunsOf(rows, handoffs),
) => {
	const cellOf = new Map(
		cells.map((cell) => {
			const { provider, model, effort } = parseCell(cell)
			return [cellKey(provider, model, effort), cell]
		}),
	)
	const stats = new Map(
		cells.map((c) => [c, { inBucket: emptyTally(), inClass: emptyTally(), pooled: emptyTally(), estimate: null }]),
	)
	const usage = { inBucket: [], inClass: [], pooled: [] }
	const handoffOf = handoffMapOf(rows, handoffs)
	for (const [branch, list] of Map.groupBy([...rows, ...handoffs.filter(isQuit)], groupKey)) {
		if (now - Date.parse(list.at(-1).ts) > windowDays * DAY_MS) continue
		const quit = isQuit(list[0])
		const outcome = quit
			? !neutralRuns.has(list[0]) && { first: list[0], workers: list, ok: 0 }
			: outcomeOf(list, handoffOf, now)
		if (!branch || !outcome) continue
		const { first, workers, ok } = outcome
		const priceOf = (r) => rowCost(r, entryOf(registry, r.provider, (m) => m.id === r.model)?.usd_per_mtok)
		const reviewers = list.filter((r) => r.kind === "run" && r.role === "reviewer")
		const costs = workers.map(priceOf)
		const reviewerCosts = reviewers.map(priceOf)
		const reviewerCost = reviewerCosts.reduce((sum, c) => sum + c, 0)
		const cost = costs.reduce((sum, c) => sum + c, 0) + reviewerCost
		const priced = !quit && [...costs, ...reviewerCosts].every((c) => c != null) && cost > 0
		const branchClass = branchClassOf(list)
		const inClass = taskClass === "all" || branchClass === taskClass
		if (priced && workers.every((r) => r.tokens_in != null && r.tokens_out != null)) {
			const tokens = { ...Object.fromEntries(USAGE_FIELDS.map((f) => [f, tokenSum(workers, f)])), reviewerCost }
			usage.pooled.push(tokens)
			if (inClass) usage.inClass.push(tokens)
			if (taskSize && inClass && branchSizeOf(list) === taskSize) usage.inBucket.push(tokens)
		}
		const cell = cellOf.get(cellKey(first.provider, first.model, first.effort))
		if (!cell) continue
		const s = stats.get(cell)
		const tallies = inClass ? [s.inClass, s.pooled] : [s.pooled]
		if (taskSize && inClass && branchSizeOf(list) === taskSize) tallies.push(s.inBucket)
		for (const t of tallies) {
			t.successes += ok
			t.failures += 1 - ok
			if (priced) {
				t.cost += cost
				t.priced++
			}
		}
	}
	const reference = [usage.inBucket, usage.inClass].find((u) => u.length >= MIN_CLASS_N) ?? usage.pooled
	if (reference.length) {
		const total = (u) => u.tokens_in + u.tokens_out
		const typical = reference.toSorted((a, b) => total(a) - total(b))[reference.length >> 1]
		for (const [cell, s] of stats) {
			const { provider, model } = parseCell(cell)
			const price = entryOf(registry, provider, (m) => m.id === model)?.usd_per_mtok
			const workerCost = rowCost(
				typical,
				price && {
					...price,
					cache_write: price.cache_write ?? price.in,
					cache_write_1h: price.cache_write_1h ?? price.in,
				},
			)
			s.estimate = workerCost == null ? null : workerCost + typical.reviewerCost
		}
	}
	return stats
}

const workedCells = (branch, rows, handoffs, cells) => {
	const keys = new Set(
		[...rows, ...handoffs]
			.filter((r) => r.kind === "run" && r.role === "worker" && r.branch === branch)
			.map((r) => cellKey(r.provider, r.model, r.effort)),
	)
	return cells.filter((cell) => {
		const { provider, model, effort } = parseCell(cell)
		return keys.has(cellKey(provider, model, effort))
	})
}

export const rank = (cells, stats, rand, costPower = COST_POWER, providerWeights = {}) => {
	const used = new Map(
		cells.map((cell) => {
			const { inBucket, inClass, pooled, estimate } = stats.get(cell)
			const [bucketN, inClassN] = [tallyN(inBucket), tallyN(inClass)]
			const src = bucketN >= MIN_CLASS_N ? "bucket" : inClassN >= MIN_CLASS_N ? "class" : "pooled"
			const tally = { bucket: inBucket, class: inClass, pooled }[src]
			return [cell, { ...tally, src, estimate, classN: inClassN, bucketN }]
		}),
	)
	const means = [...used.values()].filter((s) => s.priced > 0).map((s) => s.cost / s.priced)
	const fallback = means.length ? Math.min(...means) : 1
	return cells
		.map((cell) => {
			const s = used.get(cell)
			const cost = s.priced > 0 ? s.cost / s.priced : s.estimate || fallback
			const sample = beta(1 + s.successes, 1 + s.failures, rand)
			return {
				cell,
				src: s.src,
				n: s.successes + s.failures,
				classN: s.classN,
				bucketN: s.bucketN,
				alpha: 1 + s.successes,
				beta: 1 + s.failures,
				cost,
				sample,
				score: (sample / cost ** costPower) * (providerWeights[cell] ?? providerWeights[parseCell(cell).provider] ?? 1),
			}
		})
		.sort((a, b) => b.score - a.score)
}

const prepare = (cells, { taskClass, taskSize = null, excludeBranch = "", log, handoffs, registry, now }) => {
	const excluded = excludeBranch ? workedCells(excludeBranch, log, handoffs, cells) : []
	const left = cells.filter((c) => !excluded.includes(c))
	if (!left.length) throw new Error(`every candidate cell already worked ${excludeBranch}`)
	return { cells: left, excluded, stats: cellStats(cells, taskClass, log, handoffs, registry, now, taskSize) }
}

const fmt = (r) =>
	`${r.cell} n=${r.n} a=${r.alpha} b=${r.beta} cost=${r.cost.toFixed(4)} sample=${r.sample.toFixed(4)} score=${r.score.toFixed(4)}`

const floorN = (r, taskSize) => (taskSize ? r.bucketN : r.classN)

const drawFrom = ({ cells, excluded, stats }, taskClass, providerWeights, rand, taskSize = null) => {
	const weights = providerWeights ?? {}
	const ranked = rank(cells, stats, rand, COST_POWER, weights)
	const under = ranked.filter((r) => floorN(r, taskSize) < EXPLORE_MIN_N)
	const unseen = under.filter((r) => floorN(r, taskSize) === 0)
	const pool = unseen.length ? unseen : under
	const explore = pool.length > 0 && rand() < EXPLORE_P
	const [best, next] = explore ? [pool[Math.floor(rand() * pool.length)], ranked[0]] : ranked
	const why = [
		`why class=${taskClass} size=${taskSize ?? "-"} draw=flat path=${explore ? "explore" : "score"} src=${best.src} ${fmt(best)}`,
		next && `${explore ? "scored" : "next"} ${next.cell} score=${next.score.toFixed(4)}`,
		excluded.length && `excluded ${excluded.join(",")}`,
	]
		.filter(Boolean)
		.join(" | ")
	return { cell: best.cell, why }
}

export const drawShare = (cells, stats, taskClass, providerWeights, draws, rand, taskSize = null) => {
	const prepared = { cells, excluded: [], stats }
	const tally = new Map(cells.map((cell) => [cell, 0]))
	for (let i = 0; i < draws; i++) {
		const { cell } = drawFrom(prepared, taskClass, providerWeights, rand, taskSize)
		tally.set(cell, tally.get(cell) + 1)
	}
	return new Map([...tally].map(([cell, count]) => [cell, count / draws]))
}

const TEST_DAYS = 3
const WINDOWS = [
	["lifetime", Infinity],
	["30 d", 30],
	["14 d", 14],
]

const backtest = (cells, providerWeights, registry, base, rand, draws) => {
	const cutoff = base.now - TEST_DAYS * DAY_MS
	const train = []
	const test = []
	const groups = [...Map.groupBy(base.log, groupKey).values()]
	for (const rows of groups) (Date.parse(rows.at(-1).ts) <= cutoff ? train : test).push(...rows)
	const sized = new Set(
		[...groups, ...base.handoffs.filter(isQuit).map((r) => [r])].map((r) => `${branchClassOf(r)}|${branchSizeOf(r)}`),
	)
	const handoffSplit = Map.groupBy(base.handoffs, (h) => Date.parse(h.ts) <= cutoff)
	const trainHandoffs = handoffSplit.get(true) ?? []
	const testHandoffs = handoffSplit.get(false) ?? []
	const eventSplit = Map.groupBy(base.log, (r) => Date.parse(r.ts) <= cutoff)
	const trainNeutral = neutralRunsOf(eventSplit.get(true) ?? [], trainHandoffs)
	const testNeutral = neutralRunsOf(eventSplit.get(false) ?? [], testHandoffs)
	const totals = WINDOWS.map(() => ({ weight: 0, pass: 0, cost: 0, under: 0 }))
	for (const c of CLASSES)
		for (const size of [null, ...SIZES.filter((z) => sized.has(`${c}|${z}`))]) {
			const heldOut = cellStats(cells, c, test, testHandoffs, registry, base.now, size, Infinity, testNeutral)
			const judged = new Map(
				[...Map.groupBy(cells, (cell) => parseCell(cell).provider).values()]
					.flatMap((group) => rank(group, heldOut, rand))
					.map((r) => [r.cell, { ...r, mean: r.alpha / (r.alpha + r.beta) }]),
			)
			const nOf = (stats, cell) => tallyN(size ? stats.get(cell).inBucket : stats.get(cell).inClass)
			const weight = cells.reduce((t, cell) => t + nOf(heldOut, cell), 0)
			const runs = WINDOWS.map(([, days]) => {
				const stats = cellStats(cells, c, train, trainHandoffs, registry, cutoff, size, days, trainNeutral)
				const same = seededRandom(`backtest:${c}:${size}`)
				return { stats, share: drawShare(cells, stats, c, providerWeights, draws, same, size) }
			})
			console.log(`class ${c} size ${size ?? "any"} (${draws} draws per window, ${weight} held-out branches)`)
			console.log(["cell", "held-out n", ...WINDOWS.flatMap(([label]) => [`${label} n`, `${label} draw%`])].join("\t"))
			for (const cell of cells)
				console.log(
					[
						cell,
						nOf(heldOut, cell),
						...runs.flatMap(({ stats, share }) => [nOf(stats, cell), (100 * share.get(cell)).toFixed(1)]),
					].join("\t"),
				)
			runs.forEach(({ stats, share }, i) => {
				const sum = (f) => cells.reduce((t, cell) => t + share.get(cell) * f(cell), 0)
				const line = {
					pass: sum((cell) => judged.get(cell).mean),
					cost: sum((cell) => judged.get(cell).cost),
					under: sum((cell) => (nOf(stats, cell) < EXPLORE_MIN_N ? 100 : 0)),
				}
				console.log(
					`${WINDOWS[i][0]}\tpass ${line.pass.toFixed(3)}\t$/br ${line.cost.toFixed(3)}\tunder-${EXPLORE_MIN_N} per 100 ${line.under.toFixed(1)}`,
				)
				if (!size) for (const k of Object.keys(line)) totals[i][k] += weight * line[k]
				if (!size) totals[i].weight += weight
			})
			console.log()
		}
	console.log("all classes, weighted by held-out branches")
	WINDOWS.forEach(([label], i) => {
		const { weight, pass, cost, under } = totals[i]
		console.log(
			`${label}\tpass ${(pass / weight).toFixed(3)}\t$/br ${(cost / weight).toFixed(3)}\tunder-${EXPLORE_MIN_N} per 100 ${(under / weight).toFixed(1)}`,
		)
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
	const seed = process.env.AGENT_DRAW_SEED ?? process.env.EZOPD_DRAW_SEED
	let providerWeights = {}
	try {
		providerWeights = JSON.parse(process.env.AGENT_PROVIDER_WEIGHTS ?? process.env.EZOPD_PROVIDER_WEIGHTS ?? "{}")
	} catch {
		console.error("AGENT_PROVIDER_WEIGHTS (or EZOPD_PROVIDER_WEIGHTS) must be a JSON object")
		process.exit(2)
	}
	const base = {
		excludeBranch,
		log: readLines(join(process.env.AGENT_STATE_DIR || process.env.EZOPD_STATE_DIR || "", "model-runs.jsonl")),
		handoffs: readLines(join(process.env.AGENT_STATE_DIR || process.env.EZOPD_STATE_DIR || "", "model-runs-handoffs.jsonl")),
		registry,
		now: Date.now(),
	}
	const rand = seed ? seededRandom(seed) : Math.random
	const candidates = drawCandidates(registry, providerWeights, cells.length ? cells : registryCells(registry))
	const prep = (taskClass) => {
		try {
			return prepare(candidates, { ...base, taskClass, taskSize: taskSize || null })
		} catch (e) {
			console.error(`error: ${e.message}`)
			process.exit(1)
		}
	}
	if (mode === "backtest") {
		backtest(candidates, cellWeights(registry, providerWeights, candidates), registry, base, rand, 4000)
	} else if (mode === "draw") {
		const prepared = prep(taskClass)
		const { cell, why } = drawFrom(
			prepared,
			taskClass,
			cellWeights(registry, providerWeights, prepared.cells),
			rand,
			taskSize || null,
		)
		console.log(`${cell}\n${why}`)
	} else if (mode === "scores") {
		const prepared = prep(taskClass)
		for (const r of rank(
			prepared.cells,
			prepared.stats,
			rand,
			COST_POWER,
			cellWeights(registry, providerWeights, prepared.cells),
		))
			console.log(
				[r.cell, r.src, r.n, r.alpha, r.beta, r.cost.toFixed(4), r.sample.toFixed(4), r.score.toFixed(4)].join("\t"),
			)
	} else {
		const DRAWS = 500
		console.log("class\tmost branches in one cell\ttop cells over 500 draws")
		for (const c of CLASSES) {
			const prepared = prep(c)
			const tally = new Map()
			for (const [cell, share] of drawShare(
				prepared.cells,
				prepared.stats,
				c,
				cellWeights(registry, providerWeights, prepared.cells),
				DRAWS,
				rand,
			))
				tally.set(cell, share * DRAWS)
			const top = [...tally].sort((a, b) => b[1] - a[1]).slice(0, 3)
			const classN = Math.max(...[...prepared.stats.values()].map((s) => s.inClass.successes + s.inClass.failures))
			console.log(
				[
					c,
					`max-cell-n=${classN}`,
					top.map(([cell, share]) => `${cell} ${((100 * share) / DRAWS).toFixed(0)}%`).join("  "),
				].join("\t"),
			)
		}
	}
}
