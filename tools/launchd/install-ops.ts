#!/usr/bin/env bun
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { agentSetting, agentStateDir, agentToolsHome } from "../lib/config.mjs"
import { isRole } from "../ops/mailroom-session"

const DEFAULT_ROLES = ["pm-cc-product", "pm-cc-platform"]
const argv = process.argv.slice(2)
const apply = argv.includes("--apply")
const [job, ...roleArgs] = argv.filter((arg) => arg !== "--apply")
if (
	!["daily-summary", "mailroom-session"].includes(job) ||
	(job === "daily-summary" && roleArgs.length) ||
	!roleArgs.every(isRole)
) {
	console.error("Usage: bun tools/launchd/install-ops.ts daily-summary|mailroom-session [pm-<harness>-<lane>...] [--apply]")
	console.error("  AGENT_LAUNCH_AGENTS_DIR overrides the plist destination (~/Library/LaunchAgents).")
	process.exit(2)
}
const prefix = agentSetting("AGENT_LAUNCHD_PREFIX") || "com.agent-tools"
const state = agentStateDir()
const root = agentSetting("AGENT_DAILY_REPO_DIR") ?? process.cwd()
const agentHome = agentToolsHome()
if (!state || ![state, root, agentHome].every(isAbsolute) || !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(prefix)) {
	console.error("install-ops: configure an absolute state_dir, checkout and agent-tools path, and a valid launchd label prefix")
	process.exit(2)
}
if (job === "daily-summary" && spawnSync("git", ["-C", root, "rev-parse", "--is-inside-work-tree"]).status !== 0) {
	console.error("install-ops: run from the checkout for the daily summary, or set AGENT_DAILY_REPO_DIR")
	process.exit(2)
}

const template = readFileSync(join(import.meta.dir, `${job}.plist.template`), "utf8")
const bun = process.execPath
const values: Record<string, string> = {
	AGENT_TOOLS_HOME: agentHome,
	BUN: bun,
	LABEL_PREFIX: prefix,
	OPS_DIR: join(import.meta.dir, "../ops"),
	PATH: [dirname(bun), join(homedir(), ".local/bin"), process.env.PATH, "/usr/bin:/bin:/usr/sbin:/sbin"].filter(Boolean).join(":"),
	REPO_ROOT: job === "daily-summary" ? root : join(import.meta.dir, "../ops"),
	STATE_DIR: state,
}
const agents = agentSetting("AGENT_LAUNCH_AGENTS_DIR") ?? join(homedir(), "Library/LaunchAgents")
const keychain = agentSetting("AGENT_MAILROOM_KEYCHAIN_SERVICE") || "agent-tools-mailroom-session"
const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"

for (const role of job === "daily-summary" ? [""] : roleArgs.length ? roleArgs : DEFAULT_ROLES) {
	const label = [prefix, job, role].filter(Boolean).join(".")
	const dest = join(agents, `${label}.plist`)
	const plist = template.replace(/__([A-Z_]+)__/g, (_, name) => xml(name === "ROLE" ? role : values[name]))
	if (!apply) {
		console.log(plist)
		continue
	}
	if (role && spawnSync("/usr/bin/security", ["find-generic-password", "-s", keychain, "-a", role], { stdio: "ignore" }).status !== 0) {
		console.log(`Skipped ${role}: no accessible keychain login`)
		continue
	}
	const lint = spawnSync("plutil", ["-lint", "-"], { input: plist, encoding: "utf8" })
	if (lint.status !== 0) {
		console.error(lint.stdout || lint.stderr || "install-ops: plutil failed")
		process.exit(1)
	}
	mkdirSync(agents, { recursive: true })
	mkdirSync(state, { recursive: true })
	writeFileSync(dest, plist)
	console.log(`launchctl bootout "gui/$(id -u)/${label}" 2>/dev/null || true`)
	console.log(`launchctl bootstrap "gui/$(id -u)" ${quote(dest)}`)
}
