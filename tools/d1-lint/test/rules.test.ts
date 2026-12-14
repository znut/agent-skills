import { describe, expect, it } from "bun:test"
import plugin, { rules } from "../src/index.mjs"

function runRule(rule, ast, options = []) {
	const reports = []
	const context = {
		options,
		sourceCode: { getScope: () => null },
		getSourceCode: () => ({ getScope: () => null }),
		report(entry) {
			reports.push(entry)
		},
	}
	const listeners = rule.create(context)
	function walk(node, parent = null) {
		if (!node || typeof node !== "object") return
		node.parent = parent
		listeners[node.type]?.(node)
		for (const key of Object.keys(node)) {
			if (key === "parent") continue
			const child = node[key]
			if (Array.isArray(child)) {
				for (const item of child) walk(item, node)
			} else if (child && typeof child.type === "string") {
				walk(child, node)
			}
		}
		listeners[`${node.type}:exit`]?.(node)
	}
	walk(ast)
	return reports
}

const id = (name) => ({ type: "Identifier", name })
const lit = (value) => ({ type: "Literal", value })
const mem = (object, property) => ({ type: "MemberExpression", computed: false, object, property: id(property) })
const call = (callee, args = []) => ({ type: "CallExpression", callee, arguments: args })
const tmpl = (quasis, expressions = []) => ({
	type: "TemplateLiteral",
	quasis: quasis.map((raw) => ({ type: "TemplateElement", value: { raw, cooked: raw } })),
	expressions,
})
const awaitExpr = (argument) => ({ type: "AwaitExpression", argument })
const exprStmt = (expression) => ({ type: "ExpressionStatement", expression })
const constDecl = (name, init) => ({
	type: "VariableDeclaration",
	kind: "const",
	declarations: [{ type: "VariableDeclarator", id: id(name), init }],
})

describe("d1-lint static rules (ORM-agnostic raw D1 + query builders)", () => {
	it("exports plugin with recommended and strict configs", () => {
		expect(Object.keys(rules).length).toBe(10)
		expect(plugin.configs.recommended.plugins.d1).toBe(plugin)
		expect(plugin.configs.strict.rules["d1/no-offset"]).toBe("error")
	})

	it("no-sql-raw catches sql.raw() and interpolated db.prepare()", () => {
		const rawCall = call(mem(id("sql"), "raw"), [id("x")])
		expect(runRule(rules["no-sql-raw"], rawCall).map((r) => r.messageId)).toEqual(["sqlRaw"])

		const interp = call(mem(id("db"), "prepare"), [tmpl(["SELECT * FROM users WHERE id = ", ""], [id("userId")])])
		expect(runRule(rules["no-sql-raw"], interp).map((r) => r.messageId)).toEqual(["prepareInterpolation"])

		const safe = call(mem(id("db"), "prepare"), [lit("SELECT * FROM users WHERE id = ?")])
		expect(runRule(rules["no-sql-raw"], safe)).toEqual([])
	})

	it("json-rows-read flags json_each on stored column and ignores literal parameter", () => {
		const bad = call(mem(id("db"), "prepare"), [lit("SELECT value FROM orders, json_each(orders.tags)")])
		expect(runRule(rules["json-rows-read"], bad).map((r) => r.messageId)).toEqual(["expansion"])

		const ok = call(mem(id("db"), "prepare"), [lit("SELECT value FROM json_each(?)")])
		expect(runRule(rules["json-rows-read"], ok)).toEqual([])
	})

	it("no-unbounded-like catches inline LIKE pattern in raw prepare().bind() and like()", () => {
		const badRaw = call(mem(call(mem(id("db"), "prepare"), [lit("SELECT id FROM u WHERE name LIKE ?")]), "bind"), [
			tmpl(["%", "%"], [id("term")]),
		])
		expect(runRule(rules["no-unbounded-like"], badRaw).map((r) => r.messageId)).toEqual(["unbounded"])

		const okRaw = call(mem(call(mem(id("db"), "prepare"), [lit("SELECT id FROM u WHERE name LIKE ?")]), "bind"), [
			call(id("likeContainsPattern"), [id("term")]),
		])
		expect(runRule(rules["no-unbounded-like"], okRaw)).toEqual([])
	})

	it("no-unbounded-binds catches .bind(...ids) and inArray(col, ids)", () => {
		const badBind = call(mem(call(mem(id("db"), "prepare"), [lit("SELECT * FROM u WHERE id IN (?,?)")]), "bind"), [
			{ type: "SpreadElement", argument: id("ids") },
		])
		expect(runRule(rules["no-unbounded-binds"], badBind).map((r) => r.messageId)).toEqual(["unbounded"])

		const badIn = call(id("inArray"), [mem(id("users"), "id"), id("ids")])
		expect(runRule(rules["no-unbounded-binds"], badIn).map((r) => r.messageId)).toEqual(["unbounded"])
	})

	it("no-query-in-loop catches awaited raw prepare() inside for-of loop", () => {
		const loop = {
			type: "ForOfStatement",
			left: id("userId"),
			right: id("ids"),
			body: exprStmt(awaitExpr(call(mem(call(mem(id("db"), "prepare"), [lit("SELECT * FROM u WHERE id = ?")]), "first")))),
		}
		expect(runRule(rules["no-query-in-loop"], loop).map((r) => r.messageId)).toEqual(["inLoop"])
	})

	it("batch-queries flags independent consecutive awaited raw prepares and skips dependent ones", () => {
		const independent = {
			type: "BlockStatement",
			body: [
				constDecl("a", awaitExpr(call(mem(call(mem(id("db"), "prepare"), [lit("SELECT * FROM a LIMIT 1")]), "all")))),
				constDecl("b", awaitExpr(call(mem(call(mem(id("db"), "prepare"), [lit("SELECT * FROM b LIMIT 1")]), "all")))),
			],
		}
		expect(runRule(rules["batch-queries"], independent).map((r) => r.messageId)).toEqual(["reads"])

		const dependent = {
			type: "BlockStatement",
			body: [
				constDecl("a", awaitExpr(call(mem(call(mem(id("db"), "prepare"), [lit("SELECT id FROM a LIMIT 1")]), "first")))),
				constDecl(
					"b",
					awaitExpr(
						call(
							mem(call(mem(call(mem(id("db"), "prepare"), [lit("SELECT * FROM b WHERE a_id = ?")]), "bind"), [id("a")]), "all"),
						),
					),
				),
			],
		}
		expect(runRule(rules["batch-queries"], dependent)).toEqual([])
	})

	it("first-row-needs-limit, no-unfiltered-select, and no-offset work on raw D1 SQL", () => {
		const firstNoLimit = call(mem(call(mem(id("db"), "prepare"), [lit("SELECT * FROM users WHERE clinic_id = ?")]), "first"))
		expect(runRule(rules["first-row-needs-limit"], firstNoLimit).map((r) => r.messageId)).toEqual(["firstRow"])

		const firstWithLimit = call(
			mem(call(mem(id("db"), "prepare"), [lit("SELECT * FROM users WHERE clinic_id = ? LIMIT 1")]), "first"),
		)
		expect(runRule(rules["first-row-needs-limit"], firstWithLimit)).toEqual([])

		const unfiltered = call(mem(call(mem(id("db"), "prepare"), [lit("SELECT * FROM users")]), "all"))
		expect(runRule(rules["no-unfiltered-select"], unfiltered).map((r) => r.messageId)).toEqual(["unfiltered"])

		const offset = call(mem(id("db"), "prepare"), [lit("SELECT * FROM users LIMIT 20 OFFSET 40")])
		expect(runRule(rules["no-offset"], offset).map((r) => r.messageId)).toEqual(["offset"])
	})

	it("no-filter-after-limit flags .filter() on limited D1 query results and allows unlimited", () => {
		const badBlock = {
			type: "BlockStatement",
			body: [
				constDecl(
					"rows",
					awaitExpr(call(mem(call(mem(id("db"), "prepare"), [lit("SELECT * FROM payees LIMIT 50")]), "all"))),
				),
				exprStmt(call(mem(mem(id("rows"), "results"), "filter"), [id("fn")])),
			],
		}
		expect(runRule(rules["no-filter-after-limit"], badBlock).map((r) => r.messageId)).toEqual(["filterAfterLimit"])

		const okBlock = {
			type: "BlockStatement",
			body: [
				constDecl(
					"rows",
					awaitExpr(call(mem(call(mem(id("db"), "prepare"), [lit("SELECT * FROM payees WHERE active = 1")]), "all"))),
				),
				exprStmt(call(mem(mem(id("rows"), "results"), "filter"), [id("fn")])),
			],
		}
		expect(runRule(rules["no-filter-after-limit"], okBlock)).toEqual([])
	})
})
