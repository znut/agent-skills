import { Database } from "bun:sqlite"
import { describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
	analyzePlan,
	checkRuntimeLimits,
	explainSql,
	INDEX_SCHEMA_SQL,
	planRisks,
	TABLE_SCHEMA_SQL,
} from "../src/plan/analyze.mjs"
import { attachD1Recorder, flushD1Recorder } from "../src/plan/recorder.mjs"
import { applyBaseline, readBaseline } from "../src/plan/reporter.mjs"

function createSqliteD1Adapter(sqlite: Database) {
	return {
		prepare(sql: string) {
			let bound: unknown[] = []
			const stmt = {
				bind(...values: unknown[]) {
					bound = values
					return stmt
				},
				async all() {
					return { results: sqlite.query(sql).all(...bound) }
				},
				async first() {
					return sqlite.query(sql).get(...bound) ?? null
				},
				async run() {
					sqlite.query(sql).run(...bound)
					return { success: true }
				},
			}
			return stmt
		},
		async batch(stmts: Array<{ all: () => Promise<{ results: unknown[] }> }>) {
			return Promise.all(stmts.map((s) => s.all()))
		},
	}
}

describe("EXPLAIN QUERY PLAN analyzer (real SQLite)", () => {
	const db = new Database(":memory:")
	db.exec(`
		CREATE TABLE patients (
			id TEXT PRIMARY KEY NOT NULL,
			clinic_id TEXT NOT NULL,
			status TEXT NOT NULL,
			name TEXT NOT NULL,
			created_at INTEGER NOT NULL
		);
		CREATE INDEX idx_patients_clinic_created ON patients (clinic_id, created_at);
		CREATE INDEX idx_patients_status ON patients (status);
		CREATE TABLE visits (
			id TEXT PRIMARY KEY NOT NULL,
			patient_id TEXT NOT NULL,
			clinic_id TEXT NOT NULL
		);
		CREATE INDEX idx_visits_patient ON visits (patient_id);
	`)
	const tables = new Set(
		(db.query(TABLE_SCHEMA_SQL).all() as Array<{ name: string }>).map((row) => row.name),
	)
	const schemaRows = db.query(INDEX_SCHEMA_SQL).all() as Array<{ name: string; unique_key: string | null }>
	const uniqueKeys = new Set(schemaRows.map((row) => row.unique_key))

	const explain = (sql: string) => db.query(explainSql(sql)).all() as Array<{ id: number; parent: number; detail: string }>

	it("flags full table scan and allows indexed range lookup", () => {
		const badSql = "SELECT id, name FROM patients WHERE name = ?"
		expect(analyzePlan(badSql, explain(badSql), tables, "src/patients.ts").map((f) => f.key)).toEqual([
			"src/patients.ts scans patients",
		])

		const goodSql = "SELECT id FROM patients WHERE clinic_id = ? ORDER BY created_at DESC LIMIT 20"
		expect(analyzePlan(goodSql, explain(goodSql), tables, "src/patients.ts")).toEqual([])
	})

	it("flags temporary B-tree when ORDER BY does not match index", () => {
		const sql = "SELECT id FROM patients WHERE clinic_id = ? ORDER BY name"
		const keys = analyzePlan(sql, explain(sql), tables, "src/patients.ts").map((f) => f.key)
		expect(keys).toContain("src/patients.ts uses a temporary B-tree")
	})

	it("flags non-covering EXISTS probe and low-selectivity index search in audit mode", () => {
		const syntheticExistsPlan = [
			{ id: 1, parent: 0, detail: "SEARCH visits EXISTS USING INDEX idx_visits_patient (patient_id=?)" },
		]
		const keys = analyzePlan("SELECT 1", syntheticExistsPlan, tables, "src/visits.ts").map((f) => f.key)
		expect(keys).toContain("src/visits.ts probes non-covering index idx_visits_patient")

		const lowSelSql = "SELECT id FROM patients WHERE status = ?"
		const risks = [...planRisks(explain(lowSelSql), uniqueKeys)]
		expect(risks).toEqual(["searches idx_patients_status only by status"])
	})

	it("catches runtime >100 bound params and >50-byte LIKE patterns", () => {
		const many = Array.from({ length: 101 }, (_, i) => i)
		expect(checkRuntimeLimits(`SELECT * FROM patients WHERE id IN (${many.map(() => "?").join(",")})`, many)).toEqual([
			"binds 101 parameters (Cloudflare D1 cap is 100)",
		])

		const okLike = checkRuntimeLimits("SELECT * FROM patients WHERE name LIKE ?", ["%short%"])
		expect(okLike).toEqual([])

		const longThai = `%${"ก".repeat(20)}%` // 62 UTF-8 bytes
		expect(checkRuntimeLimits("SELECT * FROM patients WHERE name LIKE ?", [longThai])).toEqual([
			"LIKE/GLOB pattern is 62 UTF-8 bytes (Cloudflare D1 cap is 50)",
		])
	})

	it("records, batches EXPLAIN, and ratchets baselines cleanly through attachD1Recorder + applyBaseline", async () => {
		const adapter = createSqliteD1Adapter(db)
		attachD1Recorder(adapter, { sourceFilter: /(test\/plan\.test\.ts)/ })
		// Trigger both an unindexed scan and a >50-byte LIKE pattern
		await adapter.prepare("SELECT id FROM patients WHERE name LIKE ?").bind(`%${"a".repeat(55)}%`).all()
		// Trigger an indexed query (should not be flagged)
		await adapter.prepare("SELECT id FROM patients WHERE clinic_id = ? ORDER BY created_at LIMIT 5").bind("c1").all()

		const result = await flushD1Recorder(adapter)
		expect(result.scans.map((s) => s.key)).toEqual(["test/plan.test.ts scans patients"])
		expect(result.limitViolations).toEqual([
			"test/plan.test.ts LIKE/GLOB pattern is 57 UTF-8 bytes (Cloudflare D1 cap is 50)",
		])

		const dir = mkdtempSync(join(tmpdir(), "d1-lint-ratchet-"))
		try {
			const found = new Map(result.scans.map((s) => [s.key, s.statement]))
			expect(applyBaseline({ dir, found, mode: "check" }).added).toEqual(["test/plan.test.ts scans patients"])
			expect(applyBaseline({ dir, found, mode: "update" }).total).toBe(1)
			expect(applyBaseline({ dir, found, mode: "check" }).added).toEqual([])
			expect(applyBaseline({ dir, found: new Map(), fullRun: true, mode: "prune" }).total).toBe(0)
			expect(readBaseline(dir).size).toBe(0)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
})
