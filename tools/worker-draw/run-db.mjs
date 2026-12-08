#!/usr/bin/env bun

import { Database } from "bun:sqlite"
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { agentEnvPath, agentStateDir } from "../lib/config.mjs"

export const DB_FILE = "worker-draw.db"
export const CLASSES = ["docs", "tooling", "ui", "backend", "schema"]
export const SIZES = ["s", "m", "l", "xl"]

export const stateDirFor = () => {
	const configured = agentStateDir()
	if (!configured) throw new Error(`state-dir: set state_dir in ${agentEnvPath()} (see tools/worker-draw/README.md §Env)`)
	return configured
}
export const LOGS = ["model-runs.jsonl", "model-runs-handoffs.jsonl"]

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id          TEXT,
  ts_ms           INTEGER NOT NULL,
  repo            TEXT NOT NULL,
  branch          TEXT NOT NULL,
  ticket          INTEGER,
  lane            TEXT,
  task            TEXT,
  task_class      TEXT CHECK (task_class IN ('docs','tooling','ui','backend','schema')),
  task_size       TEXT CHECK (task_size IN ('s','m','l','xl')),
  role            TEXT NOT NULL CHECK (role IN ('worker','reviewer')),
  provider        TEXT NOT NULL,
  model           TEXT NOT NULL,
  effort          TEXT NOT NULL,
  continues       TEXT,
  handoff_reason  TEXT,
  start_rev       TEXT,
  end_rev         TEXT,
  status          TEXT CHECK (status IN ('running','finished','blocked','stopped','provider_fault')),
  question        INTEGER NOT NULL DEFAULT 0,
  unscored        INTEGER NOT NULL DEFAULT 0,
  exit_code       INTEGER,
  wall_s          INTEGER,
  turns           INTEGER,
  gate_runs       INTEGER,
  tokens_in       INTEGER,
  tokens_cached   INTEGER,
  tokens_cache_w  INTEGER,
  tokens_out      INTEGER,
  cost_usd        REAL,
  draw_why        TEXT,
  draw_weights    TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_worker_window ON runs(ts_ms, task_class, task_size)
  WHERE role = 'worker' AND unscored = 0;
CREATE INDEX IF NOT EXISTS idx_runs_branch ON runs(repo, branch, ts_ms);
CREATE TABLE IF NOT EXISTS branch_events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ts_ms     INTEGER NOT NULL,
  repo      TEXT NOT NULL,
  branch    TEXT NOT NULL,
  sha       TEXT,
  ticket    INTEGER,
  kind      TEXT NOT NULL CHECK (kind IN ('review','tl_return','codex_finding','po_rework','pr_merged')),
  blocks    INTEGER,
  rounds    INTEGER,
  severity  TEXT,
  reason    TEXT,
  diff_ins  INTEGER,
  diff_del  INTEGER,
  unscored  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_events_branch ON branch_events(repo, branch, kind, ts_ms);
CREATE INDEX IF NOT EXISTS idx_events_window ON branch_events(ts_ms, kind);
CREATE TABLE IF NOT EXISTS quota_cache (
  provider   TEXT PRIMARY KEY,
  updated_ms INTEGER NOT NULL,
  json       TEXT NOT NULL
);
`

const EVENT_KINDS = new Set(["review", "tl_return", "codex_finding", "po_rework", "pr_merged"])
const STATUSES = new Set(["running", "finished", "blocked", "stopped", "provider_fault"])
const REVISED = ["start_rev", "end_rev", "question", "status", "task", "branch", "unscored"]

const str = (v) => (v == null || v === "" ? null : String(v))
const int = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : typeof v === "string" && /^-?\d+$/.test(v) ? Number(v) : null)
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null)
const flag = (v) => (v === true || v === 1 ? 1 : 0)
const sum = (...vs) => (vs.every((v) => v == null) ? null : vs.reduce((a, v) => a + (v ?? 0), 0))

export const openDb = (stateDir) => {
	mkdirSync(stateDir, { recursive: true })
	const db = new Database(join(stateDir, DB_FILE), { create: true, strict: true })
	db.exec("PRAGMA busy_timeout = 5000")
	db.exec("PRAGMA journal_mode = WAL")
	db.exec(SCHEMA)
	return db
}

export const rowKind = (row) => {
	if (row === null || typeof row !== "object" || Array.isArray(row)) return { skip: "not a JSON object" }
	if (row.kind === "run_revision") return { kind: "revision" }
	if (row.kind !== "run" && row.kind !== "provider_fault" && !EVENT_KINDS.has(row.kind)) return { skip: `kind ${row.kind ?? "missing"}` }
	if (!Number.isFinite(Date.parse(row.ts))) return { skip: "no readable ts" }
	if (EVENT_KINDS.has(row.kind)) return { kind: "event" }
	if (row.role !== "worker" && row.role !== "reviewer") return { skip: `role ${row.role ?? "missing"}` }
	return { kind: "run" }
}

const runParams = (row) => ({
	run_id: str(row.run_id),
	ts_ms: Date.parse(row.ts),
	repo: str(row.repo) ?? "",
	branch: str(row.branch) ?? "",
	ticket: int(row.ticket),
	lane: str(row.lane),
	task: str(row.task),
	task_class: CLASSES.includes(row.task_class) ? row.task_class : null,
	task_size: SIZES.includes(row.task_size) ? row.task_size : null,
	role: row.role,
	provider: str(row.provider) ?? "",
	model: str(row.model) ?? "",
	effort: str(row.effort) ?? "",
	continues: str(row.continues),
	handoff_reason: str(row.reason),
	start_rev: str(row.start_rev),
	end_rev: str(row.end_rev),
	status: row.kind === "provider_fault" ? "provider_fault" : STATUSES.has(row.status) ? row.status : null,
	question: flag(row.question),
	unscored: flag(row.unscored),
	exit_code: int(row.exit),
	wall_s: int(row.wall_s),
	turns: int(row.turns),
	gate_runs: int(row.gate_runs),
	tokens_in: int(row.tokens_in),
	tokens_cached: int(row.tokens_cached),
	tokens_cache_w: sum(int(row.tokens_cache_write), int(row.tokens_cache_write_1h)),
	tokens_out: int(row.tokens_out),
	cost_usd: num(row.cost_usd),
	draw_why: str(row.draw_why),
	draw_weights: row.draw_weights == null ? null : JSON.stringify(row.draw_weights),
})

const RUN_COLS = Object.keys(runParams({ ts: "1970-01-01T00:00:00Z", role: "worker" }))
const INSERT_RUN = `INSERT INTO runs (${RUN_COLS.join(", ")}) VALUES (${RUN_COLS.map((c) => `$${c}`).join(", ")})`
const INSERT_EVENT = `INSERT INTO branch_events (ts_ms, repo, branch, sha, ticket, kind, blocks, rounds, severity, reason, diff_ins, diff_del, unscored)
	VALUES ($ts_ms, $repo, $branch, $sha, $ticket, $kind, $blocks, $rounds, $severity, $reason, $diff_ins, $diff_del, $unscored)`

const eventParams = (row) => ({
	ts_ms: Date.parse(row.ts),
	repo: str(row.repo) ?? "",
	branch: str(row.branch) ?? "",
	sha: str(row.sha),
	ticket: int(row.ticket),
	kind: row.kind,
	blocks: int(row.blocks),
	rounds: int(row.rounds),
	severity: str(row.severity),
	reason: str(row.reason),
	diff_ins: int(row.diff?.insertions),
	diff_del: int(row.diff?.deletions),
	unscored: flag(row.unscored),
})

const revise = (db, row) => {
	const set = REVISED.filter((f) => f in row)
	if (!set.length) return 0
	const value = (f) => (f === "question" || f === "unscored" ? flag(row[f]) : f === "status" ? (STATUSES.has(row[f]) ? row[f] : null) : f === "branch" ? (str(row[f]) ?? "") : str(row[f]))
	const params = Object.fromEntries(set.map((f) => [f, value(f)]))
	const assign = set.map((f) => `${f} = $${f}`).join(", ")
	const ts = Date.parse(row.ts)
	if (!Number.isFinite(ts)) return 0
	const where = row.run_id != null ? "run_id = $rkey" : "run_id IS NULL AND task = $rkey"
	const args = { ...params, rkey: String(row.run_id ?? row.task), rts: ts }
	const update = (scope) => db.query(`UPDATE runs SET ${assign} WHERE ${scope} AND ts_ms = $rts AND ${where}`).run(args).changes
	return update("role = 'worker' AND unscored = 0") || update("role = 'worker'")
}

export const applyRow = (db, row) => {
	const k = rowKind(row)
	if (k.skip) return k
	if (k.kind === "revision") return { kind: "revision", changed: revise(db, row) }
	if (k.kind === "event") db.query(INSERT_EVENT).run(eventParams(row))
	else db.query(INSERT_RUN).run(runParams(row))
	return k
}

const parseLines = (text) =>
	text.split("\n").flatMap((line) => {
		if (!line.trim()) return []
		try {
			return [{ line, row: JSON.parse(line) }]
		} catch {
			return [{ line, row: undefined }]
		}
	})

const isBusy = (e) => /SQLITE_BUSY|database is locked/i.test(`${e?.code ?? ""} ${e?.message ?? ""}`)

export const importIfMissing = (stateDir) => {
	if (existsSync(join(stateDir, DB_FILE)) || !LOGS.some((log) => existsSync(join(stateDir, log)))) return false
	importLogs(stateDir)
	return true
}

export const appendLines = (stateDir, text, log = LOGS[0], warn = (m) => console.error(m)) => {
	const entries = parseLines(text)
	if (!entries.length) return
	try {
		importIfMissing(stateDir)
	} catch (e) {
		warn(`model-runs: could not build ${DB_FILE} from the logs (${e.message})`)
	}
	const path = join(stateDir, log)
	const body = `${entries.map((e) => e.line).join("\n")}\n`
	let appended = false
	const appendLog = () => {
		appendFileSync(path, body)
		appended = true
	}
	let db
	try {
		db = openDb(stateDir)
	} catch (e) {
		warn(`model-runs: ${DB_FILE} unavailable (${e.message}); appended to ${log} only`)
		return appendLog()
	}
	try {
		for (let attempt = 1; ; attempt++) {
			try {
				db.exec("BEGIN IMMEDIATE")
			} catch (e) {
				if (isBusy(e) && attempt < 6) continue
				throw e
			}
			try {
				for (const { row } of entries) {
					try {
						const r = applyRow(db, row)
						if (r.skip) warn(`model-runs: not in ${DB_FILE}: ${r.skip}`)
					} catch (e) {
						warn(`model-runs: not in ${DB_FILE}: ${e.message}`)
					}
				}
				appendLog()
				db.exec("COMMIT")
				return
			} catch (e) {
				try {
					db.exec("ROLLBACK")
				} catch {}
				throw e
			}
		}
	} catch (e) {
		if (appended) warn(`model-runs: ${DB_FILE} missed rows now in ${log} (${e.message}); run \`run-db.mjs import\` to rebuild`)
		else {
			warn(`model-runs: ${DB_FILE} write failed (${e.message}); appended to ${log} only`)
			appendLog()
		}
	} finally {
		db.close()
	}
}

export const importLogs = (stateDir) => {
	const db = openDb(stateDir)
	const report = { files: {}, runs: 0, events: 0, revisions: 0, unmatched: 0, skipped: {}, coerced: {} }
	const skip = (why) => (report.skipped[why] = (report.skipped[why] ?? 0) + 1)
	const coerce = (why) => (report.coerced[why] = (report.coerced[why] ?? 0) + 1)
	try {
		db.exec("BEGIN IMMEDIATE")
		const entries = []
		let srcMax = -Infinity
		for (const log of LOGS) {
			const path = join(stateDir, log)
			const text = existsSync(path) ? readFileSync(path, "utf8") : ""
			const parsed = parseLines(text)
			report.files[log] = { lines: parsed.length, kinds: {} }
			for (const [i, e] of parsed.entries()) {
				const k = e.row === undefined ? "bad JSON" : String(e.row?.kind ?? "missing")
				report.files[log].kinds[k] = (report.files[log].kinds[k] ?? 0) + 1
				const ts = Date.parse(e.row?.ts)
				if (Number.isFinite(ts)) srcMax = Math.max(srcMax, ts)
				entries.push({ ...e, log, i, ts })
			}
		}
		const dbMax = db.query("SELECT MAX(m) AS m FROM (SELECT MAX(ts_ms) AS m FROM runs UNION ALL SELECT MAX(ts_ms) FROM branch_events)").get().m
		if (dbMax != null && dbMax > srcMax) throw new Error(`${DB_FILE} has rows newer than the logs (${new Date(dbMax).toISOString()}); not rebuilding`)
		db.exec("DELETE FROM runs; DELETE FROM branch_events; DELETE FROM sqlite_sequence WHERE name IN ('runs', 'branch_events')")
		const rows = entries.filter((e) => e.row !== undefined && e.row?.kind !== "run_revision")
		for (const e of entries) if (e.row === undefined) skip("bad JSON")
		for (const { row } of rows) {
			const r = applyRow(db, row)
			if (r.skip) skip(r.skip)
			else if (r.kind === "event") report.events++
			else {
				report.runs++
				if (row.repo == null) coerce("run without repo -> ''")
				if (row.branch == null) coerce("run without branch -> ''")
				if (row.task_class != null && !CLASSES.includes(row.task_class)) coerce(`task_class ${row.task_class} -> null`)
				if (row.task_size != null && !SIZES.includes(row.task_size)) coerce(`task_size ${row.task_size} -> null`)
				if (row.status != null && !STATUSES.has(row.status) && row.kind !== "provider_fault") coerce(`status ${row.status} -> null`)
			}
		}
		for (const { row } of entries.filter((e) => e.row?.kind === "run_revision")) {
			if (revise(db, row)) report.revisions++
			else report.unmatched++
		}
		report.runRows = db.query("SELECT COUNT(*) AS n FROM runs").get().n
		report.eventRows = db.query("SELECT COUNT(*) AS n FROM branch_events").get().n
		db.exec("COMMIT")
		return report
	} catch (e) {
		try {
			db.exec("ROLLBACK")
		} catch {}
		throw e
	} finally {
		db.close()
	}
}

const USAGE = `usage: run-db.mjs path                  Print the database path.
       run-db.mjs append [--handoffs]   Append the JSON lines on stdin to model-runs.jsonl
                                        (--handoffs: model-runs-handoffs.jsonl) and to ${DB_FILE}.
       run-db.mjs import                Rebuild runs and branch_events from both logs; safe to run again.
                                        Refuses when the database has rows newer than the logs.
The database is ${DB_FILE} in the state directory.`

if (import.meta.main) {
	const [cmd, ...args] = process.argv.slice(2)
	if (cmd === "--help") {
		console.log(USAGE)
		process.exit(0)
	}
	let stateDir
	try {
		stateDir = stateDirFor()
	} catch (e) {
		console.error(e.message)
		process.exit(1)
	}
	if (cmd === "path" && !args.length) console.log(join(stateDir, DB_FILE))
	else if (cmd === "append" && (args.length === 0 || (args.length === 1 && args[0] === "--handoffs")))
		appendLines(stateDir, await Bun.stdin.text(), args.length ? LOGS[1] : LOGS[0])
	else if (cmd === "import" && !args.length) {
		try {
			console.log(JSON.stringify(importLogs(stateDir), null, 2))
		} catch (e) {
			console.error(`import: ${e.message}`)
			process.exit(1)
		}
	} else {
		console.error(USAGE)
		process.exit(2)
	}
}
