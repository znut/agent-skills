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

test("the path labeler takes over at main even for a worker on an older branch", () => {
	const git = (...args: string[]) => {
		const r = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.test", ...args], { cwd: repo })
		expect(r.status).toBe(0)
	}
	const runtime = join(dir, "runtime")
	const record = join(runtime, "run-records/task")
	mkdirSync(record, { recursive: true })
	writeFileSync(join(record, "cwd"), repo)
	writeFileSync(join(record, "lane"), "platform")
	const create = () => run(["pr", "create", "--draft", "--label", "docs"], { AGENT_RUNTIME_DIR: runtime }).log
	git("commit", "--allow-empty", "--no-gpg-sign", "-m", "base")
	git("update-ref", "refs/remotes/origin/main", "HEAD")
	mkdirSync(join(repo, ".github"), { recursive: true })
	writeFileSync(join(repo, ".github/labeler.yml"), "'lane:platform':\n  - changed-files: []\n")
	git("add", ".github")
	git("commit", "--no-gpg-sign", "-m", "path labels")
	expect(create()).toEqual(["pr create --draft --label docs --label lane:platform"])
	git("update-ref", "refs/remotes/origin/main", "HEAD")
	git("checkout", "--detach", "HEAD~1")
	expect(create()).toEqual(["pr create --draft --label docs"])
	expect(readFileSync(join(record, "lane"), "utf8")).toBe("platform")
})
