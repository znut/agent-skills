import { isPrepareCall, unwrap } from "./sql-utils.mjs"

const UPPER_CASE_CONST = /^[A-Z][A-Z0-9_]*$/

function hasDynamicInterpolation(node) {
	const n = unwrap(node)
	if (!n) return false
	if (n.type === "TemplateLiteral") {
		return n.expressions.some((expr) => {
			const e = unwrap(expr)
			return e.type !== "Identifier" || !UPPER_CASE_CONST.test(e.name)
		})
	}
	if (n.type === "BinaryExpression" && n.operator === "+") {
		return hasDynamicInterpolation(n.left) || hasDynamicInterpolation(n.right) || n.left.type !== "Literal" || n.right.type !== "Literal"
	}
	return false
}

export const noSqlRaw = {
	meta: {
		type: "problem",
		docs: {
			description: "Disallow unparameterized raw SQL interpolation in sql.raw(...) and db.prepare(...).",
		},
		schema: [],
		messages: {
			sqlRaw: "Avoid `sql.raw(...)` — use bound parameters instead of raw SQL interpolation.",
			prepareInterpolation:
				"Avoid interpolating dynamic values into `prepare(...)` — use `?` placeholders with `.bind(...)`.",
		},
	},
	create(context) {
		return {
			CallExpression(node) {
				const { callee } = node
				if (
					callee.type === "MemberExpression" &&
					callee.object.type === "Identifier" &&
					callee.object.name === "sql" &&
					((!callee.computed && callee.property.name === "raw") ||
						(callee.computed && callee.property.type === "Literal" && callee.property.value === "raw"))
				) {
					context.report({ node, messageId: "sqlRaw" })
					return
				}
				if (isPrepareCall(node) && hasDynamicInterpolation(node.arguments[0])) {
					context.report({ node: node.arguments[0], messageId: "prepareInterpolation" })
				}
			},
		}
	},
}
