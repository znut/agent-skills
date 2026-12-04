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
		writeFileSync(join(configured, "notes/tl-platform.md"), "Configured handoff\n");
		writeFileSync(join(overridden, "notes/tl-platform.md"), "Override handoff\n");
		writeFileSync(join(dir, "agent.env"), `# settings\r\nstate_dir=${configured}\r\n`);
		expect(spawnSync("git", ["init", "-q", checkout]).status).toBe(0);

		const link = join(dir, "boot-report");
		symlinkSync(join(import.meta.dir, "boot-report.sh"), link);
		const gh = join(dir, "gh");
		writeFileSync(gh, `#!/bin/sh
case "$1 $2" in
	"api user") printf '%s\n' test-bot ;;
	"pr list") printf '%s\n' '[{"number":17,"labels":[{"name":"lane:pm"}]},{"number":18,"labels":[{"name":"lane:product"}]}]' ;;
esac
`);
		chmodSync(gh, 0o755);
		const run = (state: string, role = "tl-platform") => spawnSync("bash", [link, role], {
			cwd: checkout,
			env: {
				...process.env,
				PATH: `${dir}:${process.env.PATH}`,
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
		expect(fromFile.stdout).toContain("Configured handoff");
		const fromEnv = run(overridden);
		expect(fromEnv.status).toBe(0);
		expect(fromEnv.stdout).toContain("Override handoff");
		const pm = run(overridden, "pm");
		expect(pm.status).toBe(0);
		expect(pm.stdout).toContain("#17");
		expect(pm.stdout).not.toContain("#18");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
