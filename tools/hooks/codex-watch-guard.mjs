import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"

const stateScript = fileURLToPath(new URL("../worker-draw/state-dir.sh", import.meta.url))

const ROLE_MARKER_DIR = process.env.AGENT_CODEX_ROLE_MARKER_DIR ?? "/tmp/codex-session-roles"
const ROLE_PATTERN = /^pm-[a-z0-9]+-[a-z0-9]+$/

function run(command, args, cwd) {
	return execFileSync(command, args, {
		cwd,
		encoding: "utf8",
		timeout: 3000,
		stdio: ["ignore", "pipe", "pipe"],
	}).trim()
}

function inspect(input) {
	if (input.hook_event_name !== "Stop") return
	const { cwd: inputCwd, session_id: sessionId } = input
	if (!isAbsolute(inputCwd ?? "") || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(sessionId ?? ""))
		throw new Error("Invalid Stop cwd or session_id")

	let role
	try {
		role = readFileSync(join(ROLE_MARKER_DIR, sessionId), "utf8").trim()
	} catch (error) {
		if (error.code === "ENOENT") return
		throw error
	}
	if (!ROLE_PATTERN.test(role)) return
	const cwd = run("git", ["rev-parse", "--show-toplevel"], inputCwd)
	let policy = ""
	try {
		policy = readFileSync(join(cwd, ".agent/orchestrate.md"), "utf8")
	} catch (error) {
		if (error.code !== "ENOENT") throw error
	}
	if (/^[\t ]*-[\t ]*watch_guard:[\t ]*off(?:[\t ]|$)/m.test(policy)) return
	const runtime = run("bash", ["-c", 'source "$1" && printf "%s" "$AGENT_RUNTIME_DIR"', "codex-watch-guard", stateScript], cwd)
	if (!isAbsolute(runtime)) throw new Error("Runtime path is not absolute")
	const lock = join(runtime, "codex-watch", `${sessionId}.pid`)
	let pid
	try {
		pid = readFileSync(lock, "utf8").trim()
	} catch (error) {
		if (error.code === "ENOENT") return { role, missing: "Task monitor lock is absent" }
		throw error
	}
	if (!/^[1-9][0-9]*$/.test(pid)) throw new Error("Invalid reader pid")
	let command
	try {
		command = run("ps", ["-ww", "-o", "command=", "-p", pid], cwd)
	} catch (error) {
		if (error.status === 1) return { role, missing: "Task reader is dead" }
		throw error
	}
	if (!command.includes(`/tools/watch/reader.ts ${role} --mcp-server /`))
		return { role, missing: "No matching role reader" }
}

let input
let result
try {
	if (process.argv.length !== 2) throw new Error("Usage: bun codex-watch-guard.mjs < Stop-input.json")
	input = JSON.parse(readFileSync(0, "utf8"))
	const failure = inspect(input)
	if (failure) {
		result = `Missing monitor: ${failure.missing} for ${failure.role}.`
	}
} catch (error) {
	result = `Coverage unverified: ${error.message}. Do not treat this as proof that the monitor is missing.`
}
if (!result) console.log("{}")
else {
	const diagnostic = `Codex watch guard: ${result}`
	console.error(diagnostic)
	console.log(JSON.stringify(input?.stop_hook_active === false ? {
		decision: "block",
		reason: `${diagnostic} Inspect the local monitor state once. Restore this task's canonical monitor using watch-lane with --mcp-server only if safe. Never kill a peer, bypass a permission denial, or loop. If repair fails, report the diagnostic and stop; this is the single repair continuation.`,
	} : { systemMessage: `${diagnostic} No further repair continuation requested.` }))
}
