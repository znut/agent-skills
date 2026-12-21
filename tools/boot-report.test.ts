import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

test("boot-report uses agent.env through its installed symlink and honors AGENT_STATE_DIR", () => {
	const dir = mkdtempSync(join(tmpdir(), "boot-report-"));
	try {
		const checkout = join(dir, "checkout");
		const configured = join(dir, "state=");
		const overridden = join(dir, "override");
		for (const state of [configured, overridden]) {
			mkdirSync(join(state, "notes"), { recursive: true });
		}
		writeFileSync(join(configured, "notes/pm-cc-platform.md"), "Configured handoff\n## First thing tomorrow\n- Measure CPU\n");
		writeFileSync(join(overridden, "notes/pm-cc-platform.md"), "Override handoff\n".repeat(80) + "Hidden line\n");
		writeFileSync(join(dir, "agent.env"), `# settings\r\nstate_dir=${configured}\r\n`);
		expect(spawnSync("git", ["init", "-q", checkout]).status).toBe(0);

		const link = join(dir, "boot-report");
		symlinkSync(join(import.meta.dir, "boot-report.sh"), link);
		const gh = join(dir, "gh");
		writeFileSync(gh, `#!/bin/sh
case "$1 $2" in
	"api user") printf '%s\n' test-bot ;;
	"pr list") exit 1 ;;
esac
`);
		chmodSync(gh, 0o755);
		const run = (state: string, role = "pm-cc-platform", path = dir) => spawnSync("bash", [link, role], {
			cwd: checkout,
			env: {
				...process.env,
				PATH: `${path}:${dir}:${dirname(process.execPath)}:${process.env.PATH}`,
				BGH_TOKEN_FILE: gh,
				AGENT_STATE_DIR: state,
				AGENT_TOOLS_HOME: dir,
				GH_CONFIG_DIR: dir,
				GH_TOKEN: "",
				GITHUB_TOKEN: "",
				CLAUDE_CODE_SESSION_ID: "",
				CODEX_THREAD_ID: "",
				PI_SESSION_ID: "",
			},
			encoding: "utf8",
		});
		const origin = join(dir, "origin.git");
		expect(spawnSync("git", ["init", "--bare", "-q", origin]).status).toBe(0);
		expect(spawnSync("git", ["remote", "add", "origin", "git@github.com:org/app.git"], { cwd: checkout }).status).toBe(0);
		expect(spawnSync("git", ["config", `url.${origin}.insteadOf`, "git@github.com:org/app.git"], { cwd: checkout }).status).toBe(0);
		mkdirSync(join(dir, "config"));
		mkdirSync(join(dir, "var"));
		symlinkSync(configured, join(dir, "var/project"));
		const subscriptions = join(dir, "config/project.json");
		const project = { name: "project", org: "org", repo: "app" };
		const setLanes = (lanes?: Record<string, string[]>) => writeFileSync(subscriptions, JSON.stringify({ ...project, lanes }));
		setLanes({ "pm-cc-platform": ["platform", "control-plane"] });
		const fromFile = run("");
		expect(fromFile.status).toBe(0);
		expect(fromFile.stdout).toContain(join(import.meta.dir, "watch/README.md"));
		expect(fromFile.stdout).toContain("Configured handoff");
		expect(fromFile.stdout).toContain("action:  lead your boot reply with ## First thing tomorrow");
		expect(fromFile.stdout).toContain("Watched lanes: platform control-plane");
		expect(fromFile.stdout).toContain("identity: test-bot (via gh)\n");
		const shim = join(dir, "shim");
		mkdirSync(shim);
		symlinkSync(join(import.meta.dir, "bgh/bgh"), join(shim, "gh"));
		const viaBgh = run("", "pm-cc-platform", shim);
		expect(viaBgh.stdout).toContain("identity: test-bot (via bgh)\n");
		expect(viaBgh.stdout).not.toContain("gh-wrapper");
		const status = join(overridden, "gh-status/status");
		mkdirSync(status, { recursive: true });
		for (const [number, labels] of [[17, ["lane:platform"]], [18, ["lane:portal"]], [19, ["lane:platform", "role:pm-cc-platform"]]]) {
			writeFileSync(join(status, `pr-${number}.json`), JSON.stringify({ number, labels, state: "OPEN" }) + "\n");
		}
		mkdirSync(join(overridden, "gh-status/events"));
		writeFileSync(join(overridden, "gh-status/events/issue-2.log"), '{"type":"commented","body":"unrouted comment"}\n');
		writeFileSync(join(status, "state.json"), "{}");
		const fromEnv = run(overridden);
		expect(fromEnv.status).toBe(0);
		expect(fromEnv.stdout).toContain("Override handoff");
		expect(fromEnv.stdout).not.toContain("Hidden line");
		expect(fromEnv.stdout).not.toContain("action:  lead your boot reply");
		const open = fromEnv.stdout.split("## Open PRs")[1].split("## Board Ready")[0];
		expect(open).toContain("#17");
		expect(open).toContain("#19");
		expect(open).not.toContain("#18");
		expect(open).not.toContain("warn:");
		for (const n of [20, 21, 22]) {
			writeFileSync(join(status, `pr-${n}.json`), JSON.stringify({ number: n, labels: ["lane:platform"], state: "OPEN", isDraft: true }) + "\n");
		}
		expect(run(overridden).stdout).toContain("warn: 3 Draft PRs open — finish, cut scope, or close before opening more");
		expect(fromEnv.stdout).not.toContain("unrouted comment");
		const qa = run(overridden, "pm-cd-qa");
		expect(qa.stdout).toContain("watch-lane pm-cd-qa --mcp-server");
		expect(qa.stdout).not.toContain("#17");
		mkdirSync(join(checkout, ".agent"));
		writeFileSync(join(checkout, ".agent/lane-subscriptions.json"), "{}");
		setLanes();
		const all = run(overridden);
		expect(all.stdout).toContain("Watched lanes: all");
		expect(all.stdout).toContain("#17");
		expect(all.stdout).toContain("#18");
		setLanes({ "pm-cc-product": ["portal", "emr"] });
		const product = run(overridden, "pm-cc-product");
		expect(product.status).toBe(0);
		expect(product.stdout).toContain("Watched lanes: portal emr");
		expect(product.stdout).toContain("#18");
		expect(product.stdout).not.toContain("#17");
		expect(run(overridden, "tl-platform").status).toBe(2);
		const slug = realpathSync(checkout).replaceAll("/", "-");
		const claudeCfg = join(dir, "claude-cfg");
		const projDir = join(claudeCfg, "projects", slug);
		mkdirSync(projDir, { recursive: true });
		writeFileSync(join(projDir, "sess-old.jsonl"), '{"subtype":"compact_boundary"}\n'.repeat(3));
		const rotated = spawnSync("bash", [link, "pm-cc-platform"], {
			cwd: checkout,
			env: {
				...process.env,
				PATH: `${dir}:${dirname(process.execPath)}:${process.env.PATH}`,
				BGH_TOKEN_FILE: gh,
				AGENT_STATE_DIR: overridden,
				AGENT_TOOLS_HOME: dir,
				GH_CONFIG_DIR: dir,
				GH_TOKEN: "",
				GITHUB_TOKEN: "",
				CLAUDE_CONFIG_DIR: claudeCfg,
				CLAUDE_CODE_SESSION_ID: "sess-old",
				CODEX_THREAD_ID: "",
				PI_SESSION_ID: "",
			},
			encoding: "utf8",
		});
		expect(rotated.status).toBe(0);
		expect(rotated.stdout).toContain("warn:    this session already has 3 compactions");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
