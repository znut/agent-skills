import { D1_MAX_BOUND_PARAMS, D1_MAX_LIKE_BYTES } from "../helpers.mjs"

const encoder = new TextEncoder()
const LOW_CARDINALITY =
	/^(?:(?:is|has|can)_\w+|active|enabled|archived|status|state|kind|type|source|entity_type|role)$/i
const TEMP_BTREE_RE = /^USE TEMP B-TREE FOR (?:ORDER BY|GROUP BY|DISTINCT)$/
const INDEX_SCAN_RE = /^SCAN (\w+) USING (COVERING )?INDEX (\w+)$/
const TABLE_SCAN_RE = /^SCAN (\w+)$/
const NON_COVERING_EXISTS_RE = /^SEARCH \w+ EXISTS USING INDEX (\w+) \(/
const LOW_SELECTIVITY_RE = /^SEARCH \S+ (?:EXISTS )?USING (?:COVERING )?INDEX (\w+) \((\w+)=\?\)$/
const VIRTUAL_SCAN_RE = /^SCAN (\S+) (EXISTS )?VIRTUAL TABLE\b/
const LIKE_PLACEHOLDER_RE = /\b(?:LIKE|GLOB)\s+\?(\d*)/gi

export const INDEX_SCHEMA_SQL = `
	SELECT t.name, i.name AS unique_key FROM sqlite_master t
	LEFT JOIN pragma_index_list(t.name) i ON i."unique" = 1
		AND (SELECT count(*) FROM pragma_index_info(i.name)) = 1
		AND EXISTS (SELECT 1 FROM pragma_index_info(i.name) k JOIN pragma_table_info(t.name) c ON c.cid = k.cid WHERE c."notnull" = 1)
	WHERE t.type = 'table'`

export const TABLE_SCHEMA_SQL = "SELECT name FROM sqlite_master WHERE type = 'table'"

export function explainSql(sql) {
	return `EXPLAIN QUERY PLAN ${sql}`
}

export function analyzePlan(sql, plan, tables, source = "") {
	const prefix = source ? `${source} ` : ""
	const findings = new Map()
	const record = (key) => {
		if (!findings.has(key)) findings.set(key, sql.replace(/\s+/g, " ").trim().slice(0, 140))
	}

	for (const { detail } of plan) {
		if (TEMP_BTREE_RE.test(detail)) {
			record(`${prefix}uses a temporary B-tree`)
			continue
		}
		const indexScan = detail.match(INDEX_SCAN_RE)
		if (indexScan) {
			record(`${prefix}scans ${indexScan[2] ? "covering " : ""}index ${indexScan[3]}`)
			continue
		}
		const tableName = detail.match(TABLE_SCAN_RE)?.[1]
		if (tableName) {
			const table = resolveTableName(sql, tableName, tables)
			if (table) record(`${prefix}scans ${table}`)
			continue
		}
		const nonCovering = detail.match(NON_COVERING_EXISTS_RE)
		if (nonCovering) {
			record(`${prefix}probes non-covering index ${nonCovering[1]}`)
		}
	}

	return [...findings].map(([key, statement]) => ({ key, statement }))
}

function resolveTableName(sql, name, tables) {
	if (tables.has(name)) return name
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
	const aliased = sql.match(new RegExp(`\\b(\\w+)["\`]?\\s+(?:as\\s+)?["\`]?${escaped}\\b`, "i"))?.[1]
	return aliased && tables.has(aliased) ? aliased : null
}

function virtualLoop(row, plan) {
	const virtual = row.detail.match(VIRTUAL_SCAN_RE)
	if (!virtual) return null
	if (virtual[2]) return `scans virtual table ${virtual[1]} in an EXISTS loop`
	let parent = row.parent
	while (parent) {
		const node = plan.find((entry) => entry.id === parent)
		if (!node) return null
		if (node.detail.startsWith("CORRELATED ")) return `scans correlated virtual table ${virtual[1]}`
		if (/\bSUBQUERY\b/.test(node.detail)) return null
		parent = node.parent
	}
	return null
}

export function* planRisks(plan, uniqueKeys, categories = new Set()) {
	for (const row of plan) {
		const search = row.detail.match(LOW_SELECTIVITY_RE)
		if (search && !uniqueKeys.has(search[1]) && (categories.has(search[2]) || LOW_CARDINALITY.test(search[2]))) {
			yield `searches ${search[1]} only by ${search[2]}`
		}
		const virtual = virtualLoop(row, plan)
		if (virtual) yield virtual
	}
}

function likeBindIndexes(sql) {
	const indexes = []
	let positional = 0
	for (let i = 0; i < sql.length; i++) {
		if (sql[i] === "'") {
			i++
			while (i < sql.length) {
				if (sql[i] === "'" && sql[i + 1] === "'") i += 2
				else if (sql[i] === "'") break
				else i++
			}
			continue
		}
		if (sql[i] === "?") {
			const before = sql.slice(Math.max(0, i - 12), i)
			const digits = sql.slice(i + 1).match(/^\d+/)?.[0]
			const bindIdx = digits ? Number(digits) - 1 : positional
			positional++
			if (/\b(?:LIKE|GLOB)\s+$/i.test(before)) indexes.push(bindIdx)
		}
	}
	return indexes
}

export function checkRuntimeLimits(sql, values, options = {}) {
	const maxParams = options.maxParams ?? D1_MAX_BOUND_PARAMS
	const maxLikeBytes = options.maxLikeBytes ?? D1_MAX_LIKE_BYTES
	const violations = []
	if (values.length > maxParams) {
		violations.push(`binds ${values.length} parameters (Cloudflare D1 cap is ${maxParams})`)
	}
	if (LIKE_PLACEHOLDER_RE.test(sql)) {
		LIKE_PLACEHOLDER_RE.lastIndex = 0
		for (const idx of likeBindIndexes(sql)) {
			const val = values[idx]
			if (typeof val === "string") {
				const bytes = encoder.encode(val).length
				if (bytes > maxLikeBytes) {
					violations.push(`LIKE/GLOB pattern is ${bytes} UTF-8 bytes (Cloudflare D1 cap is ${maxLikeBytes})`)
				}
			}
		}
	}
	return violations
}
