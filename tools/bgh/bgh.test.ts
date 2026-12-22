import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "bgh-auto-merge-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const repo = join(dir, "repo");
const bin = join(dir, "bin");
const calls = join(dir, "calls");
mkdirSync(bin);
expect(spawnSync("git", ["init", "-q", "-b", "feat/x", repo]).status).toBe(0);
writeFileSync(join(bin, "gh"), `#!/bin/sh
printf '%s\\n' "$*" >> "$CALLS"
case "$1 $2" in
	"pr create") printf '%s\\n' https://github.com/o/r/pull/7; exit "\${CREATE_RC:-0}" ;;
	"pr view"|"pr list") [ -n "$DRAFT" ] || printf '%s\\n' "https://github.com/o/r/pull/7 \${BASE:-main}" ;;
	"repo view") printf '%s\\n' main ;;
	"label create") [ -z "$LABEL_ERROR" ] || { echo "$LABEL_ERROR" >&2; exit 1; } ;;
	"pr merge") exit "\${MERGE_RC:-0}" ;;
esac
`);
chmodSync(join(bin, "gh"), 0o755);

const run = (args: string[], env: Record<string, string> = {}) => {
	rmSync(calls, { force: true });
	const r = spawnSync(join(import.meta.dir, "bgh"), args, {
		cwd: repo,
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_TOKEN: "fixture", AGENT_STATE_DIR: dir, CLAUDE_CODE_SESSION_ID: "", PI_SESSION_ID: "", CODEX_THREAD_ID: "", AGENT_RUNTIME_DIR: join(dir, "runtime"), GIT_CONFIG_GLOBAL: "/dev/null", CALLS: calls, ...env },
		encoding: "utf8",
	});
	let log: string[] = [];
	try {
		log = readFileSync(calls, "utf8").trim().split("\n");
	} catch {}
	return { ...r, log };
};
const merge = "pr merge --auto --merge https://github.com/o/r/pull/7";

test("auto-merge stays off until the repo opts in", () => {
	expect(run(["pr", "ready", "7"]).log).toEqual(["pr ready 7"]);
	expect(run(["pr", "create", "--title", "t"]).log).toEqual(["pr create --title t"]);
	expect(spawnSync("git", ["config", "agent.auto-merge", "true"], { cwd: repo }).status).toBe(0);
});

test("a ready PR from pr create or pr ready gets auto-merge", () => {
	const created = run(["pr", "create", "--title", "t", "--body", "b"]);
	expect(created.status).toBe(0);
	expect(created.stdout).toBe("https://github.com/o/r/pull/7\n");
	expect(created.log.slice(1)).toEqual(["pr list --head feat/x --state open --json url,isDraft,baseRefName -q [.[] | select(.isDraft | not) | \"\\(.url) \\(.baseRefName)\"][0] // empty", "repo view --json defaultBranchRef -q .defaultBranchRef.name", merge]);
	expect(run(["pr", "create", "-H", "7", "--title", "Document the --draft flag"]).log[1]).toStartWith("pr list --head 7 ");

	const ready = run(["pr", "ready", "-R", "o/r", "7"]);
	expect(ready.status).toBe(0);
	expect(ready.log.slice(1)).toEqual(["pr view 7 --repo o/r --json url,isDraft,baseRefName -q select(.isDraft | not) | \"\\(.url) \\(.baseRefName)\"", "repo view o/r --json defaultBranchRef -q .defaultBranchRef.name", merge]);
});

test("a ready PR stacked on a feature branch gets no auto-merge", () => {
	const r = run(["pr", "create", "--title", "t", "--base", "feat/base"], { BASE: "feat/base" });
	expect(r.status).toBe(0);
	expect(r.log).not.toContain(merge);
	expect(r.stderr).toContain("not the default branch");
});

test("drafts, undo, help and a failed command leave auto-merge off", () => {
	expect(run(["pr", "create", "--draft", "--title", "t"]).log).toHaveLength(1);
	expect(run(["pr", "create", "--help"]).log).toHaveLength(1);
	expect(run(["pr", "ready", "7", "--undo"]).log).toHaveLength(1);
	expect(run(["pr", "ready", "7"], { DRAFT: "1" }).log).not.toContain(merge);
	const failed = run(["pr", "create", "--title", "t"], { CREATE_RC: "3" });
	expect(failed.status).toBe(3);
	expect(failed.log).toHaveLength(1);
});

test("a failed auto-merge warns and keeps the command's success", () => {
	const r = run(["pr", "ready", "7"], { MERGE_RC: "1" });
	expect(r.status).toBe(0);
	expect(r.log).toContain(merge);
	expect(r.stderr).toContain("auto-merge not enabled for https://github.com/o/r/pull/7");
});

test("pr create adds its lane's label, creating it when missing; the lane main has none", () => {
	const runtime = join(dir, "runtime")
	const record = join(runtime, "run-records/task")
	mkdirSync(record, { recursive: true })
	writeFileSync(join(record, "cwd"), repo)
	const create = (lane: string, env: Record<string, string> = {}, ...args: string[]) => {
		writeFileSync(join(record, "lane"), lane)
		return run(["pr", "create", "--draft", ...args], { AGENT_RUNTIME_DIR: runtime, ...env })
	}
	const labelled = ["label create lane:opd", "pr create --draft --label lane:opd"]
	expect(create("opd").log).toEqual(labelled)
	expect(create("opd", { LABEL_ERROR: 'label with name "lane:opd" already exists' }).log).toEqual(labelled)
	const denied = create("opd", { LABEL_ERROR: "HTTP 403" })
	expect(denied.status).toBe(0)
	expect(denied.log.at(-1)).toBe("pr create --draft")
	expect(denied.stderr).toContain("could not create the label lane:opd")
	writeFileSync(join(record, "role"), "pm-cc-hrm\n")
	for (const lane of ["accounting", "pm-cc-hrm", ""]) expect(create(lane).log.at(-1)).toBe("pr create --draft --label lane:hrm")
	writeFileSync(join(record, "role"), "pm-cc-main\n")
	expect(create("app").log).toEqual(["pr create --draft"])
	rmSync(join(record, "role"))
	expect(create("main").log).toEqual(["pr create --draft"])
	expect(create("opd", {}, "--help").log).toEqual(["pr create --draft --help"])
	rmSync(record, { recursive: true })
})

test("pr close also deletes the branch", () => {
	expect(run(["pr", "close", "7"]).log[0]).toBe("pr close 7 --delete-branch");
	expect(run(["pr", "close", "7", "-d"]).log[0]).toBe("pr close 7 -d");
});
