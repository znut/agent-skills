import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs"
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
		AGENT_OWNER_SESSION: "", BIN_DIR: bin,
		AGENT_DAILY_REPO_DIR: repo, AGENT_DAILY_OUTPUT_DIR: "", AGENT_MAILROOM_ISSUER: "",
		AGENT_LAUNCHD_PREFIX: "", AGENT_LAUNCH_AGENTS_DIR: "", AGENT_WATCH_LANE_CURSOR_DIR: "",
		AGENT_WATCH_LANE_CC_PLUGIN: "",
		CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", PI_SESSION_ID: "",
		PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`,
	}
	writeFileSync(join(machine, "agent.env"), `state_dir=${state}\n`)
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
		expect(JSON.stringify(merged.hooks.SessionEnd)).toContain("model-runs.sh' session-end")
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

test("force-push guard refuses only a git push whose own arguments force it", () => {
	const guard = (command: string) => spawnSync("bash", [join(tools, "hooks/force-push-guard.sh")], {
		input: JSON.stringify({ tool_input: { command } }), encoding: "utf8", timeout: 8000,
	}).status
	const refused = [
		"git push --force origin main",
		"git push -f",
		"git push -uf origin feat/x",
		"git -C /tmp/repo push --force",
		"git push origin +main",
		"[ -f x ] && git push --force origin main",
		"cd /tmp/repo && git push -f",
		"git status; git push -f origin main",
		"git fetch\ngit push origin +main:main",
		"echo ok | git push -f",
		"FOO=1 /usr/bin/git -c push.default=current push -f",
		"git push origin '+main'",
		"cat <<'EOF' > note.md\ngit push\nEOF\ngit push -f",
		'git pu"sh" --force origin main',
		"args=(git status) && git push backup +HEAD",
	]
	const allowed = [
		"git push",
		"git push -u origin feat/x",
		"git push --force-with-lease origin feat/x",
		"git push --force-with-lease=main:abc origin main",
		"[ -f x ] && git push origin main",
		"rm -rf dist && git push",
		"git push origin main && tail -f log",
		"git push 2>&1 | tail -f out.log",
		"chmod +x run.sh && git push",
		"cat <<'EOF' > note.md\nRun git push -f only after review\nEOF",
		"cat <<-EOF\n\tgit push --force origin +main\n\tEOF\ngit push",
		'echo "git push --force"',
		"git commit -m 'git push -f is refused' && git push",
		"git -C push status -f",
		"grep -rf patterns push.txt",
		"cat <<EOF\nprefix\\\nEOF\ngit push -f\nEOF",
		`echo "$(printf '%s' "note; git push -f; end")"`,
		"args=(git push -f)",
		"git push +backup HEAD",
	]
	expect(refused.filter(command => guard(command) !== 2)).toEqual([])
	expect(allowed.filter(command => guard(command) !== 0)).toEqual([])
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
		writeFileSync(join(events, "pr-21.log"), JSON.stringify({ type: "conflict", actor: "fixture" }) + "\n")
		const run = w.run([join(w.bin, "watch-lane"), "pm-cc-platform", "21"])
		expect(run.status).toBe(0)
		expect(run.stdout).toBe("pr:21 conflict\n")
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
		const comment = 'pr:21 fixture comments ["owner event"]\n'
		expect(watch("pm-cc-platform").stdout).toBe(comment)
		expect(watch("pm-pi-platform").stdout).toContain("timeout:")
		expect(watch("pm-pi-platform", "21").stdout).toBe(comment)
		writeFileSync(join(events, "pr-22.log"), JSON.stringify({ type: "merged", sha: "6c217d2d1".padEnd(40, "0") }) + "\n")
		writeFileSync(join(events, "pr-22.merged"), "")
		expect(watch("pm-cc-platform").stdout).toBe("pr:22 merged 6c217d2d1\n")
		expect(watch("pm-pi-platform").stdout).toContain("timeout:")
		expect(watch("pm-pi-platform", "22").stdout).toBe("pr:22 merged 6c217d2d1\n")
	} finally {
		rmSync(w.root, { recursive: true, force: true })
	}
})

function laneFixture(roles = ["pm-cc-platform"]) {
	const w = fixture()
	w.env.AGENT_WATCH_LANE_MAX_WAIT = "1"
	w.env.AGENT_WATCH_LANE_BOT_LOGIN = "agent-bot"
	const events = join(w.state, "gh-status/events")
	const status = join(w.state, "gh-status/status")
	for (const dir of [events, status]) mkdirSync(dir, { recursive: true })
	for (const role of roles) {
		const cursors = join(w.state, "watch-lane-cursors", role)
		for (const dir of [cursors, join(w.state, "session-bus", `${role}-inbox`)]) mkdirSync(dir, { recursive: true })
		writeFileSync(join(cursors, ".initialized"), "1\n")
		writeFileSync(join(cursors, "worker-baseline"), "")
		expect(w.run(["touch", "-t", "200001010000", join(cursors, "worker-baseline")]).status).toBe(0)
	}
	const replies = join(w.root, "replies")
	mkdirSync(replies)
	w.fake("bgh", `case "$1 $2" in
		"pr list") printf '%s\\n' '[{"number":21,"labels":[{"name":"role:pm-cc-platform"}]}]' ;;
		"api --paginate") printf '[]\\n' ;;
		api\\ *) for path; do :; done; key=$(printf '%s' "$path" | tr -c 'A-Za-z0-9\\n' _); [ -f "${replies}/$key" ] || exit 1; cat "${replies}/$key" ;;
	esac`)
	const reply = (path: string, body: unknown) =>
		writeFileSync(join(replies, path.replace(/[^A-Za-z0-9]/g, "_")), typeof body === "string" ? body : JSON.stringify(body))
	const watch = (role = "pm-cc-platform") => w.run(["bash", join(tools, "watch/watch-lane.sh"), role])
	return { ...w, events, status, reply, watch }
}

test("watch-lane drops checks and ready-stale lines, prints whole comments, review threads and Codex findings", () => {
	const w = laneFixture()
	try {
		const long = "x".repeat(600)
		const finding = "**<sub><sub>![P1 Badge](https://img.shields.io/badge/P1-orange?style=flat)</sub></sub>  Guard the null**\n\nThe loader returns null when the row is gone.\n\nUseful? React with 👍 / 👎."
		writeFileSync(join(w.events, "pr-21.log"), [
			{ type: "checks-failure", sha: "81730d42c".padEnd(40, "0") },
			{ type: "checks-success", sha: "81730d42c".padEnd(40, "0") },
			{ type: "ready-stale" },
			{ type: "commented", id: 1, actor: "reviewer", kind: "issue", body: "<!-- hidden -->First line\n\nSecond paragraph" },
			{ type: "approved", actor: "reviewer", body: "" },
			{ type: "commented", id: 8, actor: "reviewer", kind: "review", body: "Looks right" },
			{ type: "approved", actor: "reviewer", body: "Looks right" },
			{ type: "commented", id: 2, actor: "reviewer", kind: "review-thread", path: "apps/a.ts", line: 3, body: "fix this" },
			{ type: "commented", id: 3, actor: "reviewer", kind: "review-thread", path: "apps/b.ts", line: 9, body: "and this" },
			{ type: "commented", id: 4, actor: "chatgpt-codex-connector[bot]", kind: "review-thread", path: "apps/a.ts", line: 42, body: finding },
			{ type: "commented", id: 5, actor: "chatgpt-codex-connector[bot]", kind: "review", body: "<!-- codex-review-receipt:v1 -->\n### Codex Review" },
			{ type: "commented", id: 6, actor: "agent-bot", kind: "issue", body: "my own note" },
			{ type: "commented", id: 7, actor: "reviewer", kind: "issue", body: long },
			{ type: "changes-requested", actor: "reviewer", body: "Split it" },
		].map(event => JSON.stringify(event)).join("\n") + "\n")
		const run = w.watch()
		expect(run.stderr).toBe("")
		expect(run.stdout.trimEnd().split("\n")).toEqual([
			'pr:21 reviewer comments ["First line\\n\\nSecond paragraph"]',
			'pr:21 reviewer comments ["Looks right"]',
			'pr:21 reviewer comments [apps/a.ts:L3:"fix this", apps/b.ts:L9:"and this"]',
			'pr:21 codex P1 [apps/a.ts:L42:"Guard the null. The loader returns null when the row is gone."]',
			`pr:21 reviewer comments ["${"x".repeat(499)}…"]`,
			"pr:21 +1 more",
		])
		expect(w.watch().stdout).toStartWith("timeout:")
	} finally {
		rmSync(w.root, { recursive: true, force: true })
	}
})

test("watch-lane tells the PM of red CI only on a ready PR's live head that no live worker owns", () => {
	const w = laneFixture()
	try {
		const head = "abcdef0123".padEnd(40, "0")
		const log = join(w.events, "pr-21.log")
		const fail = (sha: string) => writeFileSync(log, readFileSync(log, "utf8") + JSON.stringify({ type: "checks-failure", sha }) + "\n")
		writeFileSync(log, "")
		w.reply(`repos/{owner}/{repo}/actions/runs?head_sha=${head}&per_page=20`, { workflow_runs: [{ id: 7, status: "completed", conclusion: "failure" }] })
		w.reply("repos/{owner}/{repo}/actions/runs/7/jobs?filter=latest&per_page=100", { jobs: [{ id: 71, name: "Checks", conclusion: "failure", runner_name: "ZM1", run_attempt: 1 }] })
		w.reply("repos/{owner}/{repo}/actions/jobs/71/logs", "2026-12-05T01:00:00.1Z ##[error]Process completed with exit code 124.\n")

		w.reply("repos/{owner}/{repo}/pulls/21", { state: "open", draft: true, head: { sha: head, ref: "chore/21-x" } })
		fail(head)
		expect(w.watch().stdout).toStartWith("timeout:")

		w.reply("repos/{owner}/{repo}/pulls/21", { state: "open", draft: false, head: { sha: head, ref: "chore/21-x" } })
		const record = join(w.runtime, "run-records", "21-x")
		mkdirSync(record, { recursive: true })
		writeFileSync(join(record, "pid"), `${process.pid}\n`)
		fail(head)
		expect(w.watch().stdout).toStartWith("timeout:")

		writeFileSync(join(record, "done"), "")
		fail("0".repeat(40))
		expect(w.watch().stdout).toStartWith("timeout:")
		fail(head)
		expect(w.watch().stdout).toBe('pr:21 checks failed abcdef012 [Checks@ZM1 #1 "Process completed with exit code 124."]\n')
	} finally {
		rmSync(w.root, { recursive: true, force: true })
	}
})

test("watch-lane binds a Codex thumbs-up to the live head pushed before it, once, and a reply marks only its head", () => {
	const w = laneFixture()
	try {
		const old = "0123456789".padEnd(40, "0")
		const head = "abcdef0123".padEnd(40, "0")
		const cursors = join(w.state, "watch-lane-cursors/pm-cc-platform")
		writeFileSync(join(w.status, "pr-21.json"), JSON.stringify({ state: "OPEN", isDraft: false, headOid: old }))
		w.reply("repos/{owner}/{repo}/pulls/21", { state: "open", draft: false, head: { sha: head, ref: "feat/x" } })
		w.reply("repos/{owner}/{repo}/activity?ref=refs%2Fheads%2Ffeat%2Fx&per_page=100", [
			{ after: head, timestamp: "2026-12-05T00:00:00Z" }, { after: old, timestamp: "2026-12-04T22:00:00Z" },
		])
		const reactions = (login: string, at: string) =>
			w.reply("repos/{owner}/{repo}/issues/21/reactions?per_page=100", [{ content: "+1", created_at: at, user: { login } }])
		writeFileSync(join(w.events, "pr-21.log"), JSON.stringify({
			type: "commented", actor: "chatgpt-codex-connector[bot]", kind: "issue",
			body: `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${old}","has_any_findings":true,"has_unresolved_findings":true,"status":"completed"}} -->`,
		}) + "\n")
		reactions("chatgpt-codex-connector[bot]", "2026-12-04T23:00:00Z")
		expect(w.watch().stdout).toStartWith("timeout:")
		expect(readFileSync(join(cursors, "codex-21"), "utf8")).toBe(`${old}\n`)
		reactions("project-codex-helper", "2026-12-05T00:05:00Z")
		rmSync(join(cursors, "codex-poll"))
		expect(w.watch().stdout).toStartWith("timeout:")
		reactions("chatgpt-codex-connector[bot]", "2026-12-05T00:05:00Z")
		expect(w.watch().stdout).toStartWith("timeout:")
		rmSync(join(cursors, "codex-poll"))
		expect(w.watch().stdout).toBe("pr:21 codex approved abcdef012\n")
		writeFileSync(join(w.events, "pr-21.log"), readFileSync(join(w.events, "pr-21.log"), "utf8") + JSON.stringify({
			type: "commented", actor: "chatgpt-codex-connector[bot]", kind: "review",
			body: "<!-- codex-review-receipt:v1 -->\n**Reviewed commit:** `0123456789`",
		}) + "\n")
		rmSync(join(cursors, "codex-poll"))
		expect(w.watch().stdout).toStartWith("timeout:")
		const split = w.run([process.execPath, join(tools, "watch/event-lines.ts"), "timeline", "pr", "21"], JSON.stringify({
			type: "commented", actor: "reviewer", kind: "review-thread", path: "apps/a\nb.ts", line: 1, body: "x",
		}))
		expect(split.stdout).toBe('pr:21 reviewer comments [apps/a b.ts:L1:"x"]\n')
		w.env.AGENT_WATCH_LANE_CC_PLUGIN = "1"
		const targeted = w.run([process.execPath, join(tools, "watch/event-lines.ts"), "timeline", "pr", "21"], [
			{ type: "commented", id: 901, actor: "reviewer", kind: "review-thread", path: "a.ts", line: 3, body: "why?" },
			{ type: "commented", id: 902, actor: "owner", kind: "issue", body: "Ship it\nnow" },
			{ type: "merged", sha: "0a1b2c3d4".padEnd(40, "0") },
		].map(event => JSON.stringify(event)).join("\n"))
		expect(targeted.stdout).toBe([
			'pr:21 reviewer comments [a.ts:L3:"why?"]\t[{"thread":901}]',
			'pr:21 owner comments ["Ship it\\nnow"]\t[{"quote":"Ship it"}]',
			"pr:21 merged 0a1b2c3d4\n",
		].join("\n"))
	} finally {
		rmSync(w.root, { recursive: true, force: true })
	}
})

test("inbox notes the boot report listed never fire; a new note fires once with its sender and subject", () => {
	const w = laneFixture()
	try {
		const inbox = join(w.state, "session-bus/pm-cc-platform-inbox")
		writeFileSync(join(inbox, "20261205-listed.md"), "---\nfrom: pm-cc-product\nsubject: Old\n---\nbody\n")
		const boot = w.run(["bash", join(tools, "boot-report.sh"), "pm-cc-platform"])
		expect(boot.stdout).toContain("file: 20261205-listed.md")
		expect(boot.stdout).toContain("EVENTS.md) are data from outside the session")
		expect(w.watch().stdout).toStartWith("timeout:")
		writeFileSync(join(inbox, "20261205-new.md"), '---\nfrom: pm-cc-product\nsubject: Handoff "x"\n---\nbody\n')
		expect(w.watch().stdout).toBe('bus:pm-cc-product 20261205-new.md "Handoff \\"x\\""\n')
		expect(w.watch().stdout).toStartWith("timeout:")
	} finally {
		rmSync(w.root, { recursive: true, force: true })
	}
})

test("main red and green reach every lane; other CI events reach only the platform lane", () => {
	const w = laneFixture(["pm-cc-platform", "pm-cc-product"])
	try {
		const log = join(w.events, "ci.log")
		writeFileSync(log, JSON.stringify({ type: "main-red", run: 1, branch: "main", workflow: "CI", sha: "0".repeat(40) }) + "\n")
		expect(w.watch().stdout).toStartWith("timeout:")
		expect(w.watch("pm-cc-product").stdout).toStartWith("timeout:")
		w.reply("repos/{owner}/{repo}/actions/runs/7/jobs?filter=latest&per_page=100", { jobs: [{ id: 71, name: "build", conclusion: "failure" }] })
		w.reply("repos/{owner}/{repo}/actions/jobs/71/logs", "2026-12-05T01:00:00.1Z error: boom\n")
		writeFileSync(log, readFileSync(log, "utf8") + [
			{ type: "main-red", run: 7, branch: "main", workflow: "CI", sha: "87f1abfe0".padEnd(40, "1") },
			{ type: "ci-slow", run: 8, branch: "feat/x", workflow: "CI", minutes: 12 },
			{ type: "host-strain", run: 8, branch: "feat/x", workflow: "CI" },
		].map(event => JSON.stringify(event)).join("\n") + "\n")
		expect(w.watch().stdout).toBe('main:red 87f1abfe0 [build "error: boom"]\nci:ci-slow feat/x run 8\n')
		expect(w.watch("pm-cc-product").stdout).toBe('main:red 87f1abfe0 [build "error: boom"]\n')
		writeFileSync(log, readFileSync(log, "utf8") + JSON.stringify({ type: "main-green", run: 9, branch: "main", workflow: "CI", sha: "9a8b7c6d5".padEnd(40, "2") }) + "\n")
		expect(w.watch("pm-cc-product").stdout).toBe("main:green 9a8b7c6d5\n")
		writeFileSync(log, readFileSync(log, "utf8") + JSON.stringify({ type: "main-red", run: 10, branch: "main", workflow: "CI", sha: "a".repeat(40) }) + "\n")
		renameSync(log, `${log}.1`)
		writeFileSync(log, JSON.stringify({ type: "main-green", run: 11, branch: "main", workflow: "CI", sha: "b".repeat(40) }) + "\n")
		expect(w.watch("pm-cc-product").stdout).toBe('main:red aaaaaaaaa ["CI"]\nmain:green bbbbbbbbb\n')
		writeFileSync(log, readFileSync(log, "utf8") + JSON.stringify({ type: "main-red", run: 12, branch: "main", workflow: "CI", sha: "c".repeat(40) }) + "\n")
		renameSync(log, `${log}.1`)
		writeFileSync(log, JSON.stringify({ type: "main-green", run: 13, branch: "main", workflow: "CI", sha: "d".repeat(40) }) + "\n")
		expect(w.watch("pm-cc-product").stdout).toBe('main:red ccccccccc ["CI"]\nmain:green ddddddddd\n')
		writeFileSync(log, readFileSync(log, "utf8") + JSON.stringify({ type: "main-red", run: 14, branch: "main", workflow: "Release", event: "workflow_dispatch", sha: "e".repeat(40) }) + "\n")
		expect(w.watch("pm-cc-product").stdout).toStartWith("timeout:")
		expect(w.watch().stdout).toContain('main:red eeeeeeeee ["Release"]')
	} finally {
		rmSync(w.root, { recursive: true, force: true })
	}
})

test("release and deploy lines reach only the platform lane", () => {
	const w = laneFixture(["pm-cc-platform", "pm-cc-product"])
	try {
		const log = join(w.events, "ci.log")
		writeFileSync(log, "")
		for (const role of ["pm-cc-platform", "pm-cc-product"]) expect(w.watch(role).stdout).toStartWith("timeout:")
		writeFileSync(log, [
			{ type: "release-run", run: 47477810385, sha: "7044e9ad9".padEnd(40, "0"), outcome: "published", built: ["api", "web"], skipped: ["docs"] },
			{ type: "release-run", run: 47303279593, sha: "95e52e6ef".padEnd(40, "0"), outcome: "regression failed", reason: "DIFF orders list: [200]" },
			{ type: "release-promoted", channel: "alpha", sha: "0fa634055".padEnd(40, "0") },
			{ type: "release-red", channel: "rc", reason: "new error fingerprint(s): b44bc381" },
			{ type: "deploy-live", target: "demo", sha: "ad8687405".padEnd(40, "0") },
		].map(event => JSON.stringify(event)).join("\n") + "\n")
		expect(w.watch().stdout).toBe([
			"release:47477810385 published 7044e9ad9 [built: api,web skipped: docs]",
			'release:47303279593 regression failed ["DIFF orders list: [200]"]',
			"release:alpha promoted 0fa634055",
			'release:rc red ["new error fingerprint(s): b44bc381"]',
			"deploy:demo ad8687405 live",
		].join("\n") + "\n")
		expect(w.watch("pm-cc-product").stdout).toStartWith("timeout:")
	} finally {
		rmSync(w.root, { recursive: true, force: true })
	}
})

test("worker lines report results, questions, waits, quota, no-start and stalls once each", () => {
	const w = laneFixture()
	try {
		w.env.AGENT_WATCH_LANE_CC_PLUGIN = "1"
		const old = (path: string, minutes: number) => {
			const at = new Date(Date.now() - minutes * 60_000 - 30_000)
			utimesSync(path, at, at)
		}
		const record = (task: string, files: Record<string, string>) => {
			const dir = join(w.runtime, "run-records", task)
			mkdirSync(dir, { recursive: true })
			for (const [name, body] of Object.entries({ lane: "platform\n", agent: "worker\n", provider: "openai\n", ...files })) {
				writeFileSync(join(dir, name), body)
			}
			return dir
		}
		const result = (yaml: string, prose = "Summary.") => `${prose}\n\n\`\`\`yaml\n${yaml}\n\`\`\`\n`
		const finished = { "exit-code": "0", done: "" }
		record("w-done", { ...finished, "last-message": result("status: pass\npr_url: https://github.com/o/r/pull/8662\nreviewed_sha: 1a2b3c4d5e6f\nreview: Round 1 BLOCK, round 2 PASS\nopen_questions: []") })
		record("w-ask", { ...finished, "last-message": result("status: blocked\nopen_questions:\n  - Which account?\nreview: n/a") })
		record("w-asks", { ...finished, "last-message": result('status: blocked\nopen_questions: ["Which account?", "Which owner?"]') })
		record("w-asks-flow", { ...finished, "last-message": result("status: blocked\nopen_questions: [Which account?, Which owner?]") })
		record("w-asks-list", { ...finished, "last-message": result("status: blocked\nopen_questions:\n- Which account?\n- Which owner?\nworktree: left") })
		record("w-claude", { ...finished, provider: "claude\n", "result.json": JSON.stringify({ result: result("status: blocked\nopen_questions:\n  - Which account?") }) })
		record("w-queued", { admission: "openai 1/4\n", "queue-pid": `${process.pid}\n` })
		old(join(w.runtime, "run-records/w-queued/admission"), 16)
		record("w-blocked", { ...finished, "last-message": result("status: blocked\nopen_questions: []", "Cannot reach the API.") })
		record("w-wait", { ...finished, "last-message": result("status: awaiting_external\nopen_questions: []\nawaiting:\n  external: https://github.com/o/r/actions/runs/47461244063\n  check: gh run view") })
		record("w-wait-id", { ...finished, "last-message": result("status: awaiting_external\nopen_questions: []\nawaiting: |\n  gh run view --json status,conclusion 47461244064 --repo o/other") })
		record("w-stop", { "exit-code": "1", done: "", "last-message": "working\nlast words\n" })
		record("w-quota", { "exit-code": "3", done: "", provider: "antigravity\n", fault: "quota 1765000000\n" })
		record("w-native", { ...finished, provider: "claude\n", native: "{}", "last-message": result("status: pass") })
		const launched = join(w.runtime, "run-records", "w-idle-native")
		mkdirSync(launched, { recursive: true })
		writeFileSync(join(launched, "native"), JSON.stringify({ agent: "worker-medium", lane: "platform", task: "w-idle-native" }))
		old(join(launched, "native"), 20)
		old(join(record("w-idle", { admission: "openai 1/4\n" }), "admission"), 16)
		record("w-busy", { admission: "openai 1/4\n", "start-epoch": "1\n", cwd: w.root })
		const stuck = record("w-stuck", { admission: "openai 1/4\n", "start-epoch": "1\n", cwd: join(w.root, "gone") })
		for (const name of readdirSync(stuck)) old(join(stuck, name), 61)
		w.reply("repos/o/r/actions/runs/47461244063", { status: "in_progress", conclusion: null })

		const first = w.watch()
		expect(first.stderr).toBe("")
		expect(first.stdout.trimEnd().split("\n")).toEqual([
			'worker:w-ask needs-help ["Which account?"]',
			'worker:w-asks needs-help ["Which account?","Which owner?"]',
			'worker:w-asks-flow needs-help ["Which account?","Which owner?"]',
			'worker:w-asks-list needs-help ["Which account?","Which owner?"]',
			'worker:w-blocked blocked ["Cannot reach the API."]',
			'worker:w-claude needs-help ["Which account?"]',
			"worker:w-done done pr:8662 review PASS 1a2b3c4d5",
			"worker:w-idle no-start 16m",
			"worker:w-idle-native no-start 20m",
			"worker:w-quota quota agy",
			'worker:w-stop stopped exit 1 ["last words"]',
			"worker:w-stuck stalled 61m",
			"worker:w-wait waiting run 47461244063",
			"worker:w-wait-id waiting run 47461244064",
		])
		expect(w.watch().stdout).toStartWith("timeout:")
		w.reply("repos/o/r/actions/runs/47461244063", { status: "completed", conclusion: "success" })
		w.reply("repos/o/other/actions/runs/47461244064", { status: "completed", conclusion: "failure" })
		rmSync(join(w.state, "watch-lane-cursors/pm-cc-platform/worker-wait-poll"))
		expect(w.watch().stdout).toBe("worker:w-wait waiting-done run 47461244063 success\nworker:w-wait-id waiting-done run 47461244064 failure\n")
		expect(w.watch().stdout).toStartWith("timeout:")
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
		writeFileSync(join(events, "pr-21.log"), JSON.stringify({ type: "conflict", actor: "fixture" }) + "\n")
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
		expect(delivered.stdout).toContain("notified=pr:21 conflict")
		expect(JSON.parse(readFileSync(join(w.root, "sent"), "utf8")).arguments).toMatchObject({
			threadId: thread, prompt: expect.stringContaining("pr:21 conflict"),
		})
		expect(existsSync(join(w.state, "codex-watch", `${thread}.pending.json`))).toBe(false)

		w.env.AGENT_WATCH_LANE_MAX_WAIT = "1"
		w.completeWorker("passing-worker", "openai", "pass", 0)
		const completion = w.run([process.execPath, join(w.bin, "codex-watch-lane"), "pm-cc-platform", "21", "--mcp-server", server])
		expect(completion.status).toBe(0)
		expect(completion.stdout).toContain("notified=worker:passing-worker done")
		const sent = readFileSync(join(w.root, "sent"), "utf8").trim().split("\n")
		expect(JSON.parse(sent.at(-1)!).arguments.prompt).toContain("worker:passing-worker done")
		writeFileSync(join(w.state, "codex-watch", `${thread}.pending.json`), JSON.stringify({ role: "pm-cc-platform", event: "activity:21 fixture commented" }))
		const legacy = w.run([process.execPath, join(w.bin, "codex-watch-lane"), "pm-cc-platform", "21", "--mcp-server", server])
		expect(legacy.stdout).toContain("notified=activity:21 fixture commented")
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
		rmSync(join(record, "started"))
		expect(invokePrompt(prompt.trimEnd()).status).toBe(0)
		expect(existsSync(join(record, "started"))).toBe(true)
		expect(invokePrompt(`${prompt}x`).status).toBe(2)
		const head = w.git("rev-parse", "HEAD")
		writeFileSync(join(record, "start-rev"), `${head} ${head} ${head}\n`)
		const transcript = join(w.root, "agent.jsonl")
		const assistant = (id: string, content: unknown) =>
			JSON.stringify({ type: "assistant", message: { id, model: "fixture", usage: { output_tokens: 8 }, content } }) + "\n"
		writeFileSync(transcript, JSON.stringify({ type: "user", message: { content: [{ type: "text", text: prompt }] } }) + "\n"
			+ assistant("wait", [{ type: "text", text: "The gate is running; a monitor will wake me." }]))
		const stop = JSON.stringify({
			agent_type: "worker-medium", agent_id: "fixture", agent_transcript_path: transcript,
			cwd: w.root, session_id: "owner",
		})
		const rows = () => existsSync(join(w.state, "model-runs.jsonl"))
			? readFileSync(join(w.state, "model-runs.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line))
			: []
		const stopUntil = async (count: number) => {
			expect(w.run([...modelRuns, "subagent-stop"], stop, w.root).status).toBe(0)
			for (let i = 0; i < 100 && (rows().length < count || existsSync(join(w.state, "model-runs.cursor/fixture.lock"))); i++) await Bun.sleep(25)
		}
		await stopUntil(1)
		expect(w.run([...modelRuns, "subagent-stop"], stop, w.root).status).toBe(0)
		for (let i = 0; i < 40 && !existsSync(join(record, "done")); i++) await Bun.sleep(25)
		expect(existsSync(join(record, "done"))).toBe(false)
		appendFileSync(transcript, assistant("handback", [
			{ type: "tool_use", name: "SubagentHandback", input: { message: "```yaml\nstatus: pass\nbranch: feat/21-watch\n```" } },
			{ type: "text", text: "Done." },
		]))
		await stopUntil(2)
		for (let i = 0; i < 100 && !existsSync(join(record, "done")); i++) await Bun.sleep(25)
		expect(existsSync(join(record, "done"))).toBe(true)
		const lines = rows()
		expect(lines).toHaveLength(2)
		const linked = {
			kind: "run", task_class: "tooling", ticket: 21, task: "task", repo: "fixture",
			branch: "feat/21-watch", start_rev: head, end_rev: head,
		}
		expect(lines[0]).toMatchObject({ ...linked, status: null })
		expect(lines[1]).toMatchObject({ ...linked, status: "finished" })
	} finally {
		rmSync(w.root, { recursive: true, force: true })
	}
}, 20_000)

test("SessionEnd marks only the ending session's started native records done and frees their slots", () => {
	const w = fixture()
	try {
		const records = join(w.runtime, "run-records")
		const native = (task: string, owner: string, started: boolean) => {
			const record = join(records, task)
			mkdirSync(record, { recursive: true })
			writeFileSync(join(record, "native"), JSON.stringify({ agent: "worker-medium" }))
			writeFileSync(join(record, "owner-session"), `${owner}\n`)
			if (started) writeFileSync(join(record, "started"), "")
			return record
		}
		const ending = native("ending-started", "ending", true)
		const unstarted = native("ending-unstarted", "ending", false)
		const live = native("live-other", "other", true)
		const modelRuns = ["bash", join(tools, "launchers/model-runs.sh"), "session-end"]
		const end = (reason: string) => w.run(modelRuns, JSON.stringify({ session_id: "ending", reason }))
		const capacity = () => w.run(["bash", "-c", `source "$1" && source "$2" && count_workers && echo "$claude_live"`, "_",
			join(tools, "worker-draw/state-dir.sh"), join(tools, "worker-draw/worker-caps.sh")]).stdout.trim()
		expect(capacity()).toBe("3")
		expect(end("clear").status).toBe(0)
		expect(end("resume").status).toBe(0)
		expect(existsSync(join(ending, "done"))).toBe(false)
		expect(w.run(["env", "AGENT_OWNER_SESSION=ending", ...modelRuns], JSON.stringify({ session_id: "child", reason: "other" })).status).toBe(0)
		expect(existsSync(join(ending, "done"))).toBe(false)
		expect(end("prompt_input_exit").status).toBe(0)
		expect(existsSync(join(ending, "done"))).toBe(true)
		expect(existsSync(join(unstarted, "done"))).toBe(false)
		expect(existsSync(join(live, "done"))).toBe(false)
		expect(capacity()).toBe("2")
	} finally {
		rmSync(w.root, { recursive: true, force: true })
	}
})

test("exclude-native leaves native rows before the cut-off out of the draw and the backtest", () => {
	const w = fixture()
	try {
		const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString()
		const cell = { provider: "ant", model: "claude-haiku-5-5", effort: "medium", agent: "worker-medium", role: "worker", task_class: "tooling", question: false }
		const native = (run_id: string, ts: string, extra: object) => ({ ...cell, kind: "run", run_id, ts, tokens_out_exact: false, ...extra })
		const quit = { status: "stopped", start_rev: "abc", end_rev: "abc" }
		const log = join(w.state, "model-runs.jsonl")
		const handoffs = join(w.state, "model-runs-handoffs.jsonl")
		mkdirSync(w.state)
		writeFileSync(log, [
			{ ...cell, kind: "run", run_id: "child1", ts: at(120), task: "t-old", branch: "feat/old", status: "finished" },
			{ kind: "review", ts: at(119), branch: "feat/old", rounds: 1, blocks: 0 },
			native("old1", at(24), { task: "t-old", branch: "feat/old", status: "stopped" }),
			native("quit1", at(48), { task: "t-quit", branch: "feat/quit", ...quit }),
			{ ...cell, kind: "run", run_id: "child2", ts: at(100), task: "t-ask", branch: "feat/ask", ...quit },
			{ ...native("fault1", at(30), { task: "t-ask", branch: "feat/ask", status: "provider_fault" }), kind: "provider_fault" },
			{ kind: "tl_return", ts: at(20), branch: "feat/ask", reason: "question" },
			native("new1", at(1), { task: "t-new", branch: "feat/new", status: "finished" }),
			{ kind: "review", ts: at(0.5), branch: "feat/new", rounds: 1, blocks: 0 },
		].map(row => JSON.stringify(row)).join("\n") + "\n")
		writeFileSync(handoffs, [
			native("hand1", at(30), { task: "t-hand", branch: "feat/hand", ...quit }),
			native("hand2", at(2), { task: "t-hand2", branch: "feat/hand2", ...quit }),
		].map(row => JSON.stringify(row)).join("\n") + "\n")
		const bandit = (...args: string[]) => w.run([process.execPath, join(tools, "worker-draw/bandit.mjs"), ...args, "ant:claude-haiku-5-5@medium"]).stdout
		const scored = () => Number(bandit("scores", "--class", "tooling").split("\t")[2])
		const heldOut = () => Number(bandit("backtest").match(/class tooling size any \(\d+ draws per window, (\d+) held-out/)?.[1])
		expect(scored()).toBe(5)
		const exclude = (before: string) => w.run(["bash", join(tools, "launchers/model-runs.sh"), "exclude-native", before])
		expect(exclude("yesterday").status).toBe(2)
		const before = at(12).replace(/\.\d+Z$/, "Z")
		const first = exclude(before)
		expect(first.stderr).toBe("")
		expect(first.stdout).toBe("model-runs: 3 rows left out\nmodel-runs-handoffs: 1 rows left out\n")
		const revisions = (path: string) => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(r => r.kind === "run_revision")
		expect(revisions(log)).toMatchObject([
			{ run_id: "old1", task: "t-old", unscored: true },
			{ run_id: "quit1", task: "t-quit", unscored: true },
			{ run_id: "fault1", task: "t-ask", unscored: true },
		])
		expect(revisions(handoffs)).toMatchObject([{ run_id: "hand1", unscored: true }])
		expect(exclude(before).stdout).toBe("model-runs: 0 rows left out\nmodel-runs-handoffs: 0 rows left out\n")
		expect(revisions(log)).toHaveLength(3)
		expect(scored()).toBe(3)
		expect(heldOut()).toBe(2)
	} finally {
		rmSync(w.root, { recursive: true, force: true })
	}
}, 20_000)

