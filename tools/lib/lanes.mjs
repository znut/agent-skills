import { execFileSync } from "node:child_process"
import { configForState } from "./config.mjs"

export function repoLanes(state, repo, cwd = process.cwd()) {
	// Resolve origin locally without accessing GitHub.
	if (!repo) {
		try {
			const origin = execFileSync("git", ["config", "--get", "remote.origin.url"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
			repo = /^(?:https:\/\/|ssh:\/\/git@|git@)github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(origin.trim())?.[1]
		} catch {}
	}
	let lanes
	try {
		lanes = configForState(state, repo)?.lanes
	} catch (error) {
		if (error.code !== "ENOENT") throw error
	}
	return lanes && typeof lanes === "object" && !Array.isArray(lanes) ? lanes : null
}

// boot-report calls this from the session checkout.
if (import.meta.main) {
	console.log(JSON.stringify(repoLanes(process.argv[2])))
}
