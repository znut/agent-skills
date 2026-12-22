#!/usr/bin/env node
// Extract lossless PO <-> PM dialogue from a Claude Code session JSONL
// (survives mid-day compactions) for writing notes/<role>.md in the repo's state directory at wrap.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { agentStateDir } from "./lib/config.mjs"

const NOISE_PREFIXES = [
	"The fyi plugin sent a message",
	"Another Claude session sent a message",
	"<task-notification>",
	"This session is being continued",
	"Base directory for this skill:",
	"Tool loaded.",
	"<local-command-",
	"<command-name>",
	"<command-message>",
]

function isNoise(text) {
	const t = text.trim()
	if (!t) return true
	if (NOISE_PREFIXES.some((p) => t.startsWith(p))) return true
	if (/^<system-reminder\b/.test(t)) return true
	const head = t.slice(0, 180)
	if (
		head.includes("The fyi plugin sent a message") ||
		head.includes("Another Claude session sent a message") ||
		head.includes("<task-notification>")
	) return true
	if (/^\[Image:[^\]]*\]$/.test(t)) return true
	return false
}

function cleanUserText(text) {
	// A request typed after a slash command, such as `/pm-v2 <request>`.
	const args = /^<command-(?:name|message)>[\s\S]*?<command-args>([\s\S]*?)<\/command-args>/.exec(text)
	return (args ? args[1] : text)
		.replace(/^The user sent a new message while you were working:\s*\n/, "")
		.replace(/\n\nThis is how Claude Code surfaces messages the user sends mid-turn[\s\S]*$/, "")
		.trim()
}

function cap(text, max) {
	const clean = text.replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim()
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function extractText(content) {
	if (typeof content === "string") return [content]
	if (!Array.isArray(content)) return []
	return content
		.filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
}

export function extractDigest(jsonlPath, { hours = 24, now = Date.now(), maxReplyChars = 600, maxUserChars = 800 } = {}) {
	const cutoff = now - hours * 3600_000
	const raw = readFileSync(jsonlPath, "utf8")
	const turns = []
	const seen = new Set()
	let current = null
	let lastTs = Number.NaN

	for (const line of raw.split("\n")) {
		if (!line) continue
		let obj
		try {
			obj = JSON.parse(line)
		} catch {
			continue
		}
		const parsedTs = obj.timestamp ? Date.parse(obj.timestamp) : Number.NaN
		if (Number.isFinite(parsedTs)) lastTs = parsedTs
		const ts = Number.isFinite(parsedTs) ? parsedTs : lastTs
		if (!Number.isFinite(ts) || ts < cutoff) continue
		const msg = obj.message
		if (!msg || typeof msg !== "object") continue
		const texts = extractText(msg.content)
		if (msg.role === "user") {
			const poTexts = texts.map((t) => cleanUserText(t.trim())).filter((t) => !isNoise(t))
				// Saved API requests repeat messages that already have their own row.
				.filter((t) => !obj.type || obj.type === "user" || !seen.has(t))
			if (!poTexts.length) continue
			for (const t of poTexts) seen.add(t)
			if (current) turns.push(current)
			current = {
				ts: new Date(ts).toISOString().slice(0, 16).replace("T", " ") + "Z",
				user: cap(poTexts.join("\n"), maxUserChars),
				reply: "",
			}
		} else if (msg.role === "assistant" && current) {
			const assistantTexts = texts.map((t) => t.trim()).filter(Boolean)
			if (assistantTexts.length) {
				// Keep the latest prose reply for this PO turn (supersedes intermediate thinking/narration).
				current.reply = cap(assistantTexts.join("\n"), maxReplyChars)
			}
		}
	}
	if (current) turns.push(current)
	return turns
}

export function resolveSessionFile({ file, sessionId, cwd = process.cwd(), projectsRoot = join(homedir(), ".claude", "projects") } = {}) {
	if (file) return resolve(file)
	const slug = resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-") // the way Claude Code names the folder
	const dir = join(projectsRoot, slug)
	if (!existsSync(dir)) return null
	if (sessionId) {
		const exact = join(dir, `${sessionId}.jsonl`)
		if (existsSync(exact)) return exact
	}
	const candidates = readdirSync(dir)
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => {
			const full = join(dir, name)
			return { full, mtime: statSync(full).mtimeMs }
		})
		.sort((a, b) => b.mtime - a.mtime)
	return candidates[0]?.full ?? null
}

function parseArgs(argv) {
	const opts = { hours: 24, file: "", sessionId: process.env.CLAUDE_CODE_SESSION_ID || "", role: "" }
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]
		if (a === "--file" && argv[i + 1]) opts.file = argv[++i]
		else if (a === "--session" && argv[i + 1]) opts.sessionId = argv[++i]
		else if (a === "--hours" && argv[i + 1]) opts.hours = Number(argv[++i]) || 24
		else if (a === "--role" && argv[i + 1]) opts.role = argv[++i]
		else if (a === "-h" || a === "--help") {
			console.log("usage: pm-wrap-digest.mjs [--hours 24] [--session <id>] [--file <jsonl>] [--role <role>]")
			process.exit(0)
		}
	}
	return opts
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("pm-wrap-digest.mjs")) {
	const opts = parseArgs(process.argv.slice(2))
	const jsonl = resolveSessionFile({ file: opts.file, sessionId: opts.sessionId })
	if (!jsonl) {
		console.error("pm-wrap-digest: no Claude session transcript found (pass --file or --session)")
		process.exit(1)
	}
	const turns = extractDigest(jsonl, { hours: opts.hours })
	console.log(`# Wrap digest (${turns.length} PO turns, last ${opts.hours}h)`)
	console.log(`source: ${jsonl}`)
	const state = opts.role && agentStateDir()
	if (state) console.log(`target: ${join(state, "notes", `${opts.role}.md`)}`)
	console.log("")
	for (const t of turns) {
		console.log(`### [${t.ts}] PO`)
		console.log(t.user)
		if (t.reply) {
			console.log(`**PM:** ${t.reply}`)
		}
		console.log("")
	}
}
