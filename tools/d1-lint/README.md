# d1-lint

Zero-dependency static lint rules (ESLint 9/10 & Oxlint) and a runtime SQLite `EXPLAIN QUERY PLAN` ratchet for **Cloudflare Workers + D1**.

Works with raw `env.DB.prepare(...)` as well as query builders (Drizzle, Kysely, etc.) — no framework or ORM lock-in.

## What it catches

### 1. Static rules (`d1-lint/eslint` & `d1-lint/oxlint`)

| Rule | Default | D1 pitfall caught |
|---|---|---|
| `d1/no-unbounded-binds` | `error` | Runtime array fed into `.bind(...arr)`, `inArray`, `or`/`and` spreads, `sql.join`, or multi-row `.values()` — D1 caps statements at **100 bound parameters**. |
| `d1/no-unbounded-like` | `error` | Inline `LIKE`/`GLOB` pattern — D1 caps patterns at **50 UTF-8 bytes** (local SQLite does not). |
| `d1/no-sql-raw` | `error` | Unparameterized interpolation in `db.prepare(...)` or `sql.raw(...)`. |
| `d1/no-query-in-loop` | `error` | `await`ed D1 query inside a loop or `.map`/`.forEach` callback (N+1 round trips). |
| `d1/no-filter-after-limit` | `error` | Calling `.filter(...)` in JS on the result of a SQL `LIMIT` query (silently drops matching rows past the limit). |
| `d1/batch-queries` | `warn` | Consecutive independent `await`ed reads or writes that belong in one atomic `db.batch([...])`. |
| `d1/first-row-needs-limit` | `warn` | `.first()` / `.get()` / `const [row] =` without `LIMIT 1` (D1 bills every matched row). |
| `d1/no-unfiltered-select` | `warn` | `SELECT ... FROM t` without `WHERE` or `LIMIT` (full-table read billing). |
| `d1/no-offset` | `warn` | `OFFSET` pagination (D1 reads and bills every skipped row on every page). |
| `d1/json-rows-read` | `warn` | `json_each()` / `json_tree()` over stored JSON columns (every visited element counts as a row read). |

### 2. Runtime `EXPLAIN QUERY PLAN` + limits ratchet (`d1-lint/plan`, `d1-lint/vitest/*`)

Intercepts `D1Database.prepare()` during tests (Miniflare / `@cloudflare/vitest-plugin` or any SQLite runner), batches `EXPLAIN QUERY PLAN`, and ratchets new debt into one file per scan under `.d1-scan-baseline/` (zero merge conflicts):

- Full table scans (`SCAN table`)
- Full index scans (`SCAN table USING [COVERING] INDEX ...`)
- Temporary B-trees (`USE TEMP B-TREE FOR ORDER BY / GROUP BY / DISTINCT`)
- Non-covering `EXISTS` probes
- Runtime **>100 bound parameters** and **>50-byte `LIKE`/`GLOB`** violations
- Optional audit mode (`D1_PLAN_AUDIT=1`): low-selectivity index searches (`status=?`, `active=?`) and correlated virtual table scans

## Quick start

### Install (zero auth, public GitHub release tarball)

```sh
bun add -d https://github.com/znut/agent-skills/releases/download/d1-lint-v<version>/d1-lint-<version>.tgz
```

### ESLint (flat config)

```js
import d1 from "d1-lint/eslint"

export default [d1.configs.recommended]
```

### Oxlint (JS plugin)

```json
{
  "jsPlugins": ["d1-lint/oxlint"],
  "rules": {
    "d1/no-unbounded-binds": "error",
    "d1/no-unbounded-like": "error",
    "d1/no-sql-raw": "error",
    "d1/no-query-in-loop": "error",
    "d1/batch-queries": "warn",
    "d1/first-row-needs-limit": "warn",
    "d1/no-unfiltered-select": "warn",
    "d1/no-offset": "warn",
    "d1/json-rows-read": "warn"
  }
}
```

### Vitest (`@cloudflare/vitest-plugin`)

```ts
// test/d1-setup.ts
import { createVitestD1Setup } from "d1-lint/vitest/recorder"

await createVitestD1Setup({ bindings: ["DB"] })()
```

```ts
// vitest.config.ts
export default {
  test: {
    setupFiles: ["./test/d1-setup.ts"],
    reporters: ["default", "d1-lint/vitest/reporter"],
  },
}
```

Accept an intentionally bounded scan: `D1_SCAN_UPDATE=1 vitest run`. Prune fixed scans: `D1_SCAN_UPDATE=prune vitest run`. Audit low-selectivity indexes: `D1_PLAN_AUDIT=1 vitest run`.

## Helpers (`src/helpers.mjs`)

- `chunkForD1(items, maxBinds = 100, reserve = 0)` — splits arrays safely under D1's 100-param cap.
- `likeContainsPattern(term, maxBytes = 50)` — escapes `%`/`_`/`\` and truncates safely on UTF-8 codepoint boundaries under D1's 50-byte cap.
