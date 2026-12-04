import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

setDefaultTimeout(30000);

const here = import.meta.dir;
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "launchers-")));

test.each([
	["bash", "spawn-worker.sh"],
	["bash", "../review/review-claude.sh"],
	["bash", "../worker-draw/draw.sh"],
	["bash", "../worker-draw/record.sh"],
	[process.execPath, "../hooks/install.ts"],
])("%s %s prints help before running the command", (program, file) => {
	const result = spawnSync(program, [path.join(here, file), "--help"], { encoding: "utf8" });
	expect(result.status).toBe(0);
	expect(result.stdout).toMatch(/^usage:/i);
	expect(result.stderr).toBe("");
});

test.each([
	["bash", "codex-child.sh", "--resume", 2],
	["bash", "agy-child.sh", "--resume", 2],
	["bash", "../review/review-mark.sh", "BRANCH_BASE", 1],
	[process.execPath, "../launchd/install-ops.ts", "AGENT_LAUNCH_AGENTS_DIR", 2],
])("%s %s prints usage for missing arguments", (program, file, option, status) => {
	const result = spawnSync(program, [path.join(here, file)], {
		cwd: here, env: { ...process.env, AGENT_STATE_DIR: here }, encoding: "utf8",
	});
	expect(result.status).toBe(status);
	expect(result.stdout + result.stderr).toContain(option);
});

test("launcher installer removes dangling skill links and preserves other entries", () => {
	const root = tmp();
	try {
		const home = path.join(root, "home");
		const bin = path.join(root, "bin");
		const skillDirs = [".claude/skills", ".codex/skills", ".pi/agent/skills", ".pi/agent/skill-library"]
			.map((dir) => path.join(home, dir));
		for (const dir of skillDirs) {
			fs.mkdirSync(path.join(dir, "local skill"), { recursive: true });
			fs.symlinkSync("local skill", path.join(dir, "working link"));
			fs.symlinkSync("missing", path.join(dir, "removed skill"));
			fs.symlinkSync("missing", path.join(dir, ".removed skill"));
		}

		const result = spawnSync("bash", [path.join(here, "install.sh")], {
			env: { ...process.env, HOME: home, BIN_DIR: bin },
			encoding: "utf8",
		});
		if (result.status !== 0) throw new Error(result.stderr);
		expect(fs.statSync(path.join(bin, "spawn-worker")).isFile()).toBe(true);
		for (const dir of skillDirs) {
			expect(fs.readdirSync(dir).sort()).toEqual(["local skill", "working link"]);
			expect(fs.readlinkSync(path.join(dir, "working link"))).toBe("local skill");
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

const git = (cwd: string, ...args: string[]) => {
	const r = spawnSync("git", args, { cwd, encoding: "utf-8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
};

function world() {
	const root = tmp();
	const home = path.join(root, "home");
	const tools = path.join(home, ".config", "agent-tools");
	const state = path.join(root, "state");
	const runtime = path.join(root, "runtime");
	const bin = path.join(root, "bin");
	const origin = path.join(root, "origin.git");
	const repo = path.join(root, "proj");
	for (const d of [tools, state, runtime, bin]) fs.mkdirSync(d, { recursive: true });
	fs.writeFileSync(path.join(tools, "worker-caps.json"), JSON.stringify({ claude: 2, codex: 2, antigravity: 2, total: 3, heavySlots: 1 }));
	git(root, "init", "--bare", "-b", "main", origin);
	git(root, "clone", origin, repo);
	fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
	git(repo, "add", "a.txt");
	git(repo, "commit", "-m", "init");
	git(repo, "push", "origin", "HEAD:main");
	git(repo, "fetch", "origin");
	git(repo, "remote", "set-head", "origin", "main");
	const env = {
		...process.env,
		HOME: home,
		PATH: `${bin}:${process.env.PATH}`,
		AGENT_TOOLS_HOME: tools,
		AGENT_STATE_DIR: state,
		AGENT_RUNTIME_DIR: runtime,
		AGENT_WORKTREES_DIR: `${repo}-worktrees`,
		AGENT_OWNER_SESSION: "test-session",
		CLAUDE_CODE_SESSION_ID: "",
		CODEX_THREAD_ID: "",
		AGENT_AUTHOR_GUARD_FILE: "",
	};
	const run = (script: string, args: string[], opts: { cwd?: string; input?: string; env?: Record<string, string> } = {}) =>
		spawnSync("bash", [path.join(here, script), ...args], { cwd: opts.cwd ?? repo, encoding: "utf-8", input: opts.input ?? "", env: { ...env, ...opts.env } });
	const fake = (name: string, body: string) => {
		fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
	};
	return { root, home, repo, state, runtime, env, run, fake, worktrees: `${repo}-worktrees` };
}

const models = JSON.parse(fs.readFileSync(path.join(here, "../worker-draw/models.example.json"), "utf-8"));
const oaiModel: string = models.oai.find((m: { draw?: boolean }) => m.draw !== false).name;
const antModel: string = models.ant[0].name;

const finished = async (out: string) => {
	for (let i = 0; i < 200 && !fs.existsSync(path.join(out, "done")); i++) await Bun.sleep(50);
};

const rows = (state: string) =>
	fs.existsSync(path.join(state, "model-runs.jsonl"))
		? fs.readFileSync(path.join(state, "model-runs.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l))
		: [];

describe("worktree-create", () => {
	test("creates the worktree beside the checkout, detached at the default branch, and runs the per-machine setup hook", () => {
		const w = world();
		const hookDir = path.join(w.home, ".config", "proj");
		fs.mkdirSync(hookDir, { recursive: true });
		fs.writeFileSync(path.join(hookDir, "worktree-setup.sh"), 'echo "$PWD $1 $2" > setup.out\necho noise\n');
		const r = w.run("worktree-create.sh", [], { input: '{"name":"task-a"}' });
		expect(r.status).toBe(0);
		const wt = `${w.worktrees}/task-a`;
		expect(r.stdout.trim()).toBe(wt);
		expect(git(wt, "rev-parse", "HEAD")).toBe(git(w.repo, "rev-parse", "origin/main"));
		expect(spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: wt }).status).not.toBe(0);
		expect(fs.readFileSync(path.join(wt, "setup.out"), "utf-8").trim()).toBe(`${wt} ${wt} ${w.repo}`);
	});

	test("no setup hook is a plain git worktree add, and a failing hook keeps the worktree", () => {
		const w = world();
		const plain = w.run("worktree-create.sh", [], { input: '{"name":"plain"}' });
		expect(plain.status).toBe(0);
		expect(fs.existsSync(`${w.worktrees}/plain/a.txt`)).toBe(true);
		const hookDir = path.join(w.home, ".config", "proj");
		fs.mkdirSync(hookDir, { recursive: true });
		fs.writeFileSync(path.join(hookDir, "worktree-setup.sh"), "exit 7\n");
		const failing = w.run("worktree-create.sh", [], { input: '{"name":"failing"}' });
		expect(failing.status).toBe(0);
		expect(failing.stdout.trim()).toBe(`${w.worktrees}/failing`);
		expect(failing.stderr).toContain("worktree-setup.sh failed");
	});
});

describe("heavy-slot", () => {
	test("runs the command in a slot and passes its exit status", () => {
		const w = world();
		const r = w.run("heavy-slot.sh", ["sh", "-c", "echo ran; exit 3"]);
		expect(r.status).toBe(3);
		expect(r.stdout.trim()).toBe("ran");
	});

	test("runs the command directly without a caps file", () => {
		const w = world();
		fs.rmSync(path.join(w.home, ".config", "agent-tools", "worker-caps.json"));
		const r = w.run("heavy-slot.sh", ["sh", "-c", "exit 4"]);
		expect(r.status).toBe(4);
	});
});

describe("spawn-worker", () => {
	test("refuses missing and different worktree paths before creating a worktree or run record", () => {
		const w = world();
		w.fake("codex", "exit 1");
		w.fake("agy", "exit 1");
		const prompt = path.join(w.root, "prompt.md");
		const worktree = path.join(w.worktrees, "t1");
		const args = ["--task", "t1", "--class", "docs", "--size", "s", "--prompt-file", prompt];
		fs.writeFileSync(prompt, "Work on #12, lane platform. Follow AGENTS.md.\n");
		for (const mode of [[], ["--dry-run"], ["--agent", "worker-low", "--gpt", oaiModel]]) {
			const r = w.run("spawn-worker.sh", [...args, ...mode]);
			expect(r.status).toBe(1);
			expect(r.stderr).toContain("WORKTREE_PATH_REQUIRED");
			expect(r.stderr).toContain(`contract must contain ${worktree}\n`);
			expect(r.stdout).toBe("");
		}
		fs.writeFileSync(prompt, `Work on #12, lane platform. Worktree ${worktree}-other, detached at origin/main abc123; branch feat/t1. Follow AGENTS.md.\n`);
		expect(w.run("spawn-worker.sh", args).stderr).toContain("WORKTREE_PATH_REQUIRED");
		expect(fs.readdirSync(w.runtime)).toEqual([]);
		expect(fs.existsSync(w.worktrees)).toBe(false);
	});

	test("accepts a sibling worktree path and preserves the native prompt verbatim", () => {
		const w = world();
		w.fake("codex", "exit 1");
		w.fake("agy", "exit 1");
		const siblingWorktrees = path.join(w.root, "sibling repo-worktrees");
		const worktree = path.join(siblingWorktrees, "t1");
		git(w.repo, "worktree", "add", "--detach", worktree, "origin/main");
		const prompt = path.join(w.root, "prompt.md");
		const contract = `Work on #12, lane platform. Worktree ${worktree}, detached at origin/main abc123; branch feat/t1. Follow AGENTS.md.`;
		fs.writeFileSync(prompt, contract);
		const session = path.basename(w.root);
		const marker = path.join("/tmp/cc-session-roles", session);
		fs.mkdirSync(path.dirname(marker), { recursive: true });
		fs.writeFileSync(marker, "pm-cc-platform\n");
		try {
			const r = w.run("spawn-worker.sh", ["--task", "t1", "--lane", "platform", "--class", "docs", "--size", "s", "--prompt-file", prompt], {
				env: { AGENT_WORKTREES_DIR: siblingWorktrees, AGENT_DRAW_SEED: "x", CLAUDE_CODE_SESSION_ID: session },
			});
			expect(r.status).toBe(0);
			expect(r.stdout).toContain(`worktree=${worktree} prompt=`);
			const record = path.join(w.runtime, "run-records", "t1");
			expect(fs.readFileSync(path.join(record, "prompt"), "utf-8")).toBe(contract);
			expect(fs.readFileSync(path.join(record, "role"), "utf-8")).toBe("pm-cc-platform\n");

			w.fake("gh", `case "$1 $2" in
				"label create") [ "$3:$4:$5" = "role:pm-cc-platform:--repo:fixture/repo" ] ;;
				"pr create") printf '%s\\n' "$@" ;;
				*) exit 1 ;;
			esac`);
			const pr = w.run("../bgh/bgh", ["pr", "create", "-R", "fixture/repo"], {
				cwd: worktree, env: { GH_TOKEN: "fixture" },
			});
			expect(pr.status).toBe(0);
			expect(pr.stdout.trim().split("\n")).toEqual([
				"pr", "create", "-R", "fixture/repo", "--label", "lane:platform", "--label", "role:pm-cc-platform",
			]);
		} finally {
			fs.rmSync(marker, { force: true });
		}
	});

	test("draws a cell and counts the running workers against the caps", () => {
		const w = world();
		w.fake("codex", "exit 1");
		w.fake("agy", "exit 1");
		const prompt = path.join(w.root, "prompt.md");
		fs.writeFileSync(prompt, `Work on #12, lane platform. Worktree ${w.worktrees}/t1, detached at origin/main abc123; branch feat/t1. Follow AGENTS.md.\n`);
		const child = spawn("sleep", ["30"], { stdio: "ignore" });
		const sleeper = String(child.pid);
		try {
			const rec = spawnSync("bash", [path.join(here, "../worker-draw/record.sh"), path.join(w.runtime, "run-records", "busy"), "--pid", sleeper, "--provider", "claude", "--agent", "worker"], { env: w.env, encoding: "utf-8" });
			expect(rec.status).toBe(0);
			const r = w.run("spawn-worker.sh", ["--dry-run", "--task", "t1", "--class", "docs", "--size", "s", "--prompt-file", prompt], { env: { AGENT_DRAW_SEED: "x" } });
			expect(r.status).toBe(0);
			expect(r.stderr).toContain("caps claude 1/2, codex 0/2, antigravity 0/2, total 1/3 busy");
			expect(r.stdout.split("\n")[0]).toMatch(/^ant:/);
		} finally {
			child.kill();
		}
	});
});

describe("child runners", () => {
	const setup = () => {
		const w = world();
		const cwd = path.join(w.worktrees, "child-task");
		fs.mkdirSync(cwd, { recursive: true });
		const prompt = path.join(w.root, "prompt.md");
		fs.writeFileSync(prompt, "Work on #9\n");
		return { w, cwd, prompt, out: path.join(w.runtime, "run-records", "child-task") };
	};

	test("codex-child runs, resumes and waits; the run lands in model-runs", async () => {
		const { w, cwd, prompt, out } = setup();
		w.fake(
			"codex",
			`case "$*" in
  "login status"*) exit 0 ;;
  *"mcp list --json"*) echo '[]'; exit 0 ;;
  "exec resume --help") exit 0 ;;
esac
cat > "$CODEX_STDIN"
last=""
while [ $# -gt 0 ]; do [ "$1" = -o ] && last="$2"; shift; done
echo done > "$last"
echo '{"type":"thread.started","thread_id":"th-1"}'
echo '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":2,"output_tokens":3}}'`,
		);
		const env = { CODEX_STDIN: path.join(w.root, "codex-stdin") };
		const args = ["--model", oaiModel, "--agent", "worker-low", "--effort", "low", "--cwd", cwd, "--prompt-file", prompt, "--out", out];
		const started = w.run("codex-child.sh", ["run", ...args], { env });
		expect(started.status).toBe(0);
		expect(started.stdout.trim()).toBe(out);
		await finished(out);
		const waited = w.run("codex-child.sh", ["wait", out, "--max-wait", "60"], { env });
		expect(waited.stdout).toContain("done exit=0");
		const first = rows(w.state);
		expect(first).toHaveLength(1);
		expect(first[0]).toMatchObject({ kind: "run", provider: "oai", role: "worker", run_id: "th-1", tokens_in: 10, tokens_out: 3, status: "stopped" });
		const resumed = w.run("codex-child.sh", ["run", ...args, "--resume", "th-1"], { env });
		expect(resumed.status).toBe(0);
		await finished(out);
		expect(w.run("codex-child.sh", ["wait", out, "--max-wait", "60"], { env }).stdout).toContain("done exit=0");
		expect(rows(w.state)).toHaveLength(2);
		const result = JSON.parse(w.run("codex-child.sh", ["result", out]).stdout);
		expect(result).toMatchObject({ exit: 0, session_id: "th-1", result: "done\n" });
	});

	test("claude-child runs, resumes and waits; the run lands in model-runs", async () => {
		const { w, cwd, prompt, out } = setup();
		w.fake(
			"claude",
			`cat > /dev/null
echo "$*" > "$CLAUDE_ARGS"
echo '{"result":"done","session_id":"s-1","num_turns":1,"duration_ms":1000,"usage":{"input_tokens":5,"output_tokens":2}}'`,
		);
		const argsFile = path.join(w.root, "claude-args");
		const env = { CLAUDE_ARGS: argsFile, AGENT_CLAUDE_ALLOWED_TOOLS_EXTRA: "Bash(make *)" };
		const args = ["--model", antModel, "--agent", "worker-low", "--effort", "low", "--cwd", cwd, "--prompt-file", prompt, "--out", out];
		expect(w.run("claude-child.sh", ["run", ...args, "--resume", "s-0"], { env }).status).toBe(0);
		await finished(out);
		const waited = w.run("claude-child.sh", ["wait", out], { env });
		expect(waited.stdout).toContain("done exit=0");
		const passed = fs.readFileSync(argsFile, "utf-8");
		expect(passed).toContain("--resume s-0");
		expect(passed).toContain("Bash(make *)");
		expect(rows(w.state)).toHaveLength(1);
		expect(rows(w.state)[0]).toMatchObject({ kind: "run", provider: "ant", run_id: "s-1", tokens_out: 2 });
	});

	test("a second run in a live record is refused", () => {
		const { w, cwd, prompt, out } = setup();
		w.fake("claude", "cat > /dev/null\nsleep 20");
		const args = ["--model", antModel, "--agent", "worker-low", "--effort", "low", "--cwd", cwd, "--prompt-file", prompt, "--out", out];
		expect(w.run("claude-child.sh", ["run", ...args]).status).toBe(0);
		try {
			const again = w.run("claude-child.sh", ["run", ...args]);
			expect(again.status).not.toBe(0);
			expect(again.stderr).toContain("worker already running or queued");
		} finally {
			w.run("claude-child.sh", ["stop", out]);
		}
	});
});

describe("model-runs tl-return", () => {
	test("appends a tl_return row and refuses an unknown reason", () => {
		const w = world();
		const ok = w.run("model-runs.sh", ["tl-return", "feat/x", "--reason", "bounce"]);
		expect(ok.status).toBe(0);
		expect(rows(w.state)[0]).toMatchObject({ kind: "tl_return", branch: "feat/x", reason: "bounce" });
		const bad = w.run("model-runs.sh", ["tl-return", "feat/x", "--reason", "nope"]);
		expect(bad.stderr).toContain("Usage: model-runs.sh tl-return");
		expect(rows(w.state)).toHaveLength(1);
	});
});

describe("repos sharing one state", () => {
	test("tl-return takes the ticket of the branch in its own repo", () => {
		const w = world();
		git(w.repo, "remote", "set-url", "origin", "git@github.com:o/repo-a.git");
		const log = [
			{ kind: "run", role: "worker", branch: "feat/setup", ticket: 41, repo: "repo-a" },
			{ kind: "run", role: "worker", branch: "feat/setup", ticket: 83, repo: "repo-b" },
		];
		fs.writeFileSync(path.join(w.state, "model-runs.jsonl"), log.map((r) => JSON.stringify(r)).join("\n") + "\n");
		expect(w.run("model-runs.sh", ["tl-return", "feat/setup", "--reason", "stop"]).status).toBe(0);
		expect(rows(w.state).at(-1)).toMatchObject({ kind: "tl_return", repo: "repo-a", ticket: 41 });
	});

	test("a dispatch onto a live run record leaves that record alone", () => {
		const w = world();
		const prompt = path.join(w.root, "prompt.md");
		fs.writeFileSync(prompt, `Work on #12, lane platform. Worktree ${w.worktrees}/setup, detached at origin/main abc123; branch feat/setup. Follow AGENTS.md.\n`);
		const child = spawn("sleep", ["30"], { stdio: "ignore" });
		const out = path.join(w.runtime, "run-records", "setup");
		try {
			const rec = spawnSync("bash", [path.join(here, "../worker-draw/record.sh"), out, "--pid", String(child.pid), "--provider", "claude", "--agent", "worker"], { env: w.env, encoding: "utf-8" });
			expect(rec.status).toBe(0);
			fs.writeFileSync(path.join(out, "class"), "docs\n");
			const r = w.run("spawn-worker.sh", ["--task", "setup", "--class", "tooling", "--size", "s", "--agent", "worker-low", "--gpt", oaiModel, "--prompt-file", prompt]);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain("worker already running or queued");
			expect(fs.readFileSync(path.join(out, "class"), "utf-8")).toBe("docs\n");
		} finally {
			child.kill();
		}
	});
});

describe("cleanup-worktrees", () => {
	test("a merged, idle worktree is a removal candidate in the dry run and is removed with --apply", () => {
		const w = world();
		w.fake("bgh", "echo");
		w.fake("gh", "exit 0");
		const made = w.run("worktree-create.sh", [], { input: '{"name":"old"}' });
		const wt = made.stdout.trim();
		const old = Date.now() / 1000 - 3 * 3600;
		fs.utimesSync(path.join(wt, ".git"), old, old);
		const dry = w.run("cleanup-worktrees.sh", []);
		expect(dry.status).toBe(0);
		expect(dry.stdout).toContain(`${wt}\tREMOVE-ANCESTOR\tWOULD-REMOVE`);
		expect(fs.existsSync(wt)).toBe(true);
		const applied = w.run("cleanup-worktrees.sh", ["--apply"]);
		expect(applied.stdout).toContain(`${wt}\tREMOVE-ANCESTOR\tREMOVED`);
		expect(fs.existsSync(wt)).toBe(false);
	});

	test("a dirty worktree's patch is named after its checkout too", () => {
		const w = world();
		w.fake("bgh", "echo");
		w.fake("gh", "exit 0");
		const wt = w.run("worktree-create.sh", [], { input: '{"name":"dirty"}' }).stdout.trim();
		fs.writeFileSync(path.join(wt, "a.txt"), "changed\n");
		const old = Date.now() / 1000 - 3 * 3600;
		fs.utimesSync(path.join(wt, ".git"), old, old);
		const applied = w.run("cleanup-worktrees.sh", ["--apply"]);
		expect(applied.stdout).toContain(`${wt}\tPATCH-REMOVE-ANCESTOR\tPATCH-REMOVE`);
		const patches = fs.readdirSync(path.join(w.state, "abandoned-patches"));
		expect(patches).toHaveLength(1);
		expect(patches[0]).toMatch(/^proj-dirty-[0-9a-f]{8}\.patch$/);
	});
});

describe("review commands", () => {
	test("runs a plain review and reuses the child-published verdict", () => {
		const w = world();
		const base = git(w.repo, "rev-parse", "HEAD");
		git(w.repo, "switch", "-c", "feat/review");
		fs.writeFileSync(path.join(w.repo, "a.txt"), "changed\n");
		git(w.repo, "commit", "-am", "change");
		const head = git(w.repo, "rev-parse", "HEAD");
		const reviewDir = path.join(w.repo, ".git");
		const verdict = path.join(reviewDir, ".review-verdicts", `${head}-${base}-code.md`);
		const brief = path.join(reviewDir, ".review-briefs", `${head}-${base}-code.md`);
		const bin = path.join(w.root, "bin");
		expect(w.run("install.sh", [], { env: { BIN_DIR: bin } }).status).toBe(0);
		w.fake("claude", `cat > /dev/null
printf '%s\\n' '{"result":"PASS\\nConsumers:\\n- none","session_id":"test"}'`);
		const run = () => spawnSync(path.join(bin, "spawn-reviewer"), [
			"--sync", "--sha", head, "--cwd", "proj", "--provider", "claude", "--wait", "20",
		], { cwd: w.root, encoding: "utf-8", env: { ...w.env, AGENT_AUTHOR: "gpt", AGENT_AUTHOR_MODEL: "" } });
		const first = run();
		expect(first.stderr).toBe("");
		expect(first.status).toBe(0);
		expect(first.stdout).toContain(verdict);
		expect(fs.readFileSync(brief, "utf-8")).toContain("+changed");
		expect(fs.readFileSync(brief, "utf-8")).not.toContain("review-checklist.md");
		expect(fs.readFileSync(verdict, "utf-8")).toMatch(/^PASS\nclaude\/[^\n]+ via claude-child\nConsumers:/);
		expect(run().status).toBe(0);
		expect(rows(w.state).filter((row) => row.role === "reviewer")).toHaveLength(1);
	});

	test("filters a named focus by its pathspecs and marks only after its PASS", () => {
		const w = world();
		const base = git(w.repo, "rev-parse", "HEAD");
		git(w.repo, "switch", "-c", "feat/focused");
		fs.mkdirSync(path.join(w.repo, "scripts"));
		fs.writeFileSync(path.join(w.repo, "scripts/review-focuses.sh"), "printf 'audit\\ta.txt\\naudit\\tb.txt\\n'\n");
		fs.writeFileSync(path.join(w.repo, "scripts/review-grep.sh"), "echo scan-result\n");
		fs.writeFileSync(path.join(w.repo, "a.txt"), "first file\n");
		fs.writeFileSync(path.join(w.repo, "b.txt"), "second file\n");
		git(w.repo, "add", ".");
		git(w.repo, "commit", "-m", "focused change");
		const head = git(w.repo, "rev-parse", "HEAD");
		const bin = path.join(w.root, "bin");
		expect(w.run("install.sh", [], { env: { BIN_DIR: bin } }).status).toBe(0);
		w.fake("claude", "exit 1");
		const review = (name: string, args: string[]) => spawnSync(path.join(bin, name), args, {
			cwd: w.repo, encoding: "utf-8", env: { ...w.env, AGENT_AUTHOR: "gpt", AGENT_AUTHOR_MODEL: "", BRANCH_BASE: base },
		});
		expect(review("review-focuses", [base, head]).stdout).toBe("audit\ta.txt\naudit\tb.txt\n");
		const brief = review("spawn-reviewer", ["--dry-run", "--sync", "--cwd", ".", "--sha", head, "--provider", "claude"]);
		expect(brief.status).toBe(0);
		const key = `${head}-${base}`;
		const briefs = path.join(w.repo, ".git/.review-briefs");
		const contents = fs.readFileSync(path.join(briefs, `${key}-audit.md`), "utf-8");
		expect(contents).toContain("+first file");
		expect(contents).toContain("+second file");
		expect(contents).not.toContain("diff --git a/scripts/");
		expect(fs.readFileSync(path.join(briefs, `${key}-added-lines.txt`), "utf-8")).toBe("scan-result\n");
		expect(review("review-mark", ["feat/focused"]).stderr).toContain("missing audit PASS");
		const response = path.join(w.root, "response.md");
		fs.writeFileSync(response, "PASS\nConsumers:\n- none\n");
		expect(review("write-verdict", [head, base, "audit", response]).status).toBe(0);
		expect(review("review-mark", ["feat/focused"]).status).toBe(0);
		expect(rows(w.state).at(-1)).toMatchObject({ kind: "review", sha: head, rounds: 1, blocks: 0 });
		expect(fs.readFileSync(path.join(w.repo, ".git/.review-gate/feat__focused"), "utf-8").trim()).toBe(head);
	});
});

test("review-claude gives a restricted reviewer its inputs in a repo without rule files", () => {
	const w = world();
	const base = git(w.repo, "rev-parse", "HEAD");
	const checkout = path.join(w.root, "native");
	git(w.repo, "worktree", "add", "-b", "feat/native", checkout);
	fs.writeFileSync(path.join(checkout, "a.txt"), "native change\n");
	git(checkout, "commit", "-am", "change");
	const head = git(checkout, "rev-parse", "HEAD");
	const contract = path.join(w.root, "contract.md");
	const comm = path.join(w.root, "comm.md");
	fs.writeFileSync(contract, "Review the committed change.\n");
	fs.writeFileSync(comm, "Return the verdict.\n");
	w.fake("claude", `set -euo pipefail
if [[ "$*" == "auth status --json" ]]; then
	echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max","apiProvider":"firstParty"}'
	exit
fi
run="" prompt="" session="" restricted=""
while [[ $# -gt 0 ]]; do
	case "$1" in
		--add-dir) run="$2"; shift ;;
		--session-id) session="$2"; shift ;;
		--restricted) restricted=1 ;;
		-p) prompt="$2"; shift ;;
	esac
	shift
done
[[ "$restricted" == 1 && "$run" == "$EXPECTED_REVIEW_ROOT/$session" ]]
test -s "$run/diff.patch"
test -s "$run/rules/comm.md"
mkdir -p "$CLAUDE_CONFIG_DIR/projects/fixture"
jq -cn --arg session "$session" --arg cwd "$PWD" --arg prompt "$prompt" '
	{type:"user", sessionId:$session, cwd:$cwd, message:{content:$prompt}},
	{type:"assistant", sessionId:$session, cwd:$cwd, effort:"high", message:{model:"claude-sonnet-test"}},
	{type:"agent-setting", sessionId:$session, agentSetting:"codex-reviewer"}
' > "$CLAUDE_CONFIG_DIR/projects/fixture/$session.jsonl"
jq -cn --arg session "$session" '{
	session_id:$session, is_error:false, subtype:"success", modelUsage:{"claude-sonnet-test":{provider:"firstParty"}},
	result:"PASS", structured_output:{status:"PASS", consumers:[], findings:[], not_built_yet:[]}
}'`);
	const bin = path.join(w.root, "bin");
	expect(w.run("install.sh", [], { env: { BIN_DIR: bin } }).status).toBe(0);
	const common = path.join(w.repo, ".git");
	const native = spawnSync(path.join(bin, "review-claude"), [
		"--focus", "code", "--worktree", checkout, "--base-sha", base, "--rules-sha", base,
		"--reviewed-sha", head, "--contract-file", contract, "--comm-file", comm,
	], {
		cwd: w.repo, encoding: "utf-8",
		env: {
			...w.env, AGENT_AUTHOR: "gpt", AGENT_AUTHOR_MODEL: "",
			CLAUDE_CONFIG_DIR: path.join(w.root, "claude-config"),
			EXPECTED_REVIEW_ROOT: path.join(common, ".review-claude", head, "code"),
		},
	});
	expect(native.stderr).toBe("");
	expect(native.status).toBe(0);
	expect(JSON.parse(native.stdout)).toMatchObject({ status: "PASS", reviewed_sha: head });
	const verdict = path.join(common, ".review-verdicts", `${head}-${base}-code.md`);
	expect(fs.readFileSync(verdict, "utf-8")).toMatch(/^PASS\n.*"provider":"anthropic".*"model":"claude-sonnet-test"/);
});
