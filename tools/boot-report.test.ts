import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("boot-report uses agent.env through its installed symlink and honors AGENT_STATE_DIR", () => {
	const dir = mkdtempSync(join(tmpdir(), "boot-report-"));
	try {
		const checkout = join(dir, "checkout");
		const configured = join(dir, "state=");
		const overridden = join(dir, "override");
		for (const state of [configured, overridden]) {
			mkdirSync(join(state, "notes"), { recursive: true });
		}
		writeFileSync(join(configured, "notes/pm-cc-platform.md"), "Configured handoff\n");
		writeFileSync(join(overridden, "notes/pm-cc-platform.md"), "Override handoff\n".repeat(40) + "Hidden line\n");
		writeFileSync(join(dir, "agent.env"), `# settings\r\nstate_dir=${configured}\r\n`);
		expect(spawnSync("git", ["init", "-q", checkout]).status).toBe(0);

		const link = join(dir, "boot-report");
		symlinkSync(join(import.meta.dir, "boot-report.sh"), link);
		const gh = join(dir, "gh");
		writeFileSync(gh, `#!/bin/sh
case "$1 $2" in
	"api user") printf '%s\n' test-bot ;;
	"pr list") printf '%s\n' '[{"number":17,"labels":[{"name":"lane:platform"}]},{"number":18,"labels":[{"name":"lane:product"}]},{"number":19,"labels":[{"name":"lane:platform"},{"name":"role:pm-cc-platform"}]}]' ;;
esac
`);
		chmodSync(gh, 0o755);
		const run = (state: string, role = "pm-cc-platform", path = dir) => spawnSync("bash", [link, role], {
			cwd: checkout,
			env: {
				...process.env,
				PATH: `${path}:${dir}:${process.env.PATH}`,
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
		const fromFile = run("");
		expect(fromFile.status).toBe(0);
		expect(fromFile.stdout).toContain(join(import.meta.dir, "watch/README.md"));
		expect(fromFile.stdout).toContain("Configured handoff");
		expect(fromFile.stdout).toContain("identity: test-bot (via gh)\n");
		const shim = join(dir, "shim");
		mkdirSync(shim);
		symlinkSync(join(import.meta.dir, "bgh/bgh"), join(shim, "gh"));
		const viaBgh = run("", "pm-cc-platform", shim);
		expect(viaBgh.stdout).toContain("identity: test-bot (via bgh)\n");
		expect(viaBgh.stdout).not.toContain("gh-wrapper");
		mkdirSync(join(overridden, "comment-cursor"), { recursive: true });
		mkdirSync(join(overridden, "gh-status/events"), { recursive: true });
		writeFileSync(join(overridden, "comment-cursor/pm-cc-platform.json"), '{"last_seen":"2026-01-01T00:00:00.000Z"}');
		for (const [number, day, body] of [[17, "02", "lane comment"], [19, "03", "owned comment"]]) {
			writeFileSync(join(overridden, `gh-status/events/pr-${number}.log`), JSON.stringify({
				at: `2026-01-${day}T00:00:00.000Z`, type: "commented", actor: "fixture", body,
			}) + "\n");
		}
		const fromEnv = run(overridden);
		expect(fromEnv.status).toBe(0);
		expect(fromEnv.stdout).toContain("Override handoff");
		expect(fromEnv.stdout).not.toContain("Hidden line");
		const open = fromEnv.stdout.split("## Open PRs")[1].split("## Comment-cursor delta")[0];
		expect(open).toMatch(/#19[^\n]*\n#17/);
		expect(fromEnv.stdout).toMatch(/owned comment *\n[^\n]*lane comment/);
		const product = run(overridden, "pm-cc-product");
		expect(product.status).toBe(0);
		expect(product.stdout).toContain("#18");
		expect(product.stdout).not.toContain("#17");
		expect(run(overridden, "tl-platform").status).toBe(2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
