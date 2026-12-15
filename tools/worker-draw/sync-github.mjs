#!/usr/bin/env bun

import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { appendLines, openDb, stateDirFor } from "./run-db.mjs"

const DAY_MS = 24 * 3600 * 1000
const CODEX_LOGINS = new Set(["chatgpt-codex-connector[bot]", "chatgpt-codex-connector"])

export const parseCodexSeverity = (body) => {
	const text = String(body ?? "")
	const badge = text.match(/!\[(P[012])\s+Badge\]/i) ?? text.match(/\b(P[012])\b/)
	return badge ? badge[1].toUpperCase() : null
}

const ticketFromBranch = (branch) => {
	const m = String(branch ?? "").match(/(?:^|[/_-])(\d{3,6})(?:[_-]|$)/)
	return m ? Number(m[1]) : null
}

export const detectGithubRepo = (cwd = process.cwd()) => {
	const r = spawnSync("git", ["-C", cwd, "remote", "get-url", "origin"], { encoding: "utf8" })
	if (r.status !== 0) return null
	const remote = r.stdout.trim()
	const m = remote.match(/^(?:git@github\.com:|(?:https|ssh):\/\/(?:[^/@]+@)?github\.com\/)([^/]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/)
	return m ? `${m[1]}/${m[2]}` : null
}

export const buildGithubEvents = ({ repoName, mergedPrs, codexComments, existingKeys = new Set() }) => {
	const events = []
	const branchByPr = new Map()

	for (const pr of mergedPrs) {
		const num = pr?.number
		const branch = pr?.head?.ref
		const ts = pr?.merged_at
		if (!num || !branch || !ts) continue
		branchByPr.set(num, branch)
		const reason = `pr:${num}`
		const key = `pr_merged|${repoName}|${branch}|${reason}`
		if (existingKeys.has(key)) continue
		existingKeys.add(key)
		events.push({
			kind: "pr_merged",
			ts,
			repo: repoName,
			branch,
			sha: pr.head?.sha ?? null,
			ticket: ticketFromBranch(branch),
			reason,
		})
	}

	for (const c of codexComments) {
		const login = String(c?.user?.login ?? "").toLowerCase()
		if (!CODEX_LOGINS.has(login)) continue
		const severity = parseCodexSeverity(c.body)
		if (!severity) continue
		const prNum = Number(String(c.pull_request_url ?? "").split("/").at(-1))
		const branch = c.branch ?? branchByPr.get(prNum)
		if (!branch || !c.created_at) continue
		const reason = `gh:${c.id}`
		const key = `codex_finding|${repoName}|${branch}|${reason}`
		if (existingKeys.has(key)) continue
		existingKeys.add(key)
		events.push({
			kind: "codex_finding",
			ts: c.created_at,
			repo: repoName,
			branch,
			sha: c.original_commit_id ?? c.commit_id ?? null,
			ticket: ticketFromBranch(branch),
			severity,
			reason,
		})
	}

	return events
}

const ghJson = (endpoint) => {
	const r = spawnSync("gh", ["api", endpoint], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 })
	if (r.status !== 0) throw new Error(r.stderr.trim() || `gh api ${endpoint} failed`)
	return JSON.parse(r.stdout)
}

const fetchRecentMergedPrs = (fullRepo, cutoffMs, maxPages = 8) => {
	const out = []
	for (let page = 1; page <= maxPages; page++) {
		const batch = ghJson(`repos/${fullRepo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`)
		if (!Array.isArray(batch) || !batch.length) break
		let reachedOld = false
		for (const pr of batch) {
			const updatedMs = Date.parse(pr.updated_at ?? "")
			if (Number.isFinite(updatedMs) && updatedMs < cutoffMs) {
				reachedOld = true
				break
			}
			const mergedMs = Date.parse(pr.merged_at ?? "")
			if (Number.isFinite(mergedMs) && mergedMs >= cutoffMs) out.push(pr)
		}
		if (reachedOld || batch.length < 100) break
	}
	return out
}

const fetchRecentCodexComments = (fullRepo, cutoffMs, maxPages = 6) => {
	const out = []
	for (let page = 1; page <= maxPages; page++) {
		const batch = ghJson(`repos/${fullRepo}/pulls/comments?sort=created&direction=desc&per_page=100&page=${page}`)
		if (!Array.isArray(batch) || !batch.length) break
		let reachedOld = false
		for (const c of batch) {
			const createdMs = Date.parse(c.created_at ?? "")
			if (Number.isFinite(createdMs) && createdMs < cutoffMs) {
				reachedOld = true
				break
			}
			if (CODEX_LOGINS.has(String(c?.user?.login ?? "").toLowerCase())) out.push(c)
		}
		if (reachedOld || batch.length < 100) break
	}
	return out
}

export const loadExistingKeys = (stateDir, repoName) => {
	const db = openDb(stateDir)
	try {
		const rows = db
			.query("SELECT kind, repo, branch, reason FROM branch_events WHERE repo = ? AND kind IN ('pr_merged', 'codex_finding') AND reason IS NOT NULL")
			.all(repoName)
		return new Set(rows.map((r) => `${r.kind}|${r.repo}|${r.branch}|${r.reason}`))
	} finally {
		db.close()
	}
}

export const syncGithub = ({ stateDir, fullRepo, days = 14, minIntervalSec = 0, now = Date.now(), fetchPrs = fetchRecentMergedPrs, fetchComments = fetchRecentCodexComments }) => {
	const repoName = fullRepo.split("/")[1]
	const stampPath = join(stateDir, `.github-sync-${repoName}.ts`)
	if (minIntervalSec > 0 && existsSync(stampPath)) {
		const last = Number(readFileSync(stampPath, "utf8").trim())
		if (Number.isFinite(last) && now - last < minIntervalSec * 1000) {
			return { skipped: true, merged: 0, findings: 0 }
		}
	}
	const cutoffMs = now - days * DAY_MS
	const mergedPrs = fetchPrs(fullRepo, cutoffMs)
	const codexComments = fetchComments(fullRepo, cutoffMs)
	const existingKeys = loadExistingKeys(stateDir, repoName)
	const events = buildGithubEvents({ repoName, mergedPrs, codexComments, existingKeys })
	if (events.length) {
		appendLines(stateDir, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`)
	}
	mkdirSync(stateDir, { recursive: true })
	writeFileSync(stampPath, `${now}\n`)
	return {
		skipped: false,
		merged: events.filter((e) => e.kind === "pr_merged").length,
		findings: events.filter((e) => e.kind === "codex_finding").length,
	}
}

if (import.meta.main) {
	let fullRepo = ""
	let days = 14
	let minIntervalSec = 0
	for (let i = 2; i < process.argv.length; i++) {
		const arg = process.argv[i]
		if (arg === "--help") {
			console.log("usage: sync-github.mjs [--repo <owner/repo>] [--days <n>] [--min-interval <sec>]")
			process.exit(0)
		} else if (arg === "--repo") fullRepo = process.argv[++i] ?? ""
		else if (arg === "--days") days = Number(process.argv[++i] ?? 14)
		else if (arg === "--min-interval") minIntervalSec = Number(process.argv[++i] ?? 0)
		else {
			console.error(`unknown arg: ${arg}`)
			process.exit(2)
		}
	}
	if (!fullRepo) fullRepo = detectGithubRepo() ?? ""
	if (!fullRepo || !fullRepo.includes("/")) {
		console.error("sync-github: pass --repo <owner/repo> or run inside a GitHub repo")
		process.exit(1)
	}
	const stateDir = stateDirFor()
	const result = syncGithub({ stateDir, fullRepo, days, minIntervalSec })
	console.log(JSON.stringify({ repo: fullRepo, days, ...result }))
}
