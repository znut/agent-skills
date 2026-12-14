import { jsonRowsRead } from "./rules/json-rows-read.mjs"
import { noSqlRaw } from "./rules/no-sql-raw.mjs"
import { noUnboundedBinds } from "./rules/no-unbounded-binds.mjs"
import { noUnboundedLike } from "./rules/no-unbounded-like.mjs"
import {
	batchQueries,
	firstRowNeedsLimit,
	noFilterAfterLimit,
	noOffset,
	noQueryInLoop,
	noUnfilteredSelect,
} from "./rules/query-cost.mjs"

export const rules = {
	"batch-queries": batchQueries,
	"first-row-needs-limit": firstRowNeedsLimit,
	"json-rows-read": jsonRowsRead,
	"no-filter-after-limit": noFilterAfterLimit,
	"no-offset": noOffset,
	"no-query-in-loop": noQueryInLoop,
	"no-sql-raw": noSqlRaw,
	"no-unbounded-binds": noUnboundedBinds,
	"no-unbounded-like": noUnboundedLike,
	"no-unfiltered-select": noUnfilteredSelect,
}

const recommendedRules = {
	"d1/batch-queries": "warn",
	"d1/first-row-needs-limit": "warn",
	"d1/json-rows-read": "warn",
	"d1/no-filter-after-limit": "error",
	"d1/no-offset": "warn",
	"d1/no-query-in-loop": "error",
	"d1/no-sql-raw": "error",
	"d1/no-unbounded-binds": "error",
	"d1/no-unbounded-like": "error",
	"d1/no-unfiltered-select": "warn",
}

const strictRules = Object.fromEntries(Object.keys(recommendedRules).map((name) => [name, "error"]))

const plugin = {
	meta: { name: "d1" },
	rules,
	configs: {},
}

plugin.configs.recommended = {
	plugins: { d1: plugin },
	rules: recommendedRules,
}

plugin.configs.strict = {
	plugins: { d1: plugin },
	rules: strictRules,
}

export default plugin
