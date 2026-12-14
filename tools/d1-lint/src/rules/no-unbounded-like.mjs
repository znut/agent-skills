import { isPrepareCall, sqlText, unwrap } from "./sql-utils.mjs"

const LIKE_CALLS = new Set(["like", "ilike", "notLike", "notIlike", "glob"])
const RAW_OPERATOR_TAIL = /\b(?:LIKE|GLOB)\s*$/i
const HAS_LIKE_OR_GLOB = /\b(?:LIKE|GLOB)\b/i
const UPPER_CASE_CONST = /^[A-Z][A-Z0-9_]*$/

function isInlineBuilt(node) {
	const n = unwrap(node)
	if (!n) return false
	if (n.type === "TemplateLiteral") {
		return n.expressions.some((expr) => {
			const e = unwrap(expr)
			return e.type !== "Identifier" || !UPPER_CASE_CONST.test(e.name)
		})
	}
	return n.type === "BinaryExpression" && n.operator === "+"
}

export const noUnboundedLike = {
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow inline-built LIKE/GLOB patterns that can exceed Cloudflare D1's 50-byte pattern limit.",
		},
		schema: [
			{
				type: "object",
				properties: {
					helper: { type: "string" },
				},
				additionalProperties: false,
			},
		],
		messages: {
			unbounded:
				"Cloudflare D1 caps LIKE/GLOB patterns at 50 bytes (plain SQLite does not). Bound the UTF-8 byte length first (e.g. `{{helper}}`).",
		},
	},
	create(context) {
		const helper = context.options[0]?.helper ?? "likeContainsPattern(term)"
		return {
			CallExpression(node) {
				const { callee } = node
				if (callee.type === "Identifier" && LIKE_CALLS.has(callee.name) && node.arguments.length >= 2) {
					if (isInlineBuilt(node.arguments[1])) {
						context.report({ node, messageId: "unbounded", data: { helper } })
					}
					return
				}
				if (
					callee.type === "MemberExpression" &&
					!callee.computed &&
					callee.property.name === "bind" &&
					isPrepareCall(callee.object) &&
					HAS_LIKE_OR_GLOB.test(sqlText(callee.object.arguments[0]))
				) {
					for (const arg of node.arguments) {
						if (isInlineBuilt(arg)) {
							context.report({ node: arg, messageId: "unbounded", data: { helper } })
						}
					}
				}
			},
			TaggedTemplateExpression(node) {
				if (node.tag.type !== "Identifier" || node.tag.name !== "sql") return
				const { quasis, expressions } = node.quasi
				for (let i = 0; i < expressions.length; i++) {
					if (RAW_OPERATOR_TAIL.test(quasis[i].value.raw) && isInlineBuilt(expressions[i])) {
						context.report({ node: expressions[i], messageId: "unbounded", data: { helper } })
					}
				}
			},
		}
	},
}
