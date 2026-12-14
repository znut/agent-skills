import { isPrepareCall, sqlText, unwrap } from "./sql-utils.mjs"

const BUILDER_ROOTS = new Set(["select", "selectDistinct", "insert", "update", "delete"])
const DEFAULT_DB_NAMES = ["db", "DB", "dz", "d", "tx"]
const LOOPS = new Set(["ForOfStatement", "ForInStatement", "ForStatement", "WhileStatement"])
const PER_ELEMENT = new Set(["map", "forEach", "flatMap", "filter", "some", "every", "reduce"])
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"])
const AGGREGATES = new Set(["count", "countDistinct", "sum", "sumDistinct", "avg", "min", "max"])
const RAW_EXEC_METHODS = new Set(["all", "first", "raw", "run"])

const SQL_SELECT_RE = /^\s*(?:with\b[\s\S]*?\)\s*)?select\b/i
const SQL_WRITE_RE = /^\s*(?:insert|update|delete|replace)\b/i
const SQL_WHERE_RE = /\bwhere\b/i
const SQL_LIMIT_RE = /\blimit\b/i
const SQL_OFFSET_RE = /\boffset\b/i
const SQL_AGGREGATE_ONLY_RE = /^\s*select\s+(?:count|sum|avg|min|max)\s*\(/i
const SQL_PRIMARY_ID_RE = /\bwhere\s+(?:["`\[]?\w+["`\]]?\.)?["`\[]?id["`\]]?\s*=\s*\?/i

const dbNamesSchema = [
	{
		type: "object",
		properties: {
			dbNames: { type: "array", items: { type: "string" } },
		},
		additionalProperties: false,
	},
]

function dbName(node) {
	const n = unwrap(node)
	if (!n) return null
	if (n.type === "Identifier") return n.name
	if (n.type === "MemberExpression" && !n.computed && n.property.type === "Identifier") return n.property.name
	return null
}

function queryOf(node, dbNames) {
	const methods = []
	let n = unwrap(node)
	while (n?.type === "CallExpression" && n.callee.type === "MemberExpression" && !n.callee.computed) {
		const name = n.callee.property.name
		if (name === "prepare" && dbNames.has(dbName(n.callee.object))) {
			const sql = sqlText(n.arguments[0])
			const kind = SQL_WRITE_RE.test(sql) ? "write" : SQL_SELECT_RE.test(sql) ? "select" : "raw"
			return { root: n, kind, methods, raw: true, sql }
		}
		if (BUILDER_ROOTS.has(name) && dbNames.has(dbName(n.callee.object))) {
			return { root: n, kind: name, methods, raw: false, sql: "" }
		}
		methods.push(name)
		n = unwrap(n.callee.object)
	}
	return null
}

function chainTop(node) {
	let n = node
	while (
		n.parent?.type === "MemberExpression" &&
		n.parent.object === n &&
		n.parent.parent?.type === "CallExpression" &&
		n.parent.parent.callee === n.parent
	) {
		n = n.parent.parent
	}
	return n
}

const isSelect = (q) => q.kind === "select" || q.kind === "selectDistinct"

function rule(description, messages, create, schema = dbNamesSchema) {
	return { meta: { type: "suggestion", docs: { description }, schema, messages }, create }
}

const onQuery = (visit) => (context) => {
	const dbNames = new Set(context.options[0]?.dbNames ?? DEFAULT_DB_NAMES)
	return {
		CallExpression(node) {
			if (chainTop(node) !== node) return
			const query = queryOf(node, dbNames)
			if (query) visit(context, node, query)
		},
	}
}

function repeater(node) {
	for (let n = node.parent, child = node; n; child = n, n = n.parent) {
		if (LOOPS.has(n.type) && n.body === child) return "loop"
		if (FUNCTIONS.has(n.type)) {
			const call = n.parent
			const callee = call?.type === "CallExpression" && call.arguments.includes(n) ? call.callee : null
			if (callee?.type === "MemberExpression" && PER_ELEMENT.has(callee.property.name)) return "callback"
			return null
		}
	}
	return null
}

function enclosingFunction(node) {
	for (let n = node.parent; n; n = n.parent) if (FUNCTIONS.has(n.type)) return n
	return null
}

export const noQueryInLoop = rule(
	"Disallow executing a D1 query per loop iteration or array callback.",
	{
		inLoop:
			"A D1 query per {{where}} is one network round trip per row. Fetch once with a chunked IN query or collect statements into one `db.batch([...])`.",
	},
	onQuery((context, node) => {
		for (let n = node.parent; n; n = n.parent) {
			if (n.type === "CallExpression" && n.callee.type === "MemberExpression" && n.callee.property.name === "batch") {
				return
			}
		}
		const awaited = node.parent?.type === "AwaitExpression"
		const asyncResult =
			(node.parent?.type === "ArrowFunctionExpression" && node.parent.body === node && node.parent.async) ||
			(node.parent?.type === "ReturnStatement" && enclosingFunction(node)?.async)
		if (!awaited && !asyncResult) return
		const where = repeater(node)
		if (where) {
			context.report({
				node,
				messageId: "inLoop",
				data: { where: where === "loop" ? "loop iteration" : "array element" },
			})
		}
	}),
)

function awaitedQuery(stmt, dbNames) {
	let expr = null
	if (stmt.type === "ExpressionStatement") expr = stmt.expression
	else if (stmt.type === "VariableDeclaration" && stmt.declarations.length === 1) expr = stmt.declarations[0].init
	if (expr?.type !== "AwaitExpression") return null
	const query = queryOf(expr.argument, dbNames)
	return query ? { query, call: unwrap(expr.argument) } : null
}

function declaredNames(stmt) {
	const names = new Set()
	const walk = (p) => {
		if (!p) return
		if (p.type === "Identifier") names.add(p.name)
		else if (p.type === "ObjectPattern") for (const prop of p.properties) walk(prop.value ?? prop.argument)
		else if (p.type === "ArrayPattern") for (const el of p.elements) walk(el)
		else if (p.type === "AssignmentPattern") walk(p.left)
		else if (p.type === "RestElement") walk(p.argument)
	}
	if (stmt.type === "VariableDeclaration") for (const d of stmt.declarations) walk(d.id)
	return names
}

function referencesAnyName(node, names) {
	if (!names.size) return false
	let found = false
	const visit = (n) => {
		if (!n || typeof n !== "object" || found) return
		if (n.type === "Identifier" && names.has(n.name)) {
			const parent = n.parent
			if (parent?.type === "MemberExpression" && !parent.computed && parent.property === n) return
			if (parent?.type === "Property" && !parent.computed && parent.key === n) return
			found = true
			return
		}
		for (const key in n) {
			if (key === "parent") continue
			const child = n[key]
			if (Array.isArray(child)) {
				for (let i = 0; i < child.length && !found; i++) visit(child[i])
			} else if (child && typeof child.type === "string") {
				visit(child)
			}
		}
	}
	visit(node)
	return found
}

export const batchQueries = rule(
	"Back-to-back independent awaited D1 queries belong in one db.batch([...]).",
	{
		reads:
			"This query does not depend on the previous query's result, causing an extra round trip. Combine them in one `db.batch([...])`.",
		writes:
			"Two consecutive awaited writes are separate round trips and non-atomic if the second fails. Combine them in one `db.batch([...])` transaction.",
	},
	(context) => {
		const dbNames = new Set(context.options[0]?.dbNames ?? DEFAULT_DB_NAMES)
		const check = (body) => {
			for (let i = 1; i < body.length; i++) {
				const prev = awaitedQuery(body[i - 1], dbNames)
				const cur = awaitedQuery(body[i], dbNames)
				if (!prev || !cur || prev.query.kind === "raw" || cur.query.kind === "raw") continue
				if (isSelect(prev.query) !== isSelect(cur.query)) continue
				const names = declaredNames(body[i - 1])
				if (!referencesAnyName(cur.call, names)) {
					context.report({ node: cur.call, messageId: isSelect(cur.query) ? "reads" : "writes" })
				}
			}
		}
		return {
			BlockStatement: (node) => check(node.body),
			Program: (node) => check(node.body),
		}
	},
)

function isAggregateOnly(root) {
	const arg = root.arguments[0]
	if (arg?.type !== "ObjectExpression" || arg.properties.length === 0) return false
	return arg.properties.every((p) => {
		const v = p.type === "Property" ? unwrap(p.value) : null
		return v?.type === "CallExpression" && v.callee.type === "Identifier" && AGGREGATES.has(v.callee.name)
	})
}

function filtersById(top) {
	let found = false
	const visit = (n) => {
		if (!n || typeof n !== "object" || found) return
		if (
			n.type === "CallExpression" &&
			n.callee.type === "Identifier" &&
			n.callee.name === "eq" &&
			unwrap(n.arguments[0])?.type === "MemberExpression" &&
			unwrap(n.arguments[0]).property.name === "id"
		) {
			found = true
			return
		}
		for (const key in n) {
			if (key === "parent") continue
			const child = n[key]
			if (Array.isArray(child)) child.forEach(visit)
			else if (child && typeof child.type === "string") visit(child)
		}
	}
	for (
		let n = unwrap(top);
		n?.type === "CallExpression" && n.callee.type === "MemberExpression";
		n = unwrap(n.callee.object)
	) {
		if (n.callee.property.name === "where") n.arguments.forEach(visit)
	}
	return found
}

export const firstRowNeedsLimit = rule(
	"A SELECT read for only its first row needs LIMIT 1 to avoid billing extra D1 row reads.",
	{
		firstRow:
			"Only the first row is used, but D1 reads every matched row unless the SQL includes `LIMIT 1` (even with `.first()` or `.get()`). Add `LIMIT 1`.",
	},
	onQuery((context, node, query) => {
		if (!isSelect(query)) return
		if (query.raw) {
			if (!query.sql || SQL_LIMIT_RE.test(query.sql) || SQL_AGGREGATE_ONLY_RE.test(query.sql) || SQL_PRIMARY_ID_RE.test(query.sql)) {
				return
			}
			if (query.methods[0] === "first") {
				context.report({ node, messageId: "firstRow" })
			}
			return
		}
		if (query.methods.includes("limit") || isAggregateOnly(query.root) || filtersById(node)) return
		const usesGet = query.methods[0] === "get"
		let holder = node.parent
		if (holder?.type === "AwaitExpression") holder = holder.parent
		const destructuresFirst =
			holder?.type === "VariableDeclarator" &&
			holder.id.type === "ArrayPattern" &&
			holder.id.elements.length === 1 &&
			holder.id.elements[0]?.type !== "RestElement"
		if (usesGet || destructuresFirst) context.report({ node, messageId: "firstRow" })
	}),
)

export const noUnfilteredSelect = rule(
	"A SELECT with no WHERE and no LIMIT reads and bills the entire table in D1.",
	{
		unfiltered:
			"No `WHERE` and no `LIMIT`: D1 reads every row in the table, scaling bill and latency with table size. Filter on an indexed column or add `LIMIT`.",
	},
	onQuery((context, node, query) => {
		if (!isSelect(query)) return
		if (query.raw) {
			if (!query.sql || !RAW_EXEC_METHODS.has(query.methods[0])) return
			if (SQL_WHERE_RE.test(query.sql) || SQL_LIMIT_RE.test(query.sql) || SQL_AGGREGATE_ONLY_RE.test(query.sql)) return
			if (/\bfrom\b/i.test(query.sql)) context.report({ node, messageId: "unfiltered" })
			return
		}
		if (!query.methods.includes("from")) return
		if (query.methods.includes("where") || query.methods.includes("limit") || query.methods.includes("$dynamic")) return
		const parent = node.parent
		const inBatch =
			parent?.type === "ArrayExpression" &&
			parent.parent?.type === "CallExpression" &&
			parent.parent.callee.type === "MemberExpression" &&
			parent.parent.callee.property.name === "batch"
		if (parent?.type !== "AwaitExpression" && !inBatch) return
		context.report({ node, messageId: "unfiltered" })
	}),
)

export const noOffset = rule(
	"Disallow OFFSET pagination on D1 because skipped rows are still read and billed.",
	{
		offset:
			"`OFFSET` makes D1 read and bill every skipped row on every page. Use keyset pagination (`WHERE id > ? ORDER BY id LIMIT ?`).",
	},
	(context) => {
		const dbNames = new Set(context.options[0]?.dbNames ?? DEFAULT_DB_NAMES)
		return {
			CallExpression(node) {
				if (isPrepareCall(node) && SQL_OFFSET_RE.test(sqlText(node.arguments[0]))) {
					context.report({ node, messageId: "offset" })
					return
				}
				if (chainTop(node) !== node) return
				const query = queryOf(node, dbNames)
				if (query && !query.raw && isSelect(query) && query.methods.includes("offset")) {
					context.report({ node, messageId: "offset" })
				}
			},
		}
	},
)

function isLimitedSelect(node, dbNames) {
	const n = unwrap(node)
	if (!n) return false
	const target = n.type === "AwaitExpression" ? unwrap(n.argument) : n
	const query = queryOf(target, dbNames)
	if (!query || !isSelect(query)) return false
	return query.raw ? SQL_LIMIT_RE.test(query.sql) : query.methods.includes("limit")
}

function unwrapFilterReceiver(node) {
	let n = unwrap(node)
	if (
		n?.type === "MemberExpression" &&
		!n.computed &&
		n.property.type === "Identifier" &&
		n.property.name === "results"
	) {
		n = unwrap(n.object)
	}
	return n
}

export const noFilterAfterLimit = rule(
	"Disallow filtering query results in JS after a SQL LIMIT, which silently drops matching rows beyond the limit.",
	{
		filterAfterLimit:
			"Filtering in JS after a SQL `LIMIT` silently drops matching rows past the limit. Move the condition into SQL `WHERE` before `LIMIT`, or paginate.",
	},
	(context) => {
		const dbNames = new Set(context.options[0]?.dbNames ?? DEFAULT_DB_NAMES)
		const limitedVars = []
		const enterScope = () => limitedVars.push(new Set())
		const exitScope = () => limitedVars.pop()
		const isLimitedVar = (name) => {
			for (let i = limitedVars.length - 1; i >= 0; i--) {
				if (limitedVars[i].has(name)) return true
			}
			return false
		}
		return {
			Program: enterScope,
			"Program:exit": exitScope,
			BlockStatement: enterScope,
			"BlockStatement:exit": exitScope,
			VariableDeclarator(node) {
				if (!node.init || !isLimitedSelect(node.init, dbNames)) return
				const current = limitedVars[limitedVars.length - 1]
				if (!current) return
				if (node.id.type === "Identifier") {
					current.add(node.id.name)
				} else if (node.id.type === "ObjectPattern") {
					for (const prop of node.id.properties) {
						if (
							prop.type === "Property" &&
							!prop.computed &&
							prop.key.type === "Identifier" &&
							prop.key.name === "results" &&
							prop.value.type === "Identifier"
						) {
							current.add(prop.value.name)
						}
					}
				}
			},
			CallExpression(node) {
				if (
					node.callee.type !== "MemberExpression" ||
					node.callee.computed ||
					node.callee.property.type !== "Identifier" ||
					node.callee.property.name !== "filter"
				) {
					return
				}
				const receiver = unwrapFilterReceiver(node.callee.object)
				if (!receiver) return
				if (isLimitedSelect(receiver, dbNames)) {
					context.report({ node, messageId: "filterAfterLimit" })
					return
				}
				if (receiver.type === "Identifier" && isLimitedVar(receiver.name)) {
					context.report({ node, messageId: "filterAfterLimit" })
				}
			},
		}
	},
)
