import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { dirtyFiles } from "./git";
import {
	afterPass,
	buildDirtyPrompt,
	buildDeliveryPrompt,
	buildSteerPrompt,
	isSafeBranchName,
	shq,
	ensureCleanTree,
	branchType,
	buildProcessRow,
	buildReviewRow,
	parseShortstat,
	buildReviewPrompt,
	parseDrawOutput,
	recordProvider,
	classifyFinish,
	describeStatus,
	extractTicket,
	findPrUrl,
	findReviewLinks,
	loadConfig,
	mergeConfig,
	normalizeConfig,
	parseModelSpec,
	parseNeedsHelp,
	parseVerdict,
	planWorktree,
	resolveSkills,
	resolveWorktreesDir,
	resultMessage,
	scanAgentDirs,
	findAgentDir,
	readAndDeleteMessages,
	waitForReply,
	messageNotDelivered,
	resolvePingDir,
	writeMessage,
	reviewerFor,
	skillArgs,
	taskSlug,
	uniqueSlug,
	type Size,
} from "./engine";

describe("waiting for a parent reply", () => {
	test("claims only the first reply and leaves later messages for normal delivery", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-reply-"));
		try {
			const waiting = waitForReply(() => readAndDeleteMessages(dir, 1)[0], 1000, 5);
			const reply = { type: "context", content: "Use the existing config" };
			const later = { type: "steer", content: "Run the whole suite" };
			writeMessage(dir, reply);
			writeMessage(dir, later);
			expect(await waiting).toEqual({ kind: "reply", message: reply });
			expect(readAndDeleteMessages(dir)).toEqual([later]);
			expect(readAndDeleteMessages(dir)).toEqual([]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("times out rather than waiting forever", async () => {
		expect(await waitForReply(() => undefined, 10, 2)).toEqual({ kind: "timeout" });
	});

	test("abort stops consumption, including when already aborted", async () => {
		const controller = new AbortController();
		const waiting = waitForReply(() => undefined, 1000, 5, controller.signal);
		controller.abort();
		expect(await waiting).toEqual({ kind: "aborted" });
		expect(await waitForReply(() => { throw new Error("must not consume"); }, 1000, 5, controller.signal)).toEqual({ kind: "aborted" });
	});

	test("a dead agent error says how to recover", () => {
		expect(messageNotDelivered("id", "needs_help")).toBe("id is not running (needs_help); message not delivered — spawn a new agent with the answer");
	});
});

const A = "anthropic/claude-sonnet-5-5:high";
const B = "openai-codex/gpt-6.1-sol:high";
describe("classifyFinish", () => {
	const ERR = "The 'gpt-6-sol' model is not supported when using Codex with a ChatGPT account.";
	test("a first-turn provider error with empty output ends error with that message", () => {
		const r = classifyFinish({ exitCode: 0, output: "", stderr: "", errorMessage: ERR });
		expect(r.status).toBe("error");
		expect(r.emptyReturn).toBe(false);
		expect(r.message).toBe(ERR);
	});
	test("empty output with no error is still an empty-return protocol error", () => {
		const r = classifyFinish({ exitCode: 0, output: " ", stderr: "" });
		expect(r).toMatchObject({ status: "error", emptyReturn: true });
		expect(r.message).toContain("empty return");
	});
	test("normal output is done; nonzero exit is error", () => {
		expect(classifyFinish({ exitCode: 0, output: "ok" })).toMatchObject({ status: "done", message: "ok" });
		expect(classifyFinish({ exitCode: 1, output: "x" }).status).toBe("error");
	});
});

describe("parseModelSpec", () => {
	test("splits provider, model, effort", () => {
		expect(parseModelSpec(A)).toEqual({ raw: A, provider: "anthropic", model: "claude-sonnet-5-5", effort: "high" });
		expect(parseModelSpec("openai-codex/gpt-6.1-sol:xhigh").effort).toBe("xhigh");
	});
	test("effort is optional and only real levels count", () => {
		expect(parseModelSpec("anthropic/claude-x").effort).toBeNull();
		expect(parseModelSpec("openrouter/vendor/model:free")).toMatchObject({ provider: "openrouter", model: "vendor/model:free", effort: null });
	});
	test("rejects bare names", () => {
		expect(() => parseModelSpec("sonnet")).toThrow();
	});
});

describe("config", () => {
	test("mergeConfig is shallow: repo keys replace global keys", () => {
		const merged = mergeConfig(
			{ draw: "learned", skills: { worker: ["a"], reviewer: ["b"] }, max_review_rounds: 2 },
			{ skills: { worker: ["c"] }, max_review_rounds: 3 },
		);
		expect(merged).toEqual({ draw: "learned", skills: { worker: ["c"] }, max_review_rounds: 3 });
		expect(mergeConfig(null, { draw: "uniform" })).toEqual({ draw: "uniform" });
		expect(mergeConfig({ draw: "uniform" }, undefined)).toEqual({ draw: "uniform" });
	});

	test("normalizeConfig applies defaults", () => {
		const cfg = normalizeConfig({ classes: { standard: [A], strong: [B] } });
		expect(cfg.max_review_rounds).toBe(2);
		expect(cfg.size_class).toEqual({ S: "standard", M: "standard", L: "strong", XL: "strong" });
		expect(cfg.skills).toEqual({ worker: [], reviewer: [] });
		expect(cfg.worktrees_dir).toBe("<repo-parent>/<repo-name>-worktrees");
	});

	test("help replies default to five minutes and support an override", () => {
		expect(normalizeConfig({}).reply_timeout_ms).toBe(300_000);
		expect(normalizeConfig({ reply_timeout_ms: 10 }).reply_timeout_ms).toBe(10);
		expect(() => normalizeConfig({ reply_timeout_ms: 0 })).toThrow(/reply_timeout_ms/);
	});

	test("normalizeConfig validates", () => {
		expect(() => normalizeConfig({ max_review_rounds: 0 })).toThrow();
		expect(() => normalizeConfig({ classes: { a: ["nonsense"] } })).toThrow();
		expect(() => normalizeConfig({ skills: { worker: "x" } })).toThrow();
	});

	test("loadConfig merges global and <repo>/.pi/subagents.json", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-cfg-"));
		const globalFile = path.join(dir, "global.json");
		fs.writeFileSync(globalFile, JSON.stringify({ classes: { standard: [A], strong: [B] }, max_review_rounds: 2 }));
		const repo = path.join(dir, "repo");
		fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
		fs.writeFileSync(path.join(repo, ".pi", "subagents.json"), JSON.stringify({ max_review_rounds: 4 }));
		const cfg = loadConfig(repo, globalFile);
		expect(cfg.max_review_rounds).toBe(4);
		expect(cfg.classes.standard).toEqual([A]);
		// no per-repo file, no global file
		expect(loadConfig(path.join(dir, "other"), globalFile).max_review_rounds).toBe(2);
		expect(loadConfig(path.join(dir, "other"), path.join(dir, "missing.json")).classes).toEqual({});
	});

	test("loadConfig names the file with invalid JSON", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-cfg-"));
		const bad = path.join(dir, "bad.json");
		fs.writeFileSync(bad, "{nope");
		expect(() => loadConfig(dir, bad)).toThrow(bad);
	});

	test("resolveWorktreesDir expands placeholders", () => {
		const cfg = normalizeConfig({});
		expect(resolveWorktreesDir(cfg, "/src/agent-skills")).toBe("/src/agent-skills-worktrees");
		expect(resolveWorktreesDir({ ...cfg, worktrees_dir: "~/wt/<repo-name>" }, "/src/x")).toBe(path.join(os.homedir(), "wt", "x"));
	});

	test("reviewerFor uses the map, else any other provider", () => {
		const cfg = normalizeConfig({
			classes: { standard: [A, B] },
			reviewer: { anthropic: "openai-codex/gpt-6.1-sol:high", "openai-codex": "anthropic/claude-opus-5-5:high" },
		});
		expect(reviewerFor(parseModelSpec(A), cfg).provider).toBe("openai-codex");
		expect(reviewerFor(parseModelSpec(B), cfg).provider).toBe("anthropic");
		const noMap = normalizeConfig({ classes: { standard: [A, B] } });
		expect(reviewerFor(parseModelSpec(A), noMap).raw).toBe(B);
		expect(() => reviewerFor(parseModelSpec(A), normalizeConfig({ classes: { standard: [A] } }))).toThrow();
		expect(() => reviewerFor(parseModelSpec(A), normalizeConfig({ reviewer: { anthropic: A } }))).toThrow(/different provider/);
	});
});

describe("skills", () => {
	const home = "/home/u";
	const present = new Set(["/home/u/.claude/skills/review-gate", "/home/u/.pi/agent/skill-library/sample.md", "/repo/skills/x"]);
	const exists = (p: string) => present.has(p);
	test("names resolve under the skill roots", () => {
		expect(resolveSkills(["review-gate", "sample"], { base: "/repo", home, exists })).toEqual(["/home/u/.claude/skills/review-gate", "/home/u/.pi/agent/skill-library/sample.md"]);
	});
	test("paths resolve against the repo, ~ against home", () => {
		expect(resolveSkills(["skills/x", "~/.claude/skills/review-gate"], { base: "/repo", home, exists })).toEqual(["/repo/skills/x", "/home/u/.claude/skills/review-gate"]);
	});
	test("missing skill throws", () => {
		expect(() => resolveSkills(["nope"], { base: "/repo", home, exists })).toThrow(/nope/);
	});
	test("skillArgs always disables discovery", () => {
		expect(skillArgs([])).toEqual(["--no-skills"]);
		expect(skillArgs(["/a", "/b"])).toEqual(["--no-skills", "--skill", "/a", "--skill", "/b"]);
	});
});

describe("run rows", () => {
	test("a pi first-review PASS scores like the same rows from model-runs review", () => {
		const bandit = path.resolve(import.meta.dir, "../../../tools/worker-draw/bandit.mjs");
		const ts = new Date().toISOString().replace(/\.\d+Z$/, "Z");
		const scores = (rows: unknown[]) => {
			const state = fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-row-"));
			fs.writeFileSync(path.join(state, "model-runs.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
			return execFileSync("bun", [bandit, "scores", "--class", "backend", "ant:claude-haiku-5-5@high"], {
				env: { ...process.env, AGENT_STATE_DIR: state, AGENT_DRAW_SEED: "s" },
				encoding: "utf-8",
			});
		};
		const run = { ts, kind: "run", task: "t", branch: "feat/x", task_class: "backend", task_size: "s", role: "worker", agent: "worker", provider: "ant", model: "claude-haiku-5-5", effort: "high", wall_s: 10, exit: 0, status: "finished" };
		// what `model-runs review` writes for one reviewed commit with a PASS
		const reviewRow = { ts, kind: "review", task: "x", branch: "feat/x", task_class: "backend", task_size: "s", ticket: null, sha: "abc", rounds: 1, blocks: 0, diff: { files: 2, insertions: 5, deletions: 1 } };
		const pi = buildReviewRow({ ts: new Date(ts), task: "x", branch: "feat/x", sha: "abc", taskClass: "backend", size: "S", ticket: null, rounds: 1, blocks: 0, diff: parseShortstat(" 2 files changed, 5 insertions(+), 1 deletion(-)") });
		expect(pi).toEqual(reviewRow);
		expect(scores([run, pi])).toBe(scores([run, reviewRow]));
		const noReview = scores([run]);
		expect(scores([run, pi])).not.toBe(noReview);
	});


	test("buildProcessRow is a model-runs row for one process", () => {
		const r = buildProcessRow({
			ts: new Date("2026-06-15T12:00:00Z"),
			branch: "feat/a-thing",
			task: "\n  Add a thing\nmore detail (see #42, not #7)",
			size: "M",
			taskClass: "backend",
			role: "worker",
			spec: parseModelSpec("anthropic/claude-haiku-5-5:xhigh"),
			usage: { input: 100, output: 50, cacheRead: 1000, cacheWrite: 20, cost: 0.123456789, turns: 3 },
			wallMs: 61_234,
			exit: 0,
			why: "why text",
		});
		expect(r).toMatchObject({
			ts: "2026-06-15T12:00:00.000Z",
			kind: "run",
			task: "Add a thing",
			branch: "feat/a-thing",
			task_class: "backend",
			task_size: "m",
			ticket: 42,
			role: "worker",
			provider: "ant",
			model: "claude-haiku-5-5",
			effort: "xhigh",
			tokens_in: 1120,
			tokens_cached: 1000,
			tokens_out: 50,
			cost_usd: 0.123457,
			wall_s: 61.2,
			turns: 3,
			exit: 0,
			status: "finished",
			draw_why: "why text",
		});
	});

	test("buildProcessRow: unknown provider has no row; failed exit is stopped", () => {
		const base = { branch: "b", task: "t", size: "S" as Size, taskClass: "docs", role: "reviewer" as const, usage: {}, wallMs: 0, why: "" };
		expect(buildProcessRow({ ...base, spec: parseModelSpec("other/x:high"), exit: 0 })).toBeNull();
		expect(buildProcessRow({ ...base, spec: parseModelSpec("openai-codex/gpt-6.2-sol:high"), exit: 1 })).toMatchObject({ provider: "oai", role: "reviewer", status: "stopped", draw_why: null });
	});

	test("parseDrawOutput maps ant:/oai: cells to pi model specs", () => {
		expect(parseDrawOutput("ant:claude-haiku-5-5@xhigh\nwhy class=backend\n")).toEqual({
			spec: { raw: "anthropic/claude-haiku-5-5:xhigh", provider: "anthropic", model: "claude-haiku-5-5", effort: "xhigh" },
			why: "why class=backend",
		});
		expect(parseDrawOutput("oai:gpt-6.2-sol@high\nw").spec.raw).toBe("openai-codex/gpt-6.2-sol:high");
		expect(() => parseDrawOutput("gem:x@low\nw")).toThrow(/unexpected draw output/);
	});

	test("recordProvider follows the codex child's names", () => {
		expect(recordProvider(parseModelSpec(A), "worker")).toBe("claude");
		expect(recordProvider(parseModelSpec(B), "worker")).toBe("openai");
		expect(recordProvider(parseModelSpec(B), "reviewer")).toBe("codex");
		expect(recordProvider(parseModelSpec("x/y"), "worker")).toBeNull();
	});

	test("extractTicket: first #<digits> anywhere in the task, else null", () => {
		expect(extractTicket("fix: login (#123)")).toBe(123);
		expect(extractTicket("first line\nsee #9 and #10")).toBe(9);
		expect(extractTicket("no ticket, # alone, #abc")).toBeNull();
		expect(extractTicket("")).toBeNull();
	});
});

describe("verdicts", () => {
	test("PASS", () => {
		expect(parseVerdict("VERDICT: PASS\n\nNits: none")).toEqual({ verdict: "pass", findings: "Nits: none" });
	});
	test("BLOCK with findings", () => {
		const v = parseVerdict("VERDICT: BLOCK\n1. a.ts:3 off by one\n2. missing test");
		expect(v.verdict).toBe("block");
		expect(v.findings).toBe("1. a.ts:3 off by one\n2. missing test");
	});
	test("tolerates markdown decoration and trailing verdict", () => {
		expect(parseVerdict("Looks fine.\n\n**VERDICT: PASS**").verdict).toBe("pass");
		expect(parseVerdict("1. bad\n`VERDICT: BLOCK`").verdict).toBe("block");
	});
	test("last verdict wins; mid-sentence mentions do not count", () => {
		expect(parseVerdict("VERDICT: BLOCK\n...\nVERDICT: PASS").verdict).toBe("pass");
		expect(parseVerdict("I would say VERDICT: PASS if tests ran").verdict).toBeNull();
	});
	test("no verdict", () => {
		expect(parseVerdict("looks ok to me").verdict).toBeNull();
		expect(parseVerdict("").verdict).toBeNull();
	});
	test("needs-help signal and PR url", () => {
		expect(parseNeedsHelp("did some work\nNEEDS_HELP: which db should I use?")).toBe("which db should I use?");
		expect(parseNeedsHelp("all done")).toBeNull();
		expect(findPrUrl("opened https://github.com/o/r/pull/12 and\nhttps://github.com/o/r/pull/13\n")).toBe("https://github.com/o/r/pull/13");
		expect(findPrUrl("nothing")).toBeNull();
	});
});

describe("slug and worktree naming", () => {
	test("taskSlug", () => {
		expect(taskSlug("Add the Foo widget to the dashboard")).toBe("add-the-foo-widget-to-the-dashboard");
		expect(taskSlug("\n\n  fix(api): handle empty body!  \nlong rest")).toBe("handle-empty-body");
		expect(taskSlug("Ünïcode café")).toBe("unicode-cafe");
		expect(taskSlug("???")).toBe("task");
		expect(taskSlug("")).toBe("task");
		const long = taskSlug("implement an extraordinarily descriptive feature name that keeps going and going");
		expect(long.length).toBeLessThanOrEqual(40);
		expect(long.endsWith("-")).toBe(false);
		expect(taskSlug("x".repeat(80)).length).toBe(40);
	});
	test("branchType", () => {
		expect(branchType("fix(api): x")).toBe("fix");
		expect(branchType("Fix the thing")).toBe("fix");
		expect(branchType("docs: update")).toBe("docs");
		expect(branchType("Add a widget")).toBe("feat");
		expect(branchType("")).toBe("feat");
	});
	test("uniqueSlug", () => {
		expect(uniqueSlug("a", () => false)).toBe("a");
		expect(uniqueSlug("a", (s) => s === "a" || s === "a-2")).toBe("a-3");
	});
	test("planWorktree avoids taken branches and directories", () => {
		const plan = planWorktree({ task: "fix: login bug", worktreesDir: "/wt/repo-worktrees", branchExists: () => false, pathExists: () => false });
		expect(plan).toEqual({ type: "fix", slug: "login-bug", branch: "fix/login-bug", dir: "/wt/repo-worktrees/login-bug" });
		const again = planWorktree({
			task: "fix: login bug",
			worktreesDir: "/wt/repo-worktrees",
			branchExists: (b) => b === "fix/login-bug",
			pathExists: (p) => p === "/wt/repo-worktrees/login-bug-2",
		});
		expect(again.slug).toBe("login-bug-3");
		expect(again.branch).toBe("fix/login-bug-3");
	});
});

describe("status text", () => {
	test("resultMessage: output before stderr; stderr only when output empty", () => {
		expect(resultMessage({ output: "did it", stderr: "warn: noisy" })).toBe("did it");
		expect(resultMessage({ output: "", stderr: "boom" })).toBe("boom");
		expect(resultMessage({ output: "partial", errorMessage: "429" })).toBe("partial | error: 429");
		expect(resultMessage({ output: "", stderr: "" })).toBeUndefined();
		expect(resultMessage({ output: "x".repeat(900) })?.length).toBe(501);
	});
	test("describeStatus shows output (clipped) and hides stderr when there is output", () => {
		const t = describeStatus("id1", { status: "done" }, { output: "a".repeat(600), stderr: "SECRET" });
		expect(t).toContain("status: done");
		expect(t).toContain("Output: " + "a".repeat(500));
		expect(t).not.toContain("SECRET");
		expect(describeStatus("id1", { status: "error" }, { output: "", stderr: "boom" })).toContain("stderr: boom");
		expect(describeStatus("id1", { status: "done", message: "all good" }, null)).toBe("Subagent id1 status: done — all good");
	});
});

describe("review prompt", () => {
	test("findReviewLinks picks local review/checklist links only", () => {
		const md = "See [review checklist](docs/REVIEW.md#x), [site](https://x.dev/review), [style](docs/style.md), [Code Review](./rv.md).";
		expect(findReviewLinks(md)).toEqual(["docs/REVIEW.md", "./rv.md"]);
	});
	test("buildReviewPrompt carries task, diff, AGENTS.md and the verdict contract", () => {
		const p = buildReviewPrompt({
			task: "Do the thing",
			base: "a".repeat(40),
			tip: "b".repeat(40),
			diff: "diff --git a/x b/x\n+1",
			agentsMd: "RULES HERE",
			linked: [{ path: "docs/REVIEW.md", text: "CHECKLIST" }],
		});
		for (const s of ["Do the thing", "+1", "RULES HERE", "CHECKLIST", "VERDICT: PASS", "VERDICT: BLOCK", "aaaaaaaaaaaa..bbbbbbbbbbbb"]) expect(p).toContain(s);
	});
	test("a huge diff is truncated with a hint", () => {
		const p = buildReviewPrompt({ task: "t", base: "a", tip: "b", diff: "x".repeat(400_000), agentsMd: null, linked: [] });
		expect(p.length).toBeLessThan(200_000);
		expect(p).toContain("truncated");
	});
});

describe("agent state dirs", () => {
	function mk(root: string, project: string, id: string, owner: string | null) {
		const dir = path.join(root, project, id);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "live.json"), JSON.stringify(owner ? { ownerId: owner, status: "running" } : { status: "running" }));
		return dir;
	}

	test("scanAgentDirs finds the owner's agents under every project root, not just the manager's", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-scan-"));
		const managerProject = mk(root, "aaaa", "manager-child", "S1");
		const worktreeWorker = mk(root, "bbbb", "worktree-worker", "S1");
		mk(root, "bbbb", "other-session", "S2");
		mk(root, "cccc", "no-owner", null);
		fs.writeFileSync(path.join(root, "aaaa", ".cwd"), "/x");
		fs.mkdirSync(path.join(root, "dddd", "empty-dir"), { recursive: true });
		fs.writeFileSync(path.join(root, "stray-file"), "x");
		const found = scanAgentDirs(root, "S1");
		expect(found.map((f) => f.id).sort()).toEqual(["manager-child", "worktree-worker"]);
		expect(found.find((f) => f.id === "worktree-worker")?.dir).toBe(worktreeWorker);
		expect(found.find((f) => f.id === "manager-child")?.dir).toBe(managerProject);
		expect(scanAgentDirs(root, "S2").map((f) => f.id)).toEqual(["other-session"]);
		expect(scanAgentDirs(root, "nobody")).toEqual([]);
		expect(scanAgentDirs(path.join(root, "missing"), "S1")).toEqual([]);
	});

	test("findAgentDir locates an id in any project root", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-find-"));
		const dir = mk(root, "bbbb", "w1", "S1");
		expect(findAgentDir(root, "w1")).toBe(dir);
		expect(findAgentDir(root, "nope")).toBeNull();
	});

	test("resolvePingDir allows self or same-owner agents only", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-ping-"));
		const mine = mk(root, "aaaa", "mine", "S1");
		const child = mk(root, "bbbb", "child", "S1");
		const foreign = mk(root, "bbbb", "foreign", "S2");
		const orphan = mk(root, "cccc", "orphan", null);
		const asManager = { owner: "S1" };
		expect(resolvePingDir(root, "child", asManager)).toBe(child);
		expect(resolvePingDir(root, "foreign", asManager)).toBeNull();
		expect(resolvePingDir(root, "orphan", asManager)).toBeNull();
		expect(resolvePingDir(root, "missing", asManager)).toBeNull();
		// A subagent pings itself via env even with a different owner lookup.
		const self = { selfId: "foreign", selfDir: foreign, owner: "S1" };
		expect(resolvePingDir(root, "foreign", self)).toBe(foreign);
		// ...but not a sibling it does not own.
		expect(resolvePingDir(root, "orphan", { selfId: "mine", selfDir: mine, owner: "S1" })).toBeNull();
		expect(orphan).toBeTruthy();
	});

	test("a message is consumed exactly once and leaves no files behind", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-msg-"));
		expect(readAndDeleteMessages(dir)).toEqual([]);
		writeMessage(dir, { type: "steer", content: "reply BANANA" });
		expect(fs.readdirSync(path.join(dir, "messages"))).toHaveLength(1);
		expect(readAndDeleteMessages(dir)).toEqual([{ type: "steer", content: "reply BANANA" }]);
		expect(readAndDeleteMessages(dir)).toEqual([]);
		expect(fs.readdirSync(path.join(dir, "messages"))).toEqual([]);
	});

	test("two rapid writes are both delivered, in order, once", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-msg-"));
		for (let i = 0; i < 20; i++) writeMessage(dir, { type: "steer", content: `m${i}` });
		const got = readAndDeleteMessages(dir);
		expect(got.map((m) => m.content)).toEqual(Array.from({ length: 20 }, (_, i) => `m${i}`));
		expect(readAndDeleteMessages(dir)).toEqual([]);
	});

	test("a legacy message.json is still read, before newer messages", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-msg-"));
		fs.writeFileSync(path.join(dir, "message.json"), JSON.stringify({ type: "steer", content: "old" }));
		writeMessage(dir, { type: "steer", content: "new" });
		expect(readAndDeleteMessages(dir).map((m) => m.content)).toEqual(["old", "new"]);
		expect(fs.existsSync(path.join(dir, "message.json"))).toBe(false);
	});

	test("a half-written message is dropped, not delivered twice; others still arrive", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-msg-"));
		fs.mkdirSync(path.join(dir, "messages"));
		fs.writeFileSync(path.join(dir, "messages", "0000000000001-x.json"), '{"type":"ste');
		fs.writeFileSync(path.join(dir, "message.json"), '{"type":"ste');
		writeMessage(dir, { type: "steer", content: "ok" });
		expect(readAndDeleteMessages(dir).map((m) => m.content)).toEqual(["ok"]);
		expect(fs.readdirSync(path.join(dir, "messages"))).toEqual([]);
		expect(fs.readdirSync(dir).filter((n) => n !== "messages")).toEqual([]);
	});

	test("in-flight tmp files are not delivered", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-msg-"));
		fs.mkdirSync(path.join(dir, "messages"));
		fs.writeFileSync(path.join(dir, "messages", "1-2-3.tmp"), JSON.stringify({ type: "steer", content: "partial" }));
		expect(readAndDeleteMessages(dir)).toEqual([]);
	});
});

describe("steering during review", () => {
	test("a PASS with pending steering goes back to the worker, not to delivery", () => {
		expect(afterPass(0)).toBe("deliver");
		expect(afterPass(1)).toBe("steer");
		expect(afterPass(3)).toBe("steer");
	});

	test("the steer turn prompt asks for commits and a fresh review", () => {
		const p = buildSteerPrompt();
		expect(p).toContain("commit");
		expect(p).toContain("fresh review");
		expect(p).toContain("Do not push");
	});
});

describe("clean tree before review", () => {
	function repo(): string {
		const d = fs.mkdtempSync(path.join(os.tmpdir(), "dirty-"));
		const g = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: d, stdio: "ignore" });
		g("init", "-q");
		fs.writeFileSync(path.join(d, "a.txt"), "1");
		g("add", ".");
		g("commit", "-qm", "init");
		return d;
	}

	test("dirtyFiles lists modified and untracked files, empty when clean", () => {
		const d = repo();
		expect(dirtyFiles(d)).toEqual([]);
		fs.writeFileSync(path.join(d, "a.txt"), "2");
		fs.writeFileSync(path.join(d, "new.txt"), "x");
		expect(dirtyFiles(d).sort()).toEqual([" M a.txt", "?? new.txt"]);
	});

	test("a clean tree runs no worker turn", async () => {
		const prompts: string[] = [];
		expect(await ensureCleanTree(() => [], async (p) => void prompts.push(p))).toEqual([]);
		expect(prompts).toEqual([]);
	});

	test("a dirty tree gets one worker turn; cleaned after it passes", async () => {
		let files = [" M a.txt"];
		const prompts: string[] = [];
		const left = await ensureCleanTree(
			() => files,
			async (p) => {
				prompts.push(p);
				files = [];
			},
		);
		expect(left).toEqual([]);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain(" M a.txt");
		expect(prompts[0]).toBe(buildDirtyPrompt([" M a.txt"]));
	});

	test("still dirty after the turn returns the files (caller ends the task in error), no second turn", async () => {
		let turns = 0;
		const left = await ensureCleanTree(
			() => ["?? junk.txt"],
			async () => void turns++,
		);
		expect(left).toEqual(["?? junk.txt"]);
		expect(turns).toBe(1);
	});
});

describe("shell quoting", () => {
	test("shq single-quotes and escapes embedded single quotes", () => {
		expect(shq("main")).toBe("'main'");
		expect(shq("a b")).toBe("'a b'");
		expect(shq("x;rm -rf /")).toBe("'x;rm -rf /'");
		expect(shq("$(id)`id`$HOME")).toBe("'$(id)`id`$HOME'");
		expect(shq("it's")).toBe(`'it'\\''s'`);
		expect(shq("")).toBe("''");
	});

	test("shq output round-trips through a real shell", () => {
		for (const s of ["a b", "x;echo hi", "$HOME", "it's", "'; echo pwned; '", "`id`", "a\nb"]) {
			expect(execFileSync("sh", ["-c", `printf %s ${shq(s)}`], { encoding: "utf-8" })).toBe(s);
		}
	});

	test("delivery prompt quotes the branch and default branch", () => {
		const p = buildDeliveryPrompt({ branch: "feat/x;y", defaultBranch: "origin/ma in$", task: "t" });
		expect(p).toContain("git push -u origin 'feat/x;y'");
		expect(p).toContain("--base 'ma in$' --head 'feat/x;y'");
	});

	test("engine-created branch names are conservative and planWorktree refuses others", () => {
		expect(isSafeBranchName("feat/fix-it_2.0")).toBe(true);
		for (const bad of ["-x", "a b", "a;b", "a..b", "a/", "a.lock", "a$b", "a'b", "", "/a", "a//b"]) expect(isSafeBranchName(bad)).toBe(false);
		const plan = planWorktree({ task: "Fix: ünïcode `rm` $(x); it's", worktreesDir: "/w", branchExists: () => false, pathExists: () => false });
		expect(isSafeBranchName(plan.branch)).toBe(true);
		const ok = execFileSync("git", ["check-ref-format", "--branch", plan.branch], { encoding: "utf-8" });
		expect(ok.trim()).toBe(plan.branch);
	});
});
