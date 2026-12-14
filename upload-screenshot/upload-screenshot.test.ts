import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "upload-screenshot.sh");
const bun = process.execPath;
let dir: string;
let checkout: string;
let calls: string;
let env: Record<string, string>;

const settings = {
	R2_ACCOUNT_ID: "config-account",
	R2_BUCKET: "config-bucket",
	R2_PUBLIC_HOST: "config.example",
	R2_ACCESS_KEY_ID: "config-key",
	R2_SECRET_ACCESS_KEY: "config-secret",
};

function writeConfig(path: string, values: Record<string, string> = settings) {
	const file = join(dir, ".config", path);
	writeFileSync(file, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(""));
}

function git(...args: string[]) {
	const result = Bun.spawnSync(["git", ...args], { cwd: checkout, env });
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

function run(args: string[], overrides: Record<string, string> = {}) {
	return Bun.spawnSync(["bash", script, ...args], { cwd: checkout, env: { ...env, ...overrides } });
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "upload-screenshot-"));
	checkout = join(dir, "worktree-with-a-different-name");
	calls = join(dir, "calls");
	const bin = join(dir, "bin");
	mkdirSync(checkout);
	mkdirSync(bin);
	mkdirSync(join(dir, ".config", "test-repo"), { recursive: true });
	env = { HOME: dir, PATH: `${bin}:${process.env.PATH}`, UPLOAD_CALLS: calls, REAL_BUN: bun };
	git("init", "-q");
	git("remote", "add", "origin", "git@github.com:test-owner/test-repo.git");
	writeFileSync(join(checkout, "before.png"), "before");
	writeFileSync(join(checkout, "after.png"), "after");
	writeFileSync(join(bin, "cwebp"), '#!/usr/bin/env bash\ncp "$6" "$8"\n', { mode: 0o755 });
	writeFileSync(join(bin, "bun"), `#!/usr/bin/env bash
if [[ $# == 2 ]]; then
	printf '%s\\n' 'test-uuid'
elif [[ "$3" == "--" ]]; then
	exec "$REAL_BUN" "$@"
else
	printf '%s %s %s %s %s\\n' "$3" "$4" "$AWS_ACCESS_KEY_ID" "$AWS_SECRET_ACCESS_KEY" "$5" >> "$UPLOAD_CALLS"
fi
`, { mode: 0o755 });
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("uses all five environment values without a GitHub remote or local config", () => {
	git("remote", "remove", "origin");
	const result = run(["30", "after.png"], settings);
	expect(result.exitCode).toBe(0);
	expect(result.stdout.toString()).toContain("![PR #30 screenshot](https://config.example/pr-30/test-uuid.webp)");
	expect(readFileSync(calls, "utf8")).toBe(
		"https://config-account.r2.cloudflarestorage.com config-bucket config-key config-secret pr-30/test-uuid.webp\n",
	);
});

test("takes missing values from the GitHub repository config and keeps environment overrides", () => {
	git("remote", "set-url", "origin", "https://github.com/test-owner/test-repo");
	writeConfig("test-repo/r2-screenshots.env");
	const result = run(["pr-42", "after.png", "Example Label"], {
		R2_ACCOUNT_ID: "env-account",
		R2_PUBLIC_HOST: "env.example",
	});
	expect(result.exitCode).toBe(0);
	expect(result.stdout.toString()).toContain("![Example Label](https://env.example/pr-42/test-uuid-example-label.webp)");
	expect(readFileSync(calls, "utf8")).toBe(
		"https://env-account.r2.cloudflarestorage.com config-bucket config-key config-secret pr-42/test-uuid-example-label.webp\n",
	);
});

test("publishes before and after URLs using the repository config", () => {
	writeConfig("test-repo/r2-screenshots.env");
	const result = run(["--pair", "42", "before.png", "after.png", "Example"]);
	expect(result.exitCode).toBe(0);
	expect(result.stdout.toString()).toContain("![Example-before](https://config.example/pr-42/test-uuid-example-before.webp)");
	expect(result.stdout.toString()).toContain("![Example-after](https://config.example/pr-42/test-uuid-example-after.webp)");
	expect(readFileSync(calls, "utf8").trimEnd().split("\n")).toHaveLength(2);
});

test("publishes a branch screenshot in a checkout with no remote", () => {
	git("remote", "remove", "origin");
	const branch = "fix/ui#(header)";
	git("symbolic-ref", "HEAD", `refs/heads/${branch}`);
	const key = `branch-${Buffer.from(branch).toString("base64url")}/test-uuid.webp`;
	const result = run([branch, "after.png"], settings);
	expect(result.exitCode).toBe(0);
	expect(result.stdout.toString()).toContain(`![Branch screenshot](https://config.example/${key})`);
	expect(readFileSync(calls, "utf8").trimEnd().split(" ").at(-1)).toBe(key);
});

test("publishes a pair under an explicitly named branch that looks like a PR", () => {
	const result = run(["--pair", "refs/heads/pr-42", "before.png", "after.png"], settings);
	const prefix = `branch-${Buffer.from("pr-42").toString("base64url")}`;
	expect(result.exitCode).toBe(0);
	for (const label of ["before", "after"]) {
		const key = `${prefix}/test-uuid-${label}.webp`;
		expect(result.stdout.toString()).toContain(`![${label}](https://config.example/${key})`);
		expect(readFileSync(calls, "utf8")).toContain(` ${key}\n`);
	}
});

test("requires the repository config when only the legacy file is present", () => {
	writeConfig("acme-r2-screenshots.env");
	const result = run(["42", "after.png"]);
	expect(result.exitCode).toBe(1);
	expect(result.stderr.toString()).toContain(join(dir, ".config", "test-repo", "r2-screenshots.env"));
	expect(existsSync(calls)).toBe(false);
});

test("requires credentials in the environment or repository config", () => {
	writeConfig("test-repo/r2-screenshots.env", {
		R2_ACCOUNT_ID: "config-account",
		R2_BUCKET: "config-bucket",
		R2_PUBLIC_HOST: "config.example",
	});
	const result = run(["42", "after.png"]);
	expect(result.exitCode).toBe(1);
	expect(result.stderr.toString()).toContain("R2_ACCESS_KEY_ID");
	expect(existsSync(calls)).toBe(false);
});

test("refuses an incomplete injected credential pair", () => {
	writeConfig("test-repo/r2-screenshots.env");
	const result = run(["42", "after.png"], { R2_ACCESS_KEY_ID: "env-key" });
	expect(result.exitCode).toBe(1);
	expect(result.stderr.toString()).toContain("set both R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY together");
	expect(existsSync(calls)).toBe(false);
});

test("refuses an identical pair before uploading either image", () => {
	const result = run(["--pair", "42", "before.png", "before.png"], settings);
	expect(result.exitCode).toBe(1);
	expect(result.stderr.toString()).toContain("BYTE-IDENTICAL");
	expect(existsSync(calls)).toBe(false);
});
