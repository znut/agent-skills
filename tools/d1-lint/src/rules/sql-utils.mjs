export const SQL_TOKEN =
	/--[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|x?'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|\?\d*|[:@$][\w$]+|\d+(?:\.\d*)?(?:e[+-]?\d+)?|[a-z_][\w$]*|\S/g

export const EXPRESSION_KEYWORDS = new Set([
	"and",
	"as",
	"between",
	"case",
	"collate",
	"else",
	"end",
	"escape",
	"false",
	"in",
	"is",
	"like",
	"not",
	"null",
	"or",
	"then",
	"true",
	"when",
])

export function unwrap(node) {
	let n = node
	while (n && (n.type === "TSAsExpression" || n.type === "TSNonNullExpression" || n.type === "TSSatisfiesExpression")) {
		n = n.expression
	}
	return n
}

export function sqlText(node) {
	const n = unwrap(node)
	if (n?.type === "Literal" && typeof n.value === "string") return n.value
	if (n?.type !== "TemplateLiteral") return ""
	let sql = n.quasis[0].value.cooked ?? n.quasis[0].value.raw
	for (let i = 0; i < n.expressions.length; i++) {
		const expression = n.expressions[i]
		const { value } = n.quasis[i + 1]
		const placeholder = expression.type === "MemberExpression" ? " column_ref " : " ? "
		sql += placeholder + (value.cooked ?? value.raw)
	}
	return sql
}

export function tokenizeSql(sql) {
	const matches = sql.toLowerCase().match(SQL_TOKEN)
	if (!matches) return []
	return matches.filter((token) => !token.startsWith("--") && !token.startsWith("/*"))
}

export function isPrepareCall(node) {
	return (
		node?.type === "CallExpression" &&
		node.callee.type === "MemberExpression" &&
		!node.callee.computed &&
		node.callee.property.type === "Identifier" &&
		node.callee.property.name === "prepare" &&
		node.arguments.length >= 1
	)
}
