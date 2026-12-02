import { describe, expect, it } from "bun:test";
import { findings } from "./index";

const types = new Set(["checks-failure", "changes-requested"]);
const line = (at: string, type: string, extra: Record<string, unknown> = {}) =>
	JSON.stringify({ at, type, ...extra });

describe("pr-watch findings", () => {
	it("reports a wanted type after the session started", () => {
		const text = [
			line("2026-12-02T05:00:00.000Z", "checks-success"),
			line("2026-12-02T05:37:37.797Z", "checks-failure", { sha: "7248437" }),
		].join("\n");

		expect(findings("pr-8318.log", text, { types, since: Date.parse("2026-12-02T04:00:00Z") })).toEqual([
			{
				pr: 8318,
				type: "checks-failure",
				at: Date.parse("2026-12-02T05:37:37.797Z"),
				detail: "",
				key: "8318:checks-failure:7248437",
			},
		]);
	});

	it("ignores events from before the session and types not wanted", () => {
		const text = [
			line("2026-12-01T05:00:00.000Z", "checks-failure"),
			line("2026-12-02T06:00:00.000Z", "merged"),
		].join("\n");

		expect(findings("pr-8318.log", text, { types, since: Date.parse("2026-12-02T04:00:00Z") })).toEqual([]);
	});

	it("carries the actor and the first line of a review body", () => {
		const text = line("2026-12-02T06:10:00.000Z", "changes-requested", {
			actor: "znut",
			body: "Body is 17 lines; cap 15\nmore detail",
		});

		expect(findings("pr-99.log", text, { types, since: 0 })[0]?.detail).toBe("znut: Body is 17 lines; cap 15");
	});

	it("keeps only the PRs asked for, and skips files that are not PR logs", () => {
		const text = line("2026-12-02T06:10:00.000Z", "checks-failure");
		const only = new Set([8320]);

		expect(findings("pr-8318.log", text, { types, since: 0, only })).toEqual([]);
		expect(findings("pr-8320.log", text, { types, since: 0, only })).toHaveLength(1);
		expect(findings("ci.log", text, { types, since: 0 })).toEqual([]);
	});

	it("gives a repeated state one key so it reports once, and a new sha its own", () => {
		const text = [
			line("2026-12-02T06:00:00.000Z", "checks-failure", { sha: "aaa" }),
			line("2026-12-02T07:00:00.000Z", "checks-failure", { sha: "aaa" }),
			line("2026-12-02T08:00:00.000Z", "checks-failure", { sha: "bbb" }),
		].join("\n");

		expect([...new Set(findings("pr-8318.log", text, { types, since: 0 }).map((f) => f.key))]).toEqual([
			"8318:checks-failure:aaa",
			"8318:checks-failure:bbb",
		]);
	});

	it("skips malformed lines instead of failing", () => {
		const text = ["not json", "", line("2026-12-02T06:10:00.000Z", "checks-failure")].join("\n");

		expect(findings("pr-1.log", text, { types, since: 0 })).toHaveLength(1);
	});
});
