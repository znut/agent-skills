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
		AGENT_PROVIDERS_DIR: "",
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
		const agents = path.join(w.home, ".claude", "agents");
		fs.mkdirSync(agents, { recursive: true });
		for (const effort of ["low", "medium", "high", "xhigh"]) fs.writeFileSync(path.join(agents, `worker-${effort}.md`), "");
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
				"pr create") printf '%s\\n' "$@" ;;
				"label create") ;;
				*) exit 1 ;;
			esac`);
			const pr = w.run("../bgh/bgh", ["pr", "create", "-R", "fixture/repo"], {
				cwd: worktree, env: { GH_TOKEN: "fixture" },
			});
			expect(pr.status).toBe(0);
			expect(pr.stdout.trim().split("\n")).toEqual([
				"pr", "create", "-R", "fixture/repo", "--label", "lane:platform",
			]);
		} finally {
			fs.rmSync(marker, { force: true });
		}
	});

	test("a Claude draw outside Claude Code runs through claude-child and is logged with its task", async () => {
		const w = world();
		w.fake("codex", "exit 1");
		w.fake("agy", "exit 1");
		w.fake("claude", `cat > /dev/null
echo '{"result":"status: pass","session_id":"s-1","num_turns":1,"duration_ms":1000,"usage":{"input_tokens":5,"output_tokens":2}}'`);
		const prompt = path.join(w.root, "contract");
		fs.writeFileSync(prompt, `Work on #13, lane platform. Worktree ${w.worktrees}/t2, detached at origin/main abc123; branch feat/t2. Follow AGENTS.md.`);
		const r = w.run("spawn-worker.sh", ["--task", "t2", "--lane", "platform", "--class", "docs", "--size", "s", "--prompt-file", prompt], {
			env: { AGENT_DRAW_SEED: "x", CODEX_THREAD_ID: "codex-session" },
		});
		expect(r.status).toBe(0);
		expect(r.stdout).toContain("claude out=");
		expect(r.stdout).not.toContain("native agent=");
		await finished(path.join(w.runtime, "run-records", "t2"));
		expect(rows(w.state).at(-1)).toMatchObject({ kind: "run", provider: "ant", task: "t2", ticket: 13 });
	});

	test("in a repo without agent files or the GitHub poller, Claude Code runs a plain claude and same-spec work waits for the run", async () => {
		const w = world();
		w.fake("codex", "exit 1");
		w.fake("agy", "exit 1");
		w.fake("claude", `cat > /dev/null
echo "$*" > "$AGENT_STATE_DIR/args-$(basename "$PWD")"
while [ ! -f "$AGENT_STATE_DIR/finish-$(basename "$PWD")" ]; do /bin/sleep 0.05; done
echo '{"result":"status: pass","session_id":"s-1","num_turns":1,"duration_ms":1000,"usage":{"input_tokens":5,"output_tokens":2}}'`);
		const record = (task: string) => path.join(w.runtime, "run-records", task);
		const started = async (task: string) => {
			for (let i = 0; i < 400 && !fs.existsSync(path.join(w.state, `args-${task}`)); i++) await Bun.sleep(50);
			return fs.readFileSync(path.join(w.state, `args-${task}`), "utf-8");
		};
		const dispatch = (task: string) => {
			const prompt = path.join(w.root, `${task}.md`);
			fs.writeFileSync(prompt, `Work on docs/specs/a.md, lane app. Worktree ${w.worktrees}/${task}, detached at origin/main abc123; branch feat/${task}. Follow AGENTS.md.`);
			const r = w.run("spawn-worker.sh", ["--task", task, "--class", "docs", "--size", "s", "--prompt-file", prompt], {
				env: { AGENT_DRAW_SEED: "x", CLAUDE_CODE_SESSION_ID: path.basename(w.root) },
			});
			expect(r.status).toBe(0);
			expect(r.stdout).not.toContain("native agent=");
			return r;
		};
		dispatch("one");
		const args = await started("one");
		expect(args).toContain("--effort ");
		expect(args).not.toContain("--agent ");
		expect(models.ant.map((m: { id: string }) => m.id)).toContain(args.match(/--model (\S+)/)?.[1]);
		dispatch("two");
		expect(fs.existsSync(path.join(w.state, "args-two"))).toBe(false);
		fs.writeFileSync(path.join(w.state, "finish-one"), "");
		await finished(record("one"));
		await started("two");
		fs.writeFileSync(path.join(w.state, "finish-two"), "");
		await finished(record("two"));
		expect(rows(w.state).filter((r) => r.kind === "run").map((r) => r.task)).toEqual(["one", "two"]);
	}, 60_000);

	test("a new machine without a caps file dispatches, and a repo without commits says what to do", async () => {
		const w = world();
		w.fake("codex", "exit 1");
		w.fake("agy", "exit 1");
		w.fake("claude", `cat > /dev/null\necho '{"result":"status: pass","session_id":"s-1","num_turns":1,"duration_ms":1,"usage":{}}'`);
		fs.rmSync(path.join(w.home, ".config", "agent-tools", "worker-caps.json"));
		const prompt = path.join(w.root, "prompt.md");
		const args = (task: string) => ["--task", task, "--class", "docs", "--size", "s", "--prompt-file", prompt];
		fs.writeFileSync(prompt, `Work on docs/a.md. Worktree ${w.worktrees}/one, detached at main x; branch feat/one. Follow AGENTS.md.`);
		const first = w.run("spawn-worker.sh", args("one"));
		expect(first.stderr).toContain("claude 1/3 · total 1/6");
		expect(first.status).toBe(0);
		await finished(path.join(w.runtime, "run-records", "one"));
		const empty = path.join(w.root, "empty");
		fs.mkdirSync(empty);
		git(empty, "init", "-b", "main");
		fs.writeFileSync(prompt, `Work on docs/a.md. Worktree ${w.root}/trees/two, detached at main x; branch feat/two. Follow AGENTS.md.`);
		const none = w.run("spawn-worker.sh", args("two"), { cwd: empty, env: { AGENT_WORKTREES_DIR: `${w.root}/trees` } });
		expect(none.status).not.toBe(0);
		expect(none.stderr).toContain("no commits yet; make a first commit");
	}, 30_000);

	describe("a worker runs as the session's own subagent only for the session's provider", () => {
		const session = (o: { harness: "claude" | "codex" | "shell"; draw: "claude" | "codex"; hooks?: boolean; sandbox?: string }) => {
			const w = world();
			const caps = { claude: 0, codex: 0, antigravity: 0, total: 2, [o.draw]: 2 };
			fs.writeFileSync(path.join(w.home, ".config/agent-tools/worker-caps.json"), JSON.stringify(caps));
			w.fake("agy", "exit 1");
			w.fake("claude", `cat > /dev/null\necho '{"result":"status: pass","session_id":"s-1","num_turns":1,"duration_ms":1,"usage":{}}'`);
			const codexHome = path.join(w.home, ".codex");
			fs.mkdirSync(path.join(w.home, ".claude"), { recursive: true });
			fs.mkdirSync(path.join(codexHome, "sessions/2026/12/22"), { recursive: true });
			if (o.hooks !== false) {
				fs.writeFileSync(path.join(w.home, ".claude/settings.json"), JSON.stringify({ hooks: { SubagentStop: [{ matcher: "general-purpose", hooks: [{ command: "model-runs.sh subagent-stop" }] }] } }));
				fs.writeFileSync(path.join(codexHome, "config.toml"), `[hooks.state."${codexHome}/hooks.json:subagent_stop:0:0"]\n`);
			}
			fs.writeFileSync(path.join(codexHome, "sessions/2026/12/22/rollout-x-thread-1.jsonl"),
				JSON.stringify({ type: "turn_context", payload: { sandbox_policy: { type: o.sandbox ?? "danger-full-access" } } }) + "\n");
			const prompt = path.join(w.root, "prompt.md");
			fs.writeFileSync(prompt, `Work on docs/a.md. Worktree ${w.worktrees}/one-task, detached at main x; branch feat/one. Follow AGENTS.md.`);
			// The Codex child and the Codex session are both found by the name of their program.
			const bin = path.join(w.root, "session");
			fs.mkdirSync(bin);
			fs.symlinkSync(spawnSync("bash", ["-c", "command -v bash"], { encoding: "utf-8" }).stdout.trim(), path.join(bin, "codex"));
			w.fake("codex", "[ \"$1\" = exec ] && cat > /dev/null\nexit 0");
			const command = `bash '${path.join(here, "spawn-worker.sh")}' --task one-task --class docs --size s --prompt-file '${prompt}'; exit $?`;
			return spawnSync(o.harness === "codex" ? path.join(bin, "codex") : "bash", ["-c", command], {
				cwd: w.repo, encoding: "utf-8", env: {
					...w.env, AGENT_OWNER_SESSION: "", CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: "",
					CLAUDE_CODE_SESSION_ID: o.harness === "claude" ? "session-1" : "", CODEX_THREAD_ID: o.harness === "codex" ? "thread-1" : "",
				},
			}).stdout;
		};
		test("same provider", () => {
			expect(session({ harness: "claude", draw: "claude" })).toMatch(/^native agent=general-purpose model=(haiku|sonnet|opus|fable) effort=(low|medium|high|xhigh) worktree=/m);
			expect(session({ harness: "codex", draw: "codex" })).toMatch(/^native agent=default model=gpt-\S+ effort=(low|medium|high|xhigh) task_name=one_task worktree=/m);
		}, 30_000);
		test("another provider, a sandboxed Codex, missing hooks and a plain shell use the script", () => {
			expect(session({ harness: "claude", draw: "codex" })).toMatch(/^gpt out=/m);
			expect(session({ harness: "codex", draw: "claude" })).toMatch(/^claude out=/m);
			expect(session({ harness: "codex", draw: "codex", sandbox: "workspace-write" })).toMatch(/^gpt out=/m);
			expect(session({ harness: "codex", draw: "codex", hooks: false })).toMatch(/^gpt out=/m);
			expect(session({ harness: "claude", draw: "claude", hooks: false })).toMatch(/^claude out=/m);
			expect(session({ harness: "shell", draw: "claude" })).toMatch(/^claude out=/m);
		}, 60_000);
	});

	test("the same ticket number in another repo does not queue, and each repo keeps its own log", async () => {
		const w = world();
		w.fake("codex", "exit 1");
		w.fake("agy", "exit 1");
		w.fake("claude", `cat > /dev/null
touch "$FIXTURE/started-$(basename "$PWD")"
while [ ! -f "$FIXTURE/finish" ]; do /bin/sleep 0.05; done
echo '{"result":"status: pass","session_id":"s-1","num_turns":1,"duration_ms":1000,"usage":{"input_tokens":5,"output_tokens":2}}'`);
		const other = path.join(w.root, "other");
		git(w.root, "clone", path.join(w.root, "origin.git"), other);
		const states = path.join(w.home, ".config/agent-tools/var/repos");
		const dispatch = (repo: string, task: string) => {
			const prompt = path.join(w.root, `${task}.md`);
			fs.writeFileSync(prompt, `Work on #12. Worktree ${repo}-worktrees/${task}, detached at origin/main abc123; branch feat/${task}. Follow AGENTS.md.`);
			const r = w.run("spawn-worker.sh", ["--task", task, "--class", "docs", "--size", "s", "--prompt-file", prompt], {
				cwd: repo, env: { AGENT_STATE_DIR: "", AGENT_WORKTREES_DIR: "", FIXTURE: w.root },
			});
			expect(r.status).toBe(0);
			return r;
		};
		dispatch(w.repo, "here");
		const second = dispatch(other, "there");
		expect(second.stdout).not.toContain("queued");
		expect(second.stderr).toContain("claude 2/2");
		fs.writeFileSync(path.join(w.root, "finish"), "");
		for (const task of ["here", "there"]) await finished(path.join(w.runtime, "run-records", task));
		const logs = fs.readdirSync(states).sort();
		expect(logs).toHaveLength(2);
		expect(logs.map((dir) => rows(path.join(states, dir)).map((r) => r.task))).toEqual([["there"], ["here"]]);
	}, 60_000);

	test("queues repeated tickets and explicit predecessors until their PRs are terminal", async () => {
		const w = world();
		const records = path.join(w.runtime, "run-records");
		const status = path.join(w.state, "gh-status", "status");
		fs.mkdirSync(status, { recursive: true });
		w.fake("sleep", 'if [ "$1" = 15 ]; then exec /bin/sleep 0.1; fi; exec /bin/sleep "$@"');
		w.fake("codex", `case "$*" in
  "login status") exit 0 ;;
  *"mcp list --json"*) echo '[]'; exit 0 ;;
esac
cat >/dev/null
task=$(basename "$PWD")
while [ ! -f "$AGENT_STATE_DIR/finish-$task" ]; do /bin/sleep 0.05; done
echo '{"type":"thread.started","thread_id":"fixture"}'`);
		const out = (task: string) => path.join(records, task);
		const file = (task: string, name: string) => fs.existsSync(path.join(out(task), name));
		const waitForStart = async (task: string) => {
			for (let i = 0; i < 150 && !file(task, "start-epoch"); i++) await Bun.sleep(50);
			expect(file(task, "start-epoch")).toBe(true);
		};
		const finish = async (task: string) => {
			fs.writeFileSync(path.join(w.state, `finish-${task}`), "");
			await finished(out(task));
			expect(file(task, "done")).toBe(true);
		};
		const snapshot = (number: number, task: string, state: string, updatedAt = new Date().toISOString().replace(/\.\d+Z$/, "Z")) => {
			const target = path.join(status, `pr-${number}.json`);
			fs.writeFileSync(`${target}.tmp`, JSON.stringify({ number, state, branch: `feat/${task}`, updatedAt }));
			fs.renameSync(`${target}.tmp`, target);
		};
		const dispatch = (task: string, ticket: number, ...extra: string[]) => {
			const prompt = path.join(w.root, `${task}.md`);
			fs.writeFileSync(prompt, `Work on #${ticket}, lane platform. Worktree ${w.worktrees}/${task}, detached at origin/main abc123; branch feat/${task}. Follow AGENTS.md.\n`);
			const r = w.run("spawn-worker.sh", ["--task", task, "--class", "docs", "--size", "s",
				"--agent", "worker-low", "--gpt", oaiModel, "--prompt-file", prompt, ...extra]);
			expect(r.stderr).not.toContain("error:");
			expect(r.status).toBe(0);
			return r.stdout.trim();
		};
		try {
			snapshot(11, "first", "MERGED", "2020-01-01T00:00:00Z");
			expect(dispatch("first", 12)).not.toEndWith("queued");
			await waitForStart("first");
			expect(dispatch("second", 12)).toEndWith("queued");
			expect(dispatch("third", 13, "--after", "second")).toEndWith("queued");
			await finish("first");
			snapshot(21, "first", "OPEN");
			await Bun.sleep(250);
			expect(file("second", "start-epoch")).toBe(false);
			expect(file("third", "start-epoch")).toBe(false);
			snapshot(21, "first", "MERGED");
			await waitForStart("second");
			await finish("second");
			expect(file("third", "start-epoch")).toBe(false);
			snapshot(22, "second", "CLOSED");
			await waitForStart("third");
			await finish("third");
		} finally {
			for (const task of ["first", "second", "third"]) {
				fs.writeFileSync(path.join(w.state, `finish-${task}`), "");
				if (file(task, "queue-pid")) w.run("codex-child.sh", ["stop", out(task)]);
				if (file(task, "pid")) await finished(out(task));
			}
			fs.rmSync(w.root, { recursive: true, force: true });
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
		for (const tool of ["bun test *", "bash scripts/*", "scripts/*", "./scripts/*", "review-focuses *", "spawn-reviewer *"]) expect(passed).toContain(`Bash(${tool})`);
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
		expect(w.run("model-runs.sh", ["po_rework", "--help"]).stderr).toContain("Usage: model-runs.sh po_rework");
		expect(w.run("model-runs.sh", ["tl-return", "--help", "--reason", "bounce"]).stderr).toContain("Usage: model-runs.sh tl-return");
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
	const age = (worktree: string) => {
		const old = Date.now() / 1000 - 3 * 3600;
		fs.utimesSync(path.join(worktree, ".git"), old, old);
	};

	const worktree = (w: ReturnType<typeof world>, name: string, start = "HEAD") => {
		const target = path.join(w.worktrees, name);
		git(w.repo, "worktree", "add", "-b", name, target, start);
		age(target);
		return target;
	};

	const commitFile = (cwd: string, file: string, content: string) => {
		fs.writeFileSync(path.join(cwd, file), content);
		git(cwd, "add", file);
		git(cwd, "commit", "-m", file);
	};

	test("prints usage outside a checkout without a configured state directory", () => {
		const w = world();
		const help = w.run("cleanup-worktrees.sh", ["--help"], {
			cwd: w.home, env: { AGENT_STATE_DIR: "" },
		});
		expect(help.status).toBe(0);
		expect(help.stdout).toContain("--apply");
		expect(help.stdout).toContain("abandoned-patches/");
		expect(help.stdout).toContain("AGENT_WORKTREES_DIR");
	});

	test("a merged, idle worktree is a removal candidate in the dry run and is removed with --apply", () => {
		const w = world();
		const made = w.run("worktree-create.sh", [], { input: '{"name":"old"}' });
		const wt = made.stdout.trim();
		age(wt);
		const dry = w.run("cleanup-worktrees.sh", []);
		expect(dry.status).toBe(0);
		expect(dry.stdout).toContain(`${wt}\tREMOVE-ANCESTOR\tWOULD-REMOVE`);
		expect(fs.existsSync(wt)).toBe(true);
		git(w.repo, "remote", "remove", "origin");
		const applied = w.run("cleanup-worktrees.sh", ["--apply"]);
		expect(applied.stdout).toContain(`${wt}\tREMOVE-ANCESTOR\tREMOVED`);
		expect(fs.existsSync(wt)).toBe(false);
	});

	test("a dirty worktree's patch is named after its checkout too", () => {
		const w = world();
		const wt = w.run("worktree-create.sh", [], { input: '{"name":"dirty"}' }).stdout.trim();
		fs.writeFileSync(path.join(wt, "a.txt"), "changed\n");
		fs.writeFileSync(path.join(wt, "untracked.bin"), Buffer.from([0, 255]));
		age(wt);
		const applied = w.run("cleanup-worktrees.sh", ["--apply"]);
		expect(applied.stdout).toContain(`${wt}\tPATCH-REMOVE-ANCESTOR\tPATCH-REMOVE`);
		const patchDir = path.join(w.state, "abandoned-patches");
		const patches = fs.readdirSync(patchDir);
		expect(patches).toHaveLength(1);
		expect(patches[0]).toMatch(/^proj-dirty-[0-9a-f]{8}\.patch$/);
		git(w.repo, "apply", path.join(patchDir, patches[0]));
		expect(fs.readFileSync(path.join(w.repo, "untracked.bin"))).toEqual(Buffer.from([0, 255]));
	});

	test("keeps dirty work when the patch would omit local data", () => {
		const w = world();
		const large = worktree(w, "large");
		fs.writeFileSync(path.join(large, "untracked.bin"), Buffer.alloc(1048576));
		const mixed = worktree(w, "mixed");
		fs.writeFileSync(path.join(mixed, "a.txt"), "staged\n");
		git(mixed, "add", "a.txt");
		fs.writeFileSync(path.join(mixed, "a.txt"), "a\n");
		const applied = w.run("cleanup-worktrees.sh", ["--apply"]);
		expect(applied.status).toBe(0);
		for (const target of [large, mixed]) {
			expect(applied.stdout).toContain(`${target}\tPATCH-REMOVE-ANCESTOR\tSKIP (patch write failed)`);
			expect(fs.existsSync(target)).toBe(true);
		}
	});

	test("removes local squash and cherry-picks and a pushed ancestor, and retains unsaved commits", () => {
		const w = world();
		const squash = worktree(w, "squash");
		commitFile(squash, "squash.txt", "first\n");
		commitFile(squash, "squash.txt", "first\nsecond\n");
		const cherry = worktree(w, "cherry");
		commitFile(cherry, "cherry.txt", "picked\n");
		const unsaved = worktree(w, "unsaved");
		commitFile(unsaved, "unsaved.txt", "local only\n");
		const reverted = worktree(w, "reverted");
		commitFile(reverted, "reverted.txt", "local only, even with an empty net patch\n");
		git(reverted, "revert", "--no-edit", "HEAD");

		const side = worktree(w, "side");
		commitFile(side, "squash.txt", "first\nsecond\n");
		const merged = worktree(w, "with-merge");
		git(merged, "merge", "--no-ff", "--no-edit", "side");

		const pushed = worktree(w, "pushed");
		commitFile(pushed, "pushed.txt", "pushed\n");
		const pushedHead = git(pushed, "rev-parse", "HEAD");
		commitFile(pushed, "pushed.txt", "pushed again\n");
		const mirror = path.join(w.root, "mirror.git");
		git(w.root, "init", "--bare", mirror);
		git(w.repo, "remote", "add", "mirror", mirror);
		git(pushed, "push", "mirror", "HEAD:refs/heads/published");
		git(pushed, "reset", "--hard", pushedHead);

		git(w.repo, "merge", "--squash", "squash");
		git(w.repo, "commit", "-m", "squash");
		git(w.repo, "cherry-pick", "cherry");
		commitFile(w.repo, "squash.txt", "edited since squash\n");
		commitFile(w.repo, "cherry.txt", "edited since cherry-pick\n");

		const applied = w.run("cleanup-worktrees.sh", ["--apply"]);
		expect(applied.status).toBe(0);
		for (const [target, rule] of [[squash, "PATCH-IN-MAIN"], [cherry, "PATCH-IN-MAIN"], [pushed, "ON-REMOTE"]]) {
			expect(applied.stdout).toContain(`${target}\tREMOVE-${rule}\tREMOVED`);
			expect(fs.existsSync(target)).toBe(false);
		}
		for (const target of [unsaved, reverted, merged]) {
			expect(applied.stdout).toContain(`${target}\tREPORT-UNSAVED\tREPORT`);
			expect(fs.existsSync(target)).toBe(true);
		}
	});

	test("retains a worktree when a Git safety check fails", () => {
		const w = world();
		const target = worktree(w, "candidate");
		commitFile(target, "candidate.txt", "already picked\n");
		const head = git(target, "rev-parse", "HEAD");
		commitFile(w.repo, "main.txt", "independent change\n");
		git(w.repo, "cherry-pick", head);
		const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
		w.fake("git", `if [[ "$3" == "$CLEANUP_TEST_FAIL" && "$*" == *"$CLEANUP_TEST_HEAD"* ]]; then
  exit 42
fi
exec "$CLEANUP_TEST_GIT" "$@"`);
		for (const check of ["merge-base", "for-each-ref", "rev-list", "cherry"]) {
			const applied = w.run("cleanup-worktrees.sh", ["--apply"], {
				env: { CLEANUP_TEST_GIT: realGit, CLEANUP_TEST_FAIL: check, CLEANUP_TEST_HEAD: head },
			});
			expect(applied.status).toBe(0);
			expect(applied.stdout).toContain(`${target}\tSKIP-CHECK-FAILED\tSKIP`);
			expect(fs.existsSync(target)).toBe(true);
		}
	});

	test("stops a process in a deleted worktree through a symlinked root", async () => {
		const w = world();
		const realRoot = path.join(w.root, "physical worktrees");
		const gone = path.join(realRoot, "gone worktree", "subdir");
		const kept = path.join(realRoot, "kept", "subdir");
		for (const dir of [gone, kept]) fs.mkdirSync(dir, { recursive: true });
		fs.symlinkSync(realRoot, w.worktrees);
		const orphan = spawn("sleep", ["60"], { cwd: gone });
		const live = spawn("sleep", ["60"], { cwd: kept });
		try {
			await Bun.sleep(1100);
			fs.rmSync(path.dirname(gone), { recursive: true });
			fs.rmdirSync(kept);
			const dry = w.run("cleanup-worktrees.sh", []);
			expect(dry.stdout).toContain(`orphan-pid\t${orphan.pid}\tWOULD-STOP`);
			expect(dry.stdout).not.toContain(`orphan-pid\t${live.pid}\t`);
			expect(orphan.signalCode).toBeNull();
			const cleanup = Bun.spawn(["bash", path.join(here, "cleanup-worktrees.sh"), "--apply"], {
				cwd: w.repo, env: w.env, stdout: "pipe", stderr: "pipe",
			});
			const output = await new Response(cleanup.stdout).text();
			expect(await cleanup.exited).toBe(0);
			expect(output).toContain(`orphan-pid\t${orphan.pid}\tSTOPPED`);
			expect(orphan.signalCode).toBe("SIGTERM");
			expect(live.signalCode).toBeNull();
		} finally {
			orphan.kill();
			live.kill();
		}
	});

	test("archives and removes unsaved worktrees after 7 days and sweeps extra worktree dirs", () => {
		const w = world();
		const expired = worktree(w, "expired-unsaved");
		commitFile(expired, "old.txt", "forgotten commit\n");
		const eightDaysAgo = Date.now() / 1000 - 8 * 86400;
		fs.utimesSync(path.join(expired, ".git"), eightDaysAgo, eightDaysAgo);

		const extraRoot = path.join(w.root, "codex-worktrees");
		const extraSlot = path.join(extraRoot, "slot-1");
		const extraWt = path.join(extraSlot, "proj");
		fs.mkdirSync(extraSlot, { recursive: true });
		git(w.repo, "worktree", "add", "--detach", extraWt, "HEAD");
		age(extraWt);

		const applied = w.run("cleanup-worktrees.sh", ["--apply"], {
			env: { AGENT_WORKTREES_EXTRA_DIRS: extraRoot },
		});
		expect(applied.status).toBe(0);
		expect(applied.stdout).toContain(`${expired}\tPATCH-REMOVE-EXPIRED\tPATCH-REMOVE`);
		expect(fs.existsSync(expired)).toBe(false);
		expect(applied.stdout).toContain(`${extraWt}\tREMOVE-ANCESTOR\tREMOVED`);
		expect(fs.existsSync(extraWt)).toBe(false);
		expect(fs.existsSync(extraSlot)).toBe(false);

		const patches = fs.readdirSync(path.join(w.state, "abandoned-patches"));
		expect(patches.some((f) => f.includes("expired-unsaved") && f.endsWith(".expired.patch"))).toBe(true);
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
		], { cwd: w.root, encoding: "utf-8", env: w.env });
		const first = run();
		expect(first.stderr).toBe("");
		expect(first.status).toBe(0);
		expect(first.stdout).toContain(verdict);
		expect(fs.readFileSync(brief, "utf-8")).toContain("+changed");
		expect(fs.readFileSync(brief, "utf-8")).not.toContain("review-checklist.md");
		expect(fs.readFileSync(verdict, "utf-8")).toMatch(/^PASS\nclaude\/[^\n]+ via claude-child\nConsumers:/);
		expect(rows(w.state).filter((row) => row.kind === "review")).toMatchObject([{ branch: "feat/review", sha: head, rounds: 1, blocks: 0 }]);
		expect(run().status).toBe(0);
		expect(rows(w.state).filter((row) => row.role === "reviewer")).toHaveLength(1);
		expect(rows(w.state).filter((row) => row.kind === "review")).toHaveLength(1);
	});

	test("an unusable verdict ends the wait, and the retry accepts consumers on one line", () => {
		const w = world();
		git(w.repo, "switch", "-c", "feat/verdict");
		fs.writeFileSync(path.join(w.repo, "a.txt"), "changed\n");
		git(w.repo, "commit", "-am", "change");
		const head = git(w.repo, "rev-parse", "HEAD");
		const answer = (result: string) => w.fake("claude", `cat > /dev/null\nprintf '%s\\n' '${JSON.stringify({ result, session_id: "test", is_error: false })}'`);
		const review = () => w.run("../review/spawn-reviewer.sh", ["--sync", "--sha", head, "--cwd", w.repo, "--provider", "claude", "--wait", "60"]);
		answer("PASS\nLooks fine.");
		const started = Date.now();
		const unusable = review();
		expect(unusable.status).toBe(1);
		expect(unusable.stderr).toContain("ended without a usable verdict; run the same command again");
		expect(Date.now() - started).toBeLessThan(40_000);
		answer("PASS\nConsumers: a.txt readers");
		const retried = review();
		expect(retried.status).toBe(0);
		expect(retried.stdout).toContain("Consumers: a.txt readers");
	}, 90_000);

	test("retry briefs use the delta only after a valid verdict for the same base and focus", () => {
		const w = world();
		w.fake("claude", "exit 1");
		const base = git(w.repo, "rev-parse", "HEAD");
		git(w.repo, "switch", "-c", "feat/retry");
		git(w.repo, "commit", "--allow-empty", "-m", "other base");
		const otherBase = git(w.repo, "rev-parse", "HEAD");
		fs.writeFileSync(path.join(w.repo, "large.txt"), "already reviewed\n".repeat(400));
		git(w.repo, "add", "large.txt");
		git(w.repo, "commit", "-m", "initial patch");
		const prior = git(w.repo, "rev-parse", "HEAD");
		fs.writeFileSync(path.join(w.repo, "a.txt"), "new change\n");
		git(w.repo, "commit", "-am", "revision");
		const head = git(w.repo, "rev-parse", "HEAD");
		const brief = (target = base) => {
			const r = w.run("../review/spawn-reviewer.sh", [
				"--dry-run", "--sync", "--cwd", ".", "--provider", "claude", "--sha", head,
				"--base", target, "--previous-reviewed-sha", prior,
			]);
			if (r.status !== 0) throw new Error(r.stderr);
			const key = `${head}-${target}-code.md`;
			const text = fs.readFileSync(path.join(w.repo, ".git/.review-briefs", key), "utf8");
			expect(text).toContain(`.review-verdicts/${key}`);
			expect(text).toContain("+new change");
			return text;
		};
		const dir = path.join(w.repo, ".git/.review-verdicts");
		fs.mkdirSync(dir, { recursive: true });
		const file = path.join(dir, `${prior}-${base}-code.md`);
		fs.writeFileSync(path.join(dir, `${prior}-${base}-writing.md`), "PASS\nConsumers:\n- none\n");
		expect(brief()).toContain("+already reviewed");
		fs.writeFileSync(file, "PASS\nmissing consumers\n");
		expect(brief()).toContain("+already reviewed");
		for (const [verdict, provenance] of [
			["PASS", '{"provider":"anthropic","model":"private-model","session_id":"private-run"}'],
			["BLOCK", "claude/private-model via claude-child"],
		]) {
			const finding = verdict === "BLOCK" ? "a.txt:1: wrong value\n" : "";
			fs.writeFileSync(file, `${verdict}\n${provenance}\nConsumers:\n- prior reader\n${finding}`);
			const retry = brief();
			expect(retry).not.toContain("+already reviewed");
			expect(retry).toContain("prior reader");
			if (finding) expect(retry).toContain("wrong value");
			expect(retry).not.toContain("private-model");
		}
		expect(brief(otherBase)).toContain("+already reviewed");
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
			cwd: w.repo, encoding: "utf-8", env: { ...w.env, BRANCH_BASE: base },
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
		const specArgs = ["--dry-run", "--sync", "--cwd", ".", "--sha", head, "--provider", "claude", "--spec", "docs/specs/focused.md"];
		expect(review("spawn-reviewer", specArgs).status).toBe(0);
		const specBrief = fs.readFileSync(path.join(briefs, `${key}-audit.md`), "utf-8");
		expect(specBrief).toContain("Read the spec at `docs/specs/focused.md`.");
		expect(specBrief).not.toContain("gh issue view");
		const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "spec-")), "spec.md");
		fs.writeFileSync(outside, "## Goal\nCount every row once.\n");
		expect(review("spawn-reviewer", [...specArgs.slice(0, -1), outside]).status).toBe(0);
		expect(fs.readFileSync(path.join(briefs, `${key}-audit.md`), "utf-8")).toContain("<spec>\n## Goal\nCount every row once.\n</spec>");
		expect(review("spawn-reviewer", [...specArgs, "--ticket", "12"]).stderr).toContain("use --ticket or --spec, not both");
		expect(fs.readFileSync(path.join(briefs, `${key}-added-lines.txt`), "utf-8")).toBe("scan-result\n");
		expect(review("review-mark", ["feat/focused"]).stderr).toContain("missing audit PASS");
		const response = path.join(w.root, "response.md");
		fs.writeFileSync(response, "PASS\nConsumers:\n- none\n");
		expect(review("write-verdict", [head, base, "audit", response]).status).toBe(0);
		expect(review("review-mark", ["feat/focused"]).status).toBe(0);
		expect(rows(w.state).at(-1)).toMatchObject({ kind: "review", sha: head, rounds: 1, blocks: 0 });
		expect(fs.readFileSync(path.join(w.repo, ".git/.review-gate/feat__focused"), "utf-8").trim()).toBe(head);
		fs.writeFileSync(response, "BLOCK\nConsumers:\n- none\n");
		expect(review("write-verdict", [head, base, "audit", response]).status).toBe(0);
		fs.writeFileSync(response, "PASS\nConsumers:\n- none\n");
		expect(review("write-verdict", [head, base, "audit", response]).stderr).toContain("already has a BLOCK");
		expect(fs.readFileSync(path.join(w.repo, `.git/.review-verdicts/${key}-audit.md`), "utf-8")).toStartWith("BLOCK\n");
	});
});

test("spawn-worker --continues --reason block flips an open ready PR back to draft", () => {
	const w = world();
	w.fake("codex", "exit 1");
	w.fake("agy", "exit 1");
	const calls = path.join(w.root, "gh-calls");
	w.fake("gh", `printf '%s\\n' "$*" >> "${calls}"`);
	const statusDir = path.join(w.state, "gh-status", "status");
	fs.mkdirSync(statusDir, { recursive: true });
	fs.writeFileSync(path.join(statusDir, "pr-42.json"), JSON.stringify({ number: 42, state: "OPEN", isDraft: false, branch: "feat/fix-me" }));
	fs.writeFileSync(path.join(statusDir, "pr-43.json"), JSON.stringify({ number: 43, state: "OPEN", isDraft: true, branch: "feat/already-draft" }));
	const prompt1 = path.join(w.root, "p1.md");
	const wt1 = path.join(`${w.repo}-worktrees`, "fix-me");
	fs.writeFileSync(prompt1, `Work on #42, lane platform. Worktree ${wt1}, detached at origin/main abc1234; branch feat/fix-me. Follow AGENTS.md.\n`);
	const r1 = w.run("spawn-worker.sh", [
		"--task", "fix-me", "--class", "backend", "--size", "s", "--lane", "platform",
		"--prompt-file", prompt1, "--continues", "feat/fix-me", "--reason", "block",
	], { env: { AGENT_DRAW_SEED: "x" } });
	expect(r1.status).toBe(0);
	expect(r1.stderr).toContain("flipped PR #42 back to Draft (--reason block)");
	expect(fs.readFileSync(calls, "utf-8").trim()).toBe("pr ready 42 --undo");

	fs.rmSync(calls, { force: true });
	const prompt2 = path.join(w.root, "p2.md");
	const wt2 = path.join(`${w.repo}-worktrees`, "already-draft");
	fs.writeFileSync(prompt2, `Work on #43, lane platform. Worktree ${wt2}, detached at origin/main abc1234; branch feat/already-draft. Follow AGENTS.md.\n`);
	const r2 = w.run("spawn-worker.sh", [
		"--task", "already-draft", "--class", "backend", "--size", "s", "--lane", "platform",
		"--prompt-file", prompt2, "--continues", "feat/already-draft", "--reason", "block",
	], { env: { AGENT_DRAW_SEED: "x" } });
	expect(r2.status).toBe(0);
	expect(fs.existsSync(calls)).toBe(false);
});

test("spawn-worker parses punctuated branches, fails fast when missing, and writes dispatch.log", () => {
	const w = world();
	w.fake("codex", "exit 1");
	w.fake("agy", "exit 1");
	const wt = path.join(`${w.repo}-worktrees`, "comma-br");
	const pComma = path.join(w.root, "p-comma.md");
	fs.writeFileSync(pComma, `Work on #10906, lane hrm. Worktree ${wt}, detached at origin/main abc1234; branch feat/10906-comma, follow AGENTS.md.\n`);
	const r = w.run("spawn-worker.sh", [
		"--task", "comma-br", "--class", "backend", "--size", "s", "--lane", "hrm", "--prompt-file", pComma,
	], { env: { AGENT_DRAW_SEED: "x" } });
	expect(r.status).toBe(0);
	const rec = path.join(w.runtime, "run-records", "comma-br");
	expect(fs.readFileSync(path.join(rec, "dispatch-branch"), "utf-8").trim()).toBe("feat/10906-comma");
	const logRow = JSON.parse(fs.readFileSync(path.join(rec, "dispatch.log"), "utf-8").trim().split("\n")[0]!);
	expect(logRow).toMatchObject({ action: "dispatch", task: "comma-br", ticket: "10906", branch: "feat/10906-comma", lane: "hrm" });

	const pMissing = path.join(w.root, "p-missing.md");
	const wt2 = path.join(`${w.repo}-worktrees`, "no-br");
	fs.writeFileSync(pMissing, `Work on #10907, lane hrm. Worktree ${wt2}, detached at origin/main abc1234. Follow AGENTS.md.\n`);
	const bad = w.run("spawn-worker.sh", [
		"--task", "no-br", "--class", "backend", "--size", "s", "--lane", "hrm", "--prompt-file", pMissing,
	], { env: { AGENT_DRAW_SEED: "x" } });
	expect(bad.status).toBe(1);
	expect(bad.stderr).toContain("CONTRACT_BRANCH_REQUIRED");
});

test("codex-child resume preserves original prompt-file and stop kills grandchildren in process group", async () => {
	const w = world();
	const out = path.join(w.runtime, "run-records", "pg-kill");
	const origPrompt = path.join(w.root, "orig.md");
	const resumePrompt = path.join(w.root, "resume.md");
	const grandPidFile = path.join(w.root, "grandchild.pid");
	fs.writeFileSync(origPrompt, "Work on #99, lane platform. Original contract.\n");
	fs.writeFileSync(resumePrompt, "Fix one bug.\n");
	w.fake("codex", `case "$*" in
		"exec resume --help") exit 0 ;;
		"login status") exit 0 ;;
		*"mcp list --json"*) echo '[]'; exit 0 ;;
		*)
			if [ -n "\${SPAWN_GRANDCHILD:-}" ]; then
				sh -c 'sleep 60 & echo $! > "${grandPidFile}"; wait' &
				wait
			fi
			echo '{"type":"thread.started","thread_id":"thr-1"}'
			echo '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'
			exit 0 ;;
	esac`);
	const r1 = w.run("codex-child.sh", [
		"run", "--model", oaiModel, "--agent", "worker-low", "--effort", "low",
		"--cwd", w.repo, "--prompt-file", origPrompt, "--out", out,
	]);
	expect(r1.status).toBe(0);
	expect(w.run("codex-child.sh", ["wait", out, "--max-wait", "15"]).status).toBe(0);
	expect(fs.readFileSync(path.join(out, "prompt-file"), "utf-8").trim()).toBe(origPrompt);

	const r2 = w.run("codex-child.sh", [
		"run", "--model", oaiModel, "--agent", "worker-low", "--effort", "low",
		"--cwd", w.repo, "--prompt-file", resumePrompt, "--out", out, "--resume", "thr-1",
	], { env: { SPAWN_GRANDCHILD: "1" } });
	expect(r2.status).toBe(0);
	expect(fs.readFileSync(path.join(out, "prompt-file"), "utf-8").trim()).toBe(origPrompt);
	expect(fs.readFileSync(path.join(out, "resume-prompt-file"), "utf-8").trim()).toBe(resumePrompt);
	for (let i = 0; i < 100 && !fs.existsSync(grandPidFile); i++) await Bun.sleep(50);
	const gpid = Number(fs.readFileSync(grandPidFile, "utf-8").trim());
	expect(gpid).toBeGreaterThan(0);
	expect(w.run("codex-child.sh", ["stop", out]).status).toBe(0);
	let alive = true;
	try { process.kill(gpid, 0); } catch { alive = false; }
	expect(alive).toBe(false);
});
