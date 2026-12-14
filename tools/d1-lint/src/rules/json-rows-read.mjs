import { EXPRESSION_KEYWORDS, isPrepareCall, sqlText, tokenizeSql } from "./sql-utils.mjs"

const JSON_FUNCTION = /\bjson_(?:each|tree)\b/i

function readsJsonColumn(tokens, start) {
	let depth = 0
	for (let i = start; i < tokens.length; i++) {
		const token = tokens[i]
		if (depth === 0 && (token === "," || token === ")")) return false
		if (token === "(") depth++
		if (token === ")") depth--
		if (EXPRESSION_KEYWORDS.has(token) || tokens[i + 1] === "(") continue
		if (tokens[i - 1] === "as" || tokens[i - 1] === "collate") continue
		if (/^[a-z_"`[]/.test(token) && !token.startsWith("x'")) return true
	}
	return false
}

export const jsonRowsRead = {
	meta: {
		type: "suggestion",
		docs: {
			description: "Warn when SQL expands stored JSON columns via json_each() or json_tree(), which bills every visited element as a D1 row read.",
		},
		schema: [],
		messages: {
			expansion:
				"D1 counts each element visited by `json_each` or `json_tree` as a row read, so expanding stored JSON across many rows can be costly. For lookups, prefer an indexed column or a child table read by key.",
		},
	},
	create(context) {
		function check(node, sql) {
			if (!sql || !JSON_FUNCTION.test(sql)) return
			const tokens = tokenizeSql(sql)
			for (let i = 0; i < tokens.length - 1; i++) {
				if (tokens[i + 1] !== "(") continue
				if ((tokens[i] === "json_each" || tokens[i] === "json_tree") && readsJsonColumn(tokens, i + 2)) {
					context.report({ node, messageId: "expansion" })
					return
				}
			}
		}
		return {
			TaggedTemplateExpression(node) {
				if (node.tag.type === "Identifier" && node.tag.name === "sql") check(node, sqlText(node.quasi))
			},
			CallExpression(node) {
				if (isPrepareCall(node)) {
					check(node, sqlText(node.arguments[0]))
					return
				}
				const { callee } = node
				if (
					callee.type === "MemberExpression" &&
					!callee.computed &&
					callee.object.type === "Identifier" &&
					callee.object.name === "sql" &&
					callee.property.name === "raw"
				) {
					check(node, sqlText(node.arguments[0]))
				}
			},
		}
	},
}
