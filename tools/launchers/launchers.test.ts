import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

setDefaultTimeout(30000);

const here = import.meta.dir;
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "launchers-")));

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

describe("spawn-worker --dry-run", () => {
	test("draws a cell and counts the running workers against the caps", () => {
		const w = world();
		w.fake("codex", "exit 1");
		w.fake("agy", "exit 1");
		const prompt = path.join(w.root, "prompt.md");
		fs.writeFileSync(prompt, "Work on #12\n");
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
		fs.writeFileSync(prompt, "Work on #12\n");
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
