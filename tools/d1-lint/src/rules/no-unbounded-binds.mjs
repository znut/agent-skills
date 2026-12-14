import { isPrepareCall, unwrap } from "./sql-utils.mjs"

const ARRAY_METHODS = new Set(["map", "filter", "flatMap", "slice", "concat"])
const DEFAULT_CHUNK_HELPERS = ["chunkForD1", "chunk", "chunkLines"]
const UPPER_CASE_CONST = /^[A-Z][A-Z0-9_]*$/

function isArraySourceCall(node) {
	if (node.callee.type !== "MemberExpression" || node.callee.computed) return false
	const { object, property } = node.callee
	if (property.type !== "Identifier") return false
	if (
		object.type === "Identifier" &&
		object.name === "Object" &&
		(property.name === "keys" || property.name === "values")
	) {
		return true
	}
	if (object.type === "Identifier" && object.name === "Array" && property.name === "from") return true
	return ARRAY_METHODS.has(property.name)
}

function isArrayTypeNode(typeNode) {
	if (!typeNode) return false
	if (typeNode.type === "TSArrayType") return true
	if (typeNode.type === "TSTypeOperator" && typeNode.operator === "readonly") {
		return isArrayTypeNode(typeNode.typeAnnotation)
	}
	if (typeNode.type === "TSTypeReference" && typeNode.typeName.type === "Identifier") {
		return typeNode.typeName.name === "Array" || typeNode.typeName.name === "ReadonlyArray"
	}
	if (typeNode.type === "TSUnionType") return typeNode.types.some(isArrayTypeNode)
	return false
}

function resolveVariable(identifierNode, sourceCode) {
	const scope = sourceCode.getScope?.(identifierNode)
	if (!scope) return null
	const ref = scope.references.find((r) => r.identifier === identifierNode)
	return ref ? ref.resolved : null
}

function isInsertValuesCall(node) {
	if (node.callee.type !== "MemberExpression" || node.callee.computed) return false
	if (node.callee.property.type !== "Identifier" || node.callee.property.name !== "values") return false
	const receiver = node.callee.object
	return (
		receiver.type === "CallExpression" &&
		receiver.callee.type === "MemberExpression" &&
		!receiver.callee.computed &&
		receiver.callee.property.type === "Identifier" &&
		receiver.callee.property.name === "insert"
	)
}

export const noUnboundedBinds = {
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow runtime-sized arrays feeding D1 bound parameters (.bind(...arr), inArray, or/and spreads, sql.join, multi-row .values()) because Cloudflare D1 caps a statement at 100 bound parameters.",
		},
		schema: [
			{
				type: "object",
				properties: {
					chunkHelpers: { type: "array", items: { type: "string" } },
					maxParams: { type: "integer", minimum: 1 },
				},
				additionalProperties: false,
			},
		],
		messages: {
			unbounded:
				"{{form}} feeds a runtime-sized array into D1 bound parameters (Cloudflare D1 caps a statement at {{maxParams}}). Use a subquery/join when the rows live in the same database, or chunk with `chunkForD1(...)`.",
		},
	},
	create(context) {
		const sourceCode = context.sourceCode ?? context.getSourceCode()
		const opts = context.options[0] ?? {}
		const chunkHelpers = new Set(opts.chunkHelpers ?? DEFAULT_CHUNK_HELPERS)
		const maxParams = opts.maxParams ?? 100

		const isChunkHelperCall = (node) =>
			node?.type === "CallExpression" && node.callee.type === "Identifier" && chunkHelpers.has(node.callee.name)

		function isBoundedSource(node, mergesChunks) {
			const target = unwrap(node)
			if (!target) return false
			if (!mergesChunks && isChunkHelperCall(target)) return true
			if (target.type === "CallExpression") {
				return isArraySourceCall(target) && isBoundedSource(target.callee.object, mergesChunks)
			}
			if (target.type !== "Identifier") return false
			const variable = resolveVariable(target, sourceCode)
			if (!variable) return false
			if (isChunkExempt(variable)) return true
			const def = variable.defs[0]
			return def?.type === "Variable" && !!def.node.init && isBoundedSource(def.node.init, mergesChunks)
		}

		function isChunkExempt(variable) {
			const def = variable.defs[0]
			if (!def) return false
			if (
				def.type === "Variable" &&
				def.node.parent?.type === "VariableDeclaration" &&
				def.node.parent.parent?.type === "ForOfStatement"
			) {
				return isChunkHelperCall(unwrap(def.node.parent.parent.right))
			}
			if (def.type === "Parameter") {
				if (def.name.parent?.type === "RestElement") return true
				const call = def.node.parent
				if (call?.type !== "CallExpression" || call.callee.type !== "MemberExpression" || call.callee.computed) {
					return false
				}
				if (call.callee.property.type !== "Identifier" || call.callee.property.name !== "map") return false
				return isBoundedSource(call.callee.object, false)
			}
			return false
		}

		function producesRuntimeArray(node, conservative, visited, mergesChunks) {
			const target = unwrap(node)
			if (!target) return false
			if (target.type === "ArrayExpression") return target.elements.some((el) => el?.type === "SpreadElement")
			if (target.type === "CallExpression") {
				if (!isArraySourceCall(target)) return false
				return !isBoundedSource(target.callee.object, mergesChunks)
			}
			if (target.type === "ConditionalExpression") {
				return (
					producesRuntimeArray(target.consequent, conservative, visited, mergesChunks) ||
					producesRuntimeArray(target.alternate, conservative, visited, mergesChunks)
				)
			}
			if (target.type !== "Identifier") return false

			const variable = resolveVariable(target, sourceCode)
			if (!variable) return conservative
			if (visited.has(variable)) return false
			visited.add(variable)
			if (isChunkExempt(variable)) return false

			const def = variable.defs[0]
			if (!def) return conservative
			if (def.type === "Parameter") return isArrayTypeNode(def.name.typeAnnotation?.typeAnnotation) || conservative
			if (def.type === "Variable") {
				if (isArrayTypeNode(def.node.id.typeAnnotation?.typeAnnotation)) return true
				if (!def.node.init) return conservative
				const init = unwrap(def.node.init)
				if (init.type === "ArrayExpression") return init.elements.some((el) => el?.type === "SpreadElement")
				if (init.type === "CallExpression") {
					if (isArraySourceCall(init)) return true
					return init.callee.type === "MemberExpression" ? false : conservative
				}
				if (init.type === "Identifier") return producesRuntimeArray(init, conservative, visited, mergesChunks)
				return conservative
			}
			if (def.type === "ImportBinding") return UPPER_CASE_CONST.test(target.name) ? false : conservative
			return conservative
		}

		const report = (node, form) =>
			context.report({ node, messageId: "unbounded", data: { form, maxParams: String(maxParams) } })

		return {
			CallExpression(node) {
				const { callee } = node

				if (
					callee.type === "MemberExpression" &&
					!callee.computed &&
					callee.property.type === "Identifier" &&
					callee.property.name === "bind" &&
					isPrepareCall(callee.object)
				) {
					for (const arg of node.arguments) {
						if (arg.type !== "SpreadElement") continue
						if (producesRuntimeArray(arg.argument, true, new Set(), false)) {
							report(arg, ".bind(...)")
						}
					}
					return
				}

				if (
					callee.type === "Identifier" &&
					(callee.name === "inArray" || callee.name === "notInArray") &&
					node.arguments.length >= 2
				) {
					if (producesRuntimeArray(node.arguments[1], true, new Set(), false)) report(node, callee.name)
					return
				}

				if (callee.type === "Identifier" && (callee.name === "or" || callee.name === "and")) {
					for (const arg of node.arguments) {
						if (arg.type !== "SpreadElement") continue
						if (producesRuntimeArray(arg.argument, true, new Set(), true)) report(arg, callee.name)
					}
					return
				}

				if (
					callee.type === "MemberExpression" &&
					!callee.computed &&
					callee.object.type === "Identifier" &&
					callee.object.name === "sql" &&
					callee.property.type === "Identifier" &&
					callee.property.name === "join" &&
					node.arguments.length >= 1
				) {
					const firstArg = node.arguments[0]
					const target = firstArg.type === "SpreadElement" ? firstArg.argument : firstArg
					if (producesRuntimeArray(target, true, new Set(), true)) report(firstArg, "sql.join")
					return
				}

				if (isInsertValuesCall(node) && node.arguments.length >= 1) {
					if (producesRuntimeArray(node.arguments[0], false, new Set(), false)) report(node, ".values()")
				}
			},
		}
	},
}
