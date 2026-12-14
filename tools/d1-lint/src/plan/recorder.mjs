import { analyzePlan, checkRuntimeLimits, explainSql, INDEX_SCHEMA_SQL, planRisks, TABLE_SCHEMA_SQL } from "./analyze.mjs"

const PLAN_BATCH_SIZE = 50
const WRAPPED = Symbol.for("d1-lint.recorder")
const QUERY_START_RE = /^\s*(?:select|with|update|delete|insert)\b/i

function defaultSourceFromStack(stack, sourceFilter) {
	for (const line of stack.split("\n")) {
		if (line.includes("node_modules") || line.includes("plan/recorder")) continue
		if (sourceFilter) {
			const match = line.match(sourceFilter)
			if (match) return match[1] ?? match[0]
			continue
		}
		if (/\.(?:test|spec)\.[cm]?[jt]sx?/.test(line)) continue
		const match = line.match(/\(?((?:file:\/\/)?[^():\s]+\.[cm]?[jt]sx?):\d+:\d+\)?/)
		if (match) return match[1].replace(/^file:\/\//, "")
	}
	return null
}

async function explainBatch(prepare, batch, statements) {
	const make = ([sql, { binds }]) => prepare(explainSql(sql)).bind(...Array(binds).fill(null))
	try {
		return (await batch(statements.map(make))).map(({ results }) => results)
	} catch {
		return Promise.all(
			statements.map(async (entry) => {
				try {
					return (await make(entry).all()).results
				} catch {
					return []
				}
			}),
		)
	}
}

export function attachD1Recorder(db, options = {}) {
	if (!db) return null
	if (db[WRAPPED]) return db[WRAPPED]

	const state = {
		seen: new Map(),
		limitViolations: new Set(),
		schemaCache: null,
		prepare: db.prepare.bind(db),
		batch: db.batch.bind(db),
	}
	db[WRAPPED] = state

	db.prepare = (sql) => {
		const stmt = state.prepare(sql)
		if (!QUERY_START_RE.test(sql)) return stmt
		let entry = state.seen.get(sql)
		if (!entry) {
			const source = defaultSourceFromStack(new Error("stack").stack ?? "", options.sourceFilter)
			if (!source) return stmt
			entry = { binds: 0, source }
			state.seen.set(sql, entry)
		}
		const bind = stmt.bind.bind(stmt)
		stmt.bind = (...values) => {
			if (values.length > entry.binds) entry.binds = values.length
			for (const violation of checkRuntimeLimits(sql, values, options)) {
				state.limitViolations.add(`${entry.source} ${violation}`)
			}
			return bind(...values)
		}
		return stmt
	}

	return state
}

export async function flushD1Recorder(db, options = {}) {
	const state = db?.[WRAPPED]
	if (!state || (!state.seen.size && !state.limitViolations.size)) {
		return { scans: [], risks: [], limitViolations: [] }
	}
	const statements = [...state.seen]
	const limitViolations = [...state.limitViolations]
	state.seen.clear()
	state.limitViolations.clear()

	const categories = options.categories ? new Set(options.categories) : null
	if (!state.schemaCache || options.refreshSchema) {
		const schema = await state.prepare(categories ? INDEX_SCHEMA_SQL : TABLE_SCHEMA_SQL).all()
		state.schemaCache = {
			tables: new Set(schema.results.map((row) => row.name)),
			uniqueKeys: categories ? new Set(schema.results.map((row) => row.unique_key)) : null,
		}
	}
	const { tables, uniqueKeys } = state.schemaCache

	const plans = []
	for (let offset = 0; offset < statements.length; offset += PLAN_BATCH_SIZE) {
		plans.push(...(await explainBatch(state.prepare, state.batch, statements.slice(offset, offset + PLAN_BATCH_SIZE))))
	}

	const scans = new Map()
	const risks = new Set()
	for (let i = 0; i < statements.length; i++) {
		const [sql, { source }] = statements[i]
		const plan = plans[i] ?? []
		for (const finding of analyzePlan(sql, plan, tables, source)) {
			if (!scans.has(finding.key)) scans.set(finding.key, finding.statement)
		}
		if (categories && uniqueKeys) {
			for (const risk of planRisks(plan, uniqueKeys, categories)) {
				risks.add(`${source} ${risk}`)
			}
		}
	}

	return {
		scans: [...scans].map(([key, statement]) => ({ key, statement })),
		risks: [...risks],
		limitViolations,
	}
}

export function createVitestD1Setup(options = {}) {
	return async function register() {
		const { env } = await import("cloudflare:workers")
		const { afterAll } = await import("vitest")
		const bindingNames = options.bindings ?? ["DB"]
		const dbs = bindingNames.map((name) => env[name]).filter(Boolean)
		for (const db of dbs) attachD1Recorder(db, options)
		afterAll(async ({}, file) => {
			for (const db of dbs) {
				const { scans, risks, limitViolations } = await flushD1Recorder(db, options)
				if (scans.length) file.meta.d1Scans = [...(file.meta.d1Scans ?? []), ...scans]
				if (risks.length) file.meta.d1PlanRisks = [...(file.meta.d1PlanRisks ?? []), ...risks]
				if (limitViolations.length) {
					file.meta.d1LimitViolations = [...(file.meta.d1LimitViolations ?? []), ...limitViolations]
				}
			}
		})
	}
}
