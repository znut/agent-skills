import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "upload-screenshot.sh");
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
	env = { HOME: dir, PATH: `${bin}:${process.env.PATH}`, UPLOAD_CALLS: calls };
	git("init", "-q");
	git("remote", "add", "origin", "git@github.com:test-owner/test-repo.git");
	writeFileSync(join(checkout, "before.png"), "before");
	writeFileSync(join(checkout, "after.png"), "after");
	writeFileSync(join(bin, "cwebp"), '#!/usr/bin/env bash\ncp "$6" "$8"\n', { mode: 0o755 });
	writeFileSync(join(bin, "bun"), `#!/usr/bin/env bash
if [[ $# == 2 ]]; then
	printf '%s\\n' 'test-uuid'
else
	printf '%s %s %s %s\\n' "$3" "$4" "$AWS_ACCESS_KEY_ID" "$AWS_SECRET_ACCESS_KEY" >> "$UPLOAD_CALLS"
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
		"https://config-account.r2.cloudflarestorage.com config-bucket config-key config-secret\n",
	);
});

test("takes missing values from the GitHub repository config and keeps environment overrides", () => {
	git("remote", "set-url", "origin", "https://github.com/test-owner/test-repo");
	writeConfig("test-repo/r2-screenshots.env");
	writeConfig("ezopd-r2-screenshots.env", { ...settings, R2_BUCKET: "legacy-bucket" });
	const result = run(["pr-42", "after.png", "Example Label"], {
		R2_ACCOUNT_ID: "env-account",
		R2_PUBLIC_HOST: "env.example",
	});
	expect(result.exitCode).toBe(0);
	expect(result.stdout.toString()).toContain("![Example Label](https://env.example/pr-42/test-uuid-example-label.webp)");
	expect(readFileSync(calls, "utf8")).toBe(
		"https://env-account.r2.cloudflarestorage.com config-bucket config-key config-secret\n",
	);
});

test("falls back to legacy config and publishes before and after URLs", () => {
	writeConfig("ezopd-r2-screenshots.env");
	const result = run(["--pair", "42", "before.png", "after.png", "Example"]);
	expect(result.exitCode).toBe(0);
	expect(result.stdout.toString()).toContain("![Example-before](https://config.example/pr-42/test-uuid-example-before.webp)");
	expect(result.stdout.toString()).toContain("![Example-after](https://config.example/pr-42/test-uuid-example-after.webp)");
	expect(readFileSync(calls, "utf8").trimEnd().split("\n")).toHaveLength(2);
});

test("uses the existing EZ-OPD Keychain service after the config file moves", () => {
	git("remote", "set-url", "origin", "git@github.com:EZ-OPD/ez-opd-services.git");
	mkdirSync(join(dir, ".config", "ez-opd-services"));
	writeConfig("ez-opd-services/r2-screenshots.env", {
		R2_ACCOUNT_ID: "config-account",
		R2_BUCKET: "config-bucket",
		R2_PUBLIC_HOST: "config.example",
	});
	writeFileSync(join(dir, "bin", "security"), `#!/usr/bin/env bash
[[ "$1 $2 $3 $4 $6" == 'find-generic-password -s ezopd-r2-screenshots -a -w' ]] || exit 1
printf '%s\\n' "keychain-$5"
`, { mode: 0o755 });
	const result = run(["42", "after.png"]);
	expect(result.exitCode).toBe(0);
	expect(readFileSync(calls, "utf8")).toBe(
		"https://config-account.r2.cloudflarestorage.com config-bucket keychain-R2_ACCESS_KEY_ID keychain-R2_SECRET_ACCESS_KEY\n",
	);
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
