import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const tools = join(import.meta.dir, "..")

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "agent-hooks-"))
	const repo = join(root, "checkout")
	const home = join(root, "home")
	const machine = join(root, "agent-tools")
	const state = join(root, "state")
	const runtime = join(root, "runtime")
	const bin = join(root, "bin")
	for (const directory of [repo, home, machine, bin]) mkdirSync(directory)
	const env: NodeJS.ProcessEnv = {
		...process.env, HOME: home, AGENT_TOOLS_HOME: machine, AGENT_STATE_DIR: "", AGENT_RUNTIME_DIR: runtime,
		CODEX_HOME: join(home, ".codex"), PI_CODING_AGENT_DIR: join(home, ".pi/agent"),
		AGENT_OWNER_SESSION: "", AGENT_DAILY_POST_TO_LARK: "", BIN_DIR: bin,
		AGENT_DAILY_REPO_DIR: repo, AGENT_DAILY_OUTPUT_DIR: "", AGENT_MAILROOM_ISSUER: "",
		AGENT_LAUNCHD_PREFIX: "", AGENT_LAUNCH_AGENTS_DIR: "", AGENT_WATCH_LANE_CURSOR_DIR: "",
		AGENT_WATCH_LANE_CC_PLUGIN: "",
		CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", PI_SESSION_ID: "",
		PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`,
	}
	writeFileSync(join(machine, "agent.env"), `state_dir=${state}\nAGENT_DAILY_SCREENSHOT_HOST=example.test\n`)
	const run = (cmd: string[], input = "", cwd = repo) =>
		spawnSync(cmd[0], cmd.slice(1), { cwd, env, encoding: "utf8", input, timeout: 8000 })
	const git = (...args: string[]) => {
		const result = run(["git", ...args])
		if (result.status !== 0) throw new Error(result.stderr)
		return result.stdout.trim()
	}
	const fake = (name: string, body: string) =>
		writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
	const completeWorker = (task: string, provider: string, status: string, exitCode: number) => {
		const record = join(runtime, "run-records", task)
		mkdirSync(record, { recursive: true })
		writeFileSync(join(record, "lane"), "platform\n")
		writeFileSync(join(record, "agent"), "worker\n")
		writeFileSync(join(record, "provider"), provider + "\n")
		if (provider === "claude") writeFileSync(join(record, "native"), "{}")
		writeFileSync(join(record, "last-message"), `status: ${status}\n`)
		writeFileSync(join(record, "exit-code"), String(exitCode))
		writeFileSync(join(record, "done"), "")
	}
	git("init", "-b", "main")
	git("-c", "user.name=Fixture", "-c", "user.email=test@example.test", "commit", "--allow-empty", "--no-gpg-sign", "-m", "base")
	return { root, repo, home, machine, state, runtime, bin, env, run, git, fake, completeWorker }
}

test("user installer previews and merges harness settings, preserves existing keys, and installs a working guard", () => {
	const w = fixture()
	try {
		const claudeFile = join(w.home, ".claude/settings.json")
		const codexFile = join(w.home, ".codex/hooks.json")
		const piFile = join(w.home, ".pi/agent/settings.json")
		const claude = {
			hooks: {
				PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "unrelated-private-command" }] }],
				Stop: [{ hooks: [
					{ type: "command", command: `bash '${join(tools, "hooks/watch-guard.sh")}'` },
					{ type: "command", command: `bun --config=/dev/null --no-env-file '${join(tools, "hooks/codex-watch-guard.mjs")}'` },
					{ type: "command", command: "unrelated-private-stop-command" },
				] }],
			},
			pluginConfigs: { custom: { token: "private-value" } },
		}
		for (const [path, settings] of [
			[claudeFile, claude], [codexFile, { hooks: {}, description: "untouched" }],
			[piFile, { extensions: ["existing-extension"], defaultModel: "current" }],
		] as const) {
			mkdirSync(dirname(path), { recursive: true })
			writeFileSync(path, JSON.stringify(settings))
		}
		const install = [process.execPath, join(tools, "hooks/install.ts")]
		const preview = w.run(install)
		expect(preview.status).toBe(0)
		expect(preview.stdout).toContain("worker-bg-guard")
		expect(preview.stdout).not.toContain("private-value")
		expect(preview.stdout).not.toContain("unrelated-private-command")
		expect(preview.stdout).not.toContain("unrelated-private-stop-command")
		expect(readFileSync(claudeFile, "utf8")).toBe(JSON.stringify(claude))
		expect(w.run([...install, "--apply"]).status).toBe(0)
		expect(w.run([...install, "--apply"]).stdout).toBe("")
		const merged = JSON.parse(readFileSync(claudeFile, "utf8"))
		expect(merged.pluginConfigs).toEqual(claude.pluginConfigs)
		expect(merged.hooks.PreToolUse[0]).toEqual(claude.hooks.PreToolUse[0])
		expect(merged.hooks.Stop).toEqual([{ hooks: [claude.hooks.Stop[0].hooks[2]] }])
		expect(JSON.parse(readFileSync(codexFile, "utf8"))).toMatchObject({ description: "untouched", hooks: { Stop: expect.any(Array) } })
		expect(JSON.parse(readFileSync(piFile, "utf8"))).toMatchObject({
			defaultModel: "current", extensions: ["existing-extension", expect.stringContaining("pr-watch/index.ts")],
		})
		const worktree = join(w.root, "linked")
		w.git("worktree", "add", "--detach", worktree)
		const commands = merged.hooks.PreToolUse.flatMap(group => group.hooks)
		writeFileSync(join(worktree, "bunfig.toml"), 'preload = ["./preload.ts"]\n')
		const preloadMarker = join(w.root, "preloaded")
		writeFileSync(join(worktree, "preload.ts"), `await Bun.write(${JSON.stringify(preloadMarker)}, "ran")\n`)
		const invoke = (guard: string, command: string, cwd: string) =>
			w.run(["bash", "-c", commands.find(hook => hook.statusMessage === guard).command], JSON.stringify({
				cwd, tool_input: { command, run_in_background: true },
			}), cwd)
		expect(invoke("worker-bg-guard", "bun test", w.repo).status).toBe(0)
		expect(invoke("worker-bg-guard", "bun test", worktree).status).toBe(2)
		expect(invoke("worker-bg-guard", "watch-lane pm-cc-platform 21", worktree).status).toBe(0)
		expect(existsSync(preloadMarker)).toBe(false)
		expect(invoke("monitor-loop-guard", "while true; do watch-lane pm-cc-platform; done", w.repo).status).toBe(2)
		expect(invoke("force-push-guard", "git push --force origin main", w.repo).status).toBe(2)
		expect(invoke("force-push-guard", "git push --force-with-lease origin main", w.repo).status).toBe(0)
		w.git("update-ref", "refs/remotes/origin/main", "HEAD")
		w.git("-c", "user.name=Fixture", "-c", "user.email=test@example.test", "commit", "--allow-empty", "--no-gpg-sign", "-m", "local")
		expect(invoke("reset-guard", "git reset --hard origin/main", w.repo).status).toBe(2)
	} finally {
		rmSync(w.root, { recursive: true, force: true })
	}
})

test("installed watch-lane consumes a PR timeline event once and pane commands run from the checkout", () => {
	const w = fixture()
	try {
		w.fake("bgh", 'case "$1" in pr) printf "[]\\n" ;; esac')
		const result = w.run(["bash", join(tools, "launchers/install.sh")])
		expect(result.status).toBe(0)
		w.env.CLAUDE_CODE_SESSION_ID = crypto.randomUUID()
		const roleMarker = join("/tmp/cc-session-roles", w.env.CLAUDE_CODE_SESSION_ID)
		try {
			const boot = w.run([join(w.bin, "boot-report"), "pm-cc-platform"])
			expect(boot.status).toBe(0)
			expect(boot.stdout).toContain("role: pm-cc-platform")
			expect(readFileSync(roleMarker, "utf8")).toBe("pm-cc-platform")
		} finally {
			rmSync(roleMarker, { force: true })
			w.env.CLAUDE_CODE_SESSION_ID = ""
		}
		expect(w.run([join(w.bin, "with-heavy-slot"), "sh", "-c", "exit 3"]).status).toBe(3)
		writeFileSync(join(w.repo, "example.ts"), "\0")
		w.git("add", "example.ts")
		w.git("-c", "user.name=Fixture", "-c", "user.email=test@example.test", "commit", "--no-gpg-sign", "-m", "binary")
		expect(w.run([join(w.bin, "binary-source-guard"), "HEAD~1", "HEAD"]).status).toBe(2)
		const events = join(w.state, "gh-status/events")
		const cursors = join(w.state, "watch-lane-cursors/pm-cc-platform")
		for (const dir of [events, cursors, join(w.state, "session-bus/pm-cc-platform-inbox")]) mkdirSync(dir, { recursive: true })
		writeFileSync(join(cursors, ".initialized"), "1\n")
		writeFileSync(join(cursors, "pr-21"), "0\n")
		writeFileSync(join(events, "pr-21.log"), JSON.stringify({ type: "checks-failure", actor: "fixture" }) + "\n")
		const run = w.run([join(w.bin, "watch-lane"), "pm-cc-platform", "21"])
		expect(run.status).toBe(0)
		expect(run.stdout).toContain("activity:21")
		expect(readFileSync(join(cursors, "pr-21"), "utf8")).toBe("1\n")
		for (const pane of ["agent-draw-pane", "agent-runs-pane"]) {
			const result = w.run([join(w.bin, pane)])
			expect(result.stderr).toBe("")
			expect(result.status).toBe(0)
			const output = JSON.parse(result.stdout)
			expect(output.tabs.length).toBeGreaterThan(0)
		}
	} finally {
		rmSync(w.root, { recursive: true, force: true })
	}
})

test("watch-lane delivers activity and merges only to the role or an explicit PR watch", () => {
	const w = fixture()
	try {
		w.env.AGENT_WATCH_LANE_MAX_WAIT = "1"
		w.fake("bgh", `case "$1 $2" in
			"pr list") printf '%s\\n' '[{"number":21,"labels":[{"name":"lane:platform"},{"name":"role:pm-cc-platform"}]}]' ;;
			"api --paginate") printf '%s\\n' '[{"number":22,"pull_request":{"merged_at":"now"},"labels":[{"name":"role:pm-cc-platform"}]}]' ;;
		esac`)
		const events = join(w.state, "gh-status/events")
		mkdirSync(events, { recursive: true })
		for (const role of ["pm-cc-platform", "pm-pi-platform"]) {
			mkdirSync(join(w.state, "session-bus", `${role}-inbox`), { recursive: true })
			const cursors = join(w.state, "watch-lane-cursors", role)
			mkdirSync(cursors, { recursive: true })
			writeFileSync(join(cursors, ".initialized"), "1\n")
			const watch = join(w.state, "gh-status/watch")
			mkdirSync(join(watch, "merged-seen"), { recursive: true })
			writeFileSync(join(watch, "merged-seen", `${role}.baseline`), "")
			writeFileSync(join(watch, `${role}.labels`), "open:21\nmerged:22\n")
		}

		writeFileSync(join(events, "pr-21.log"), '{"type":"commented","actor":"fixture","body":"owner event"}\n')
		const watch = (role: string, ...prs: string[]) =>
			w.run(["bash", join(tools, "watch/watch-lane.sh"), role, ...prs])
		expect(watch("pm-cc-platform").stdout).toContain("activity:21")
		expect(watch("pm-pi-platform").stdout).toContain("timeout:")
		expect(watch("pm-pi-platform", "21").stdout).toContain("activity:21")
		writeFileSync(join(events, "pr-22.merged"), "")
		expect(watch("pm-cc-platform").stdout).toContain("merged:22")
		expect(watch("pm-pi-platform").stdout).toContain("timeout:")
		expect(watch("pm-pi-platform", "22").stdout).toContain("merged:22")
	} finally {
		rmSync(w.root, { recursive: true, force: true })
	}
})

test("Claude lane watcher fires once per child completion and skips native Claude records", () => {
	const w = fixture()
	try {
		w.fake("bgh", 'case "$1" in pr) printf "[]\\n" ;; esac')
		w.env.AGENT_WATCH_LANE_MAX_WAIT = "1"
		w.env.AGENT_WATCH_LANE_CC_PLUGIN = "1"
		const cursors = join(w.state, "watch-lane-cursors/pm-cc-platform")
		for (const dir of [cursors, join(w.state, "gh-status/events"), join(w.state, "session-bus/pm-cc-platform-inbox")]) {
			mkdirSync(dir, { recursive: true })
		}
		const baseline = join(cursors, "worker-baseline")
		writeFileSync(baseline, "")
		expect(w.run(["touch", "-t", "200001010000", baseline]).status).toBe(0)
		w.completeWorker("native-worker", "claude", "pass", 0)
		const watch = () => w.run(["bash", join(tools, "watch/watch-lane.sh"), "pm-cc-platform"])
		for (const [provider, status, exitCode, expected] of [
			["openai", "pass", 0, "done"],
			["antigravity", "blocked", 0, "blocked"],
			["openai", "awaiting_external", 0, "awaiting_external"],
			["antigravity", "review_pending", 0, "review_pending"],
			["openai", "pass", 1, "stopped"],
		] as const) {
			const task = "worker-" + expected.replace("_", "-")
			w.completeWorker(task, provider, status, exitCode)
			const run = watch()
			expect(run.status).toBe(0)
			expect(run.stdout.trim()).toBe(`worker:${task} ${expected}`)
		}
		expect(watch().stdout).toStartWith("timeout:")
	} finally {
		rmSync(w.root, { recursive: true, force: true })
	}
})

test("Codex watcher delivers through MCP and the Stop hook checks the role marker", () => {
	const w = fixture()
	try {
		w.fake("bgh", 'case "$1" in pr) printf "[]\\n" ;; esac')
		expect(w.run(["bash", join(tools, "launchers/install.sh")]).status).toBe(0)
		const thread = "0975a38c-a332-424d-8f94-71290da4480b"
		const marker = join(w.root, "roles")
		mkdirSync(marker)
		w.env.AGENT_CODEX_ROLE_MARKER_DIR = marker
		w.env.CODEX_THREAD_ID = thread
		w.env.CODEX_MCP_NODE_PATH = process.execPath
		w.env.CODEX_APP_TOOLS_PIPE_PATH = join(w.root, "fake.sock")
		const guard = [process.execPath, join(tools, "hooks/codex-watch-guard.mjs")]
		const stop = (active: boolean) => w.run(guard, JSON.stringify({
			hook_event_name: "Stop", cwd: w.repo, session_id: thread, stop_hook_active: active,
		}))
		expect(JSON.parse(stop(false).stdout)).toEqual({})
		writeFileSync(join(marker, thread), "pm-cc-platform")
		expect(JSON.parse(stop(false).stdout)).toMatchObject({ decision: "block" })
		expect(JSON.parse(stop(true).stdout)).toMatchObject({ systemMessage: expect.stringContaining("Missing monitor") })

		const events = join(w.state, "gh-status/events")
		const cursors = join(w.state, "codex-watch", `${thread}.cursors`)
		for (const dir of [events, cursors, join(w.state, "session-bus/pm-cc-platform-inbox")]) mkdirSync(dir, { recursive: true })
		writeFileSync(join(cursors, ".initialized"), "1\n")
		writeFileSync(join(cursors, "pr-21"), "0\n")
		writeFileSync(join(events, "pr-21.log"), JSON.stringify({ type: "checks-failure", actor: "fixture" }) + "\n")
		const server = join(w.root, "mcp.mjs")
		writeFileSync(server, `
			import { appendFileSync } from "node:fs"
			import { createInterface } from "node:readline"
			for await (const line of createInterface({ input: process.stdin })) {
				const message = JSON.parse(line)
				if (message.id === undefined) continue
				const result = message.method === "tools/list" ? { tools: [{ name: "send_message_to_thread" }] } : {}
				if (message.method === "tools/call") appendFileSync(${JSON.stringify(join(w.root, "sent"))}, JSON.stringify(message.params) + "\\n")
				console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }))
			}
		`)
		const delivered = w.run([process.execPath, join(w.bin, "codex-watch-lane"), "pm-cc-platform", "21", "--mcp-server", server])
		expect(delivered.stderr).toBe("")
		expect(delivered.status).toBe(0)
		expect(delivered.stdout).toContain("notified=activity:21")
		expect(JSON.parse(readFileSync(join(w.root, "sent"), "utf8")).arguments).toMatchObject({
			threadId: thread, prompt: expect.stringContaining("activity:21"),
		})
		expect(existsSync(join(w.state, "codex-watch", `${thread}.pending.json`))).toBe(false)

		w.env.AGENT_WATCH_LANE_MAX_WAIT = "1"
		w.completeWorker("passing-worker", "openai", "pass", 0)
		const completion = w.run([process.execPath, join(w.bin, "codex-watch-lane"), "pm-cc-platform", "21", "--mcp-server", server])
		expect(completion.status).toBe(0)
		expect(completion.stdout).toContain("notified=worker:passing-worker pass")
		const sent = readFileSync(join(w.root, "sent"), "utf8").trim().split("\n")
		expect(JSON.parse(sent.at(-1)!).arguments.prompt).toContain("worker:passing-worker pass")
	} finally {
		rmSync(w.root, { recursive: true, force: true })
	}
})

test("native hook matches the exact launcher prompt and writes one linked run with the sibling repo", async () => {
	const w = fixture()
	try {
		w.git("remote", "add", "origin", "https://github.com/example/fixture.git")
		w.git("branch", "-m", "feat/21-watch")
		const record = join(w.runtime, "run-records", "task")
		mkdirSync(record, { recursive: true })
		const prompt = `Work on #21, lane platform. Worktree ${w.repo}, detached at origin/main 123; branch feat/21-watch.\n\n`
		writeFileSync(join(record, "native"), JSON.stringify({ agent: "worker-medium", class: "tooling", ticket: 21, worktree: w.repo }))
		writeFileSync(join(record, "owner-session"), "owner\n")
		writeFileSync(join(record, "prompt"), prompt)
		const modelRuns = ["bash", join(tools, "launchers/model-runs.sh")]
		const invokePrompt = (text: string) => w.run([...modelRuns, "native-prompt"], JSON.stringify({
			session_id: "owner", tool_input: { subagent_type: "worker-medium", prompt: text },
		}))
		expect(invokePrompt(prompt.trimEnd()).status).toBe(0)
		mkdirSync(join(w.repo, ".agent"))
		writeFileSync(join(w.repo, ".agent/orchestrate.md"), "Dispatch with `spawn-worker --task NAME`.\n")
		expect(invokePrompt(prompt).status).toBe(0)
		expect(invokePrompt(prompt.trimEnd()).status).toBe(2)
		const transcript = join(w.root, "agent.jsonl")
		writeFileSync(transcript, [
			{ type: "user", message: { content: [{ type: "text", text: prompt }] } },
			{ type: "assistant", message: { id: "msg", model: "fixture", usage: { output_tokens: 8 }, content: "status: pass" } },
		].map(row => JSON.stringify(row)).join("\n") + "\n")
		const stop = JSON.stringify({
			agent_type: "worker-medium", agent_id: "fixture", agent_transcript_path: transcript,
			cwd: w.root, session_id: "owner",
		})
		expect(w.run([...modelRuns, "subagent-stop"], stop, w.root).status).toBe(0)
		for (let i = 0; i < 100 && !existsSync(join(record, "done")); i++) await Bun.sleep(25)
		expect(existsSync(join(record, "done"))).toBe(true)
		expect(w.run([...modelRuns, "subagent-stop"], stop, w.root).status).toBe(0)
		for (let i = 0; i < 100 && existsSync(join(w.state, "model-runs.cursor/fixture.lock")); i++) await Bun.sleep(25)
		const lines = readFileSync(join(w.state, "model-runs.jsonl"), "utf8").trim().split("\n")
		expect(lines).toHaveLength(1)
		expect(JSON.parse(lines[0])).toMatchObject({
			kind: "run", task_class: "tooling", ticket: 21, task: "task", repo: "fixture",
			branch: "feat/21-watch", end_rev: w.git("rev-parse", "HEAD"),
		})
	} finally {
		rmSync(w.root, { recursive: true, force: true })
	}
})

test("ops CLIs use configured paths and render jobs without touching launchd", () => {
	const w = fixture()
	try {
		w.fake("bgh", "printf '[]\\n'")
		w.fake("osascript", "exit 0")
		const date = "2026-11-21"
		const digest = w.run(["bash", join(tools, "ops/daily-summary.sh"), date])
		expect(digest.stderr).toBe("")
		expect(digest.status).toBe(0)
		expect(readFileSync(join(w.state, "daily-summary", `${date}.md`), "utf8")).toContain("No user-visible updates")
		const mailroom = w.run([process.execPath, join(tools, "ops/mailroom-session.ts"), "poll", "--role", "pm-cc-platform"])
		expect(mailroom.status).toBe(1)
		expect(mailroom.stderr).toContain("AGENT_MAILROOM_ISSUER")
		const fetchLowercase = w.run([process.execPath, join(tools, "ops/mailroom-session.ts"), "fetch", "--role", "pm-cc-product", "01k7y000000000000000000001"])
		expect(fetchLowercase.stderr).toContain("Usage:")
		const installer = [process.execPath, join(tools, "launchd/install-ops.ts")]
		const daily = w.run([...installer, "daily-summary"])
		expect(daily.status).toBe(0)
		expect(daily.stdout).toContain(w.repo)
		expect(daily.stdout).toContain("AGENT_DAILY_POST_TO_LARK")
		const polling = w.run([...installer, "mailroom-session"])
		expect(polling.status).toBe(0)
		expect(polling.stdout).toContain("com.agent-tools.mailroom-session.pm-cc-platform")
		expect(polling.stdout).toContain(join(tools, "ops/mailroom-session.ts"))
		expect(existsSync(join(w.home, "Library/LaunchAgents"))).toBe(false)
	} finally {
		rmSync(w.root, { recursive: true, force: true })
	}
})
