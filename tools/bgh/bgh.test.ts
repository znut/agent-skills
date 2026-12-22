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

test("jev PO gate labels needs-po before non-draft pr create and before pr ready", () => {
	const jdir = mkdtempSync(join(tmpdir(), "bgh-jev-"))
	const jrepo = join(jdir, "repo")
	const jbin = join(jdir, "bin")
	const jcalls = join(jdir, "calls")
	const gateBin = join(jdir, "fake-jev-gate")
	mkdirSync(jbin)
	mkdirSync(join(jrepo, ".github/workflows"), { recursive: true })
	writeFileSync(join(jrepo, ".github/workflows/auto-merge.yml"), "name: Auto-merge\n")
	const git = (...args: string[]) => {
		const r = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.test", ...args], { cwd: jrepo })
		expect(r.status).toBe(0)
	}
	git("init", "-q", "-b", "feat/y")
	git("add", ".github")
	git("commit", "--no-gpg-sign", "-m", "base")
	git("update-ref", "refs/remotes/origin/main", "HEAD")
	writeFileSync(join(jrepo, "page.txt"), "hello\n")
	git("add", "page.txt")
	git("commit", "--no-gpg-sign", "-m", "new page")

	writeFileSync(
		join(jbin, "gh"),
		`#!/bin/sh
printf '%s\\n' "$*" >> "$CALLS"
case "$1 $2" in
	"pr create") printf '%s\\n' https://github.com/o/r/pull/9 ;;
	"pr view")
		case " $* " in
			*" --json number,"*) printf '%s\\n' '{"number":9,"title":"New screen","body":"b","labels":[],"reviews":[],"files":[],"baseRefName":"main"}' ;;
			*) printf '%s\\n' "https://github.com/o/r/pull/9 main" ;;
		esac ;;
	"pr list") printf '%s\\n' "https://github.com/o/r/pull/9 main" ;;
	"pr diff") printf '%s\\n' "diff --git a/x b/x" ;;
	"pr edit"|"pr ready"|"pr merge") exit 0 ;;
	"repo view") printf '%s\\n' main ;;
esac
`,
	)
	chmodSync(join(jbin, "gh"), 0o755)
	writeFileSync(gateBin, "#!/bin/sh\nexit \"${GATE_RC:-0}\"\n")
	chmodSync(gateBin, 0o755)

	const jrun = (args: string[], gateRc: string) => {
		rmSync(jcalls, { force: true })
		const r = spawnSync(join(import.meta.dir, "bgh"), args, {
			cwd: jrepo,
			env: {
				...process.env,
				PATH: `${jbin}:${process.env.PATH}`,
				GH_TOKEN: "fixture",
				AGENT_STATE_DIR: jdir,
				CLAUDE_CODE_SESSION_ID: "",
				PI_SESSION_ID: "",
				CODEX_THREAD_ID: "",
				AGENT_RUNTIME_DIR: join(jdir, "runtime"),
				GIT_CONFIG_GLOBAL: "/dev/null",
				CALLS: jcalls,
				BGH_JEV_PO_GATE: gateBin,
				GATE_RC: gateRc,
			},
			encoding: "utf8",
		})
		const log = readFileSync(jcalls, "utf8").trim().split("\n")
		return { ...r, log }
	}

	try {
		// Hold on non-draft pr create injects --label needs-po before gh pr create
		const cHold = jrun(["pr", "create", "--title", "New screen", "--body", "b"], "10")
		expect(cHold.status).toBe(0)
		expect(cHold.log[0]).toBe("pr create --title New screen --body b --label needs-po")

		// Pass on non-draft pr create does NOT inject --label needs-po
		const cPass = jrun(["pr", "create", "--title", "Fix typo", "--body", "b"], "0")
		expect(cPass.status).toBe(0)
		expect(cPass.log[0]).toBe("pr create --title Fix typo --body b")

		// Hold on pr ready runs pr edit --add-label needs-po BEFORE pr ready
		const rHold = jrun(["pr", "ready", "9"], "10")
		expect(rHold.status).toBe(0)
		const editIdx = rHold.log.indexOf("pr edit 9 --add-label needs-po")
		const readyIdx = rHold.log.indexOf("pr ready 9")
		expect(editIdx).toBeGreaterThan(-1)
		expect(readyIdx).toBeGreaterThan(editIdx)

		// Pass on pr ready does NOT run pr edit
		const rPass = jrun(["pr", "ready", "9"], "0")
		expect(rPass.status).toBe(0)
		expect(rPass.log.some((l) => l.startsWith("pr edit"))).toBe(false)
	} finally {
		rmSync(jdir, { recursive: true, force: true })
	}
})

test("pr close also deletes the branch", () => {
	expect(run(["pr", "close", "7"]).log[0]).toBe("pr close 7 --delete-branch");
	expect(run(["pr", "close", "7", "-d"]).log[0]).toBe("pr close 7 -d");
});
