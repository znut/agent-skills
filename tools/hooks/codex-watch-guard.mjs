import { execFileSync } from "node:child_process"
import { readFileSync, readdirSync } from "node:fs"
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
	const lock = join(runtime, "codex-watch", `${sessionId}.lock`)
	let owners
	try {
		owners = readdirSync(lock)
	} catch (error) {
		if (error.code === "ENOENT") return { role, missing: "Task monitor lock is absent" }
		throw error
	}
	if (owners.length !== 1 || !/^owner-[1-9][0-9]*$/.test(owners[0]))
		throw new Error("Task monitor lock is incomplete; inspect it before rearming")
	const monitorPid = Number(owners[0].slice(6))
	const children = JSON.parse(readFileSync(join(lock, owners[0]), "utf8"))
	if (Object.entries(children).some(([key, pid]) =>
		!["watchPid", "mcpPid"].includes(key) || !Number.isSafeInteger(pid) || pid < 1))
		throw new Error("Invalid monitor child record")
	let table
	try {
		table = run("ps", [
			"-ww", "-o", "pid=,ppid=,stat=,command=", "-p", [monitorPid, ...Object.values(children)].join(","),
		], cwd)
	} catch (error) {
		if (error.status === 1 && !error.stdout?.toString().trim() && !error.stderr?.toString().trim()) table = ""
		else throw new Error(`Process inspection failed: ${error.stderr?.toString().trim() || error.message}`)
	}
	const processes = new Map((table ? table.split("\n") : []).map((line) => {
		const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/)
		if (!match) throw new Error("Process table could not be parsed")
		return [Number(match[1]), { parent: Number(match[2]), state: match[3], command: match[4] }]
	}))
	const live = (pid) => {
		const entry = processes.get(pid)
		return entry && !/[ZX]/.test(entry.state) ? entry : undefined
	}
	const monitor = live(monitorPid)
	if (!monitor) return { role, missing: "Task monitor process is dead" }
	const invocation = monitor.command.match(
		/^(?:.+\/(?:node|bun)|node|bun) (?:\.codex\/watch-lane\.mjs|\/.+\/(?:codex-watch-lane(?:\.mjs)?|\.codex\/watch-lane\.mjs)) (pm-[a-z0-9]+-[a-z0-9]+) ((?:[1-9][0-9]* )*)--mcp-server (\/.+)$/,
	)
	if (!invocation || invocation[1] !== role)
		throw new Error("Monitor invocation is not canonical (wrong role, probe or ambiguous arguments)")
	const server = invocation[3]
	const watch = live(children.watchPid)
	const mcp = live(children.mcpPid)
	if (watch) {
		const invocation = watch.command.match(
			/^(?:.+\/)?bash (?:scripts\/watch-lane\.sh|\/.+\/tools\/watch\/watch-lane\.sh) (pm-[a-z0-9]+-[a-z0-9]+)(?: [1-9][0-9]*)*$/,
		)
		if (watch.parent !== monitorPid || !invocation || invocation[1] !== role)
			throw new Error("Recorded watch child does not belong to this monitor")
		return
	}
	if (mcp) {
		const invocation = mcp.command.match(/^(?:.+\/(?:node|bun)|node|bun) (\/.+)$/)
		if (mcp.parent === monitorPid && invocation?.[1] === server) return
		throw new Error("Recorded delivery child does not belong to this monitor")
	}
	if (children.watchPid || children.mcpPid)
		return { role, missing: "Task monitor's recorded waiting and delivery children are dead" }
	throw new Error("Monitor has no recorded waiting or delivery child; inspect before rearming")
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
		reason: `${diagnostic} Inspect the local monitor state once. Restore this task's canonical monitor using the shared Codex watcher command only if safe. Never kill a peer, bypass a permission denial, or loop. If repair fails, report the diagnostic and stop; this is the single repair continuation.`,
	} : { systemMessage: `${diagnostic} No further repair continuation requested.` }))
}
