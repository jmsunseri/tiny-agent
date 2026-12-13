import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	CAUSES, CLAIRIC_MODEL, CLEF_MODEL, VERDICTS,
	beginCase, callWithRetry, canonical, caseHash, errorCause, finishEval,
	isRetryable, promptOf, sanitize, stringify, titleFor, writeAtomic,
} from "../tools/eval/result.mjs";

const dirs = [];

function tempDir() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tiny-eval-result-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
	dirs.length = 0;
	vi.restoreAllMocks();
});

function quiet() {
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
}

function weatherCase(extra = {}) {
	return Object.assign({
		id: "w-now-outside",
		prompt: "how is it outside",
		expectTool: "weather",
		expect: "current conditions; no forecast language",
	}, extra);
}

describe("case identity", () => {
	it("hashes equal definitions the same whatever the key order", () => {
		const a = { id: "x", prompt: "p", expectTool: "weather" };
		const b = { expectTool: "weather", prompt: "p", id: "x" };
		expect(caseHash(a)).toBe(caseHash(b));
		expect(caseHash(a)).toHaveLength(8);
	});

	it("hashes a changed definition differently", () => {
		expect(caseHash({ id: "x", prompt: "p" })).not.toBe(caseHash({ id: "x", prompt: "q" }));
	});

	it("keeps array order and ignores undefined and functions", () => {
		expect(canonical({ b: [1, 2], a: undefined, c: () => 1 })).toBe('{"b":[1,2]}');
		expect(canonical([1, 2])).not.toBe(canonical([2, 1]));
	});

	it("titles a case with its prompt and short expectation", () => {
		expect(titleFor(weatherCase())).toBe("“how is it outside” → current conditions; no forecast language");
	});

	it("leaves a long rubric out of the title", () => {
		const item = { id: "q01", text: "What is the rate?", expect: "x".repeat(200) };
		expect(titleFor(item)).toBe("“What is the rate?”");
	});

	it("titles a multi-turn case with every turn", () => {
		const item = { id: "p1", q1: "How tall is it?", q2: "Is that taller?" };
		expect(titleFor(item)).toBe("“How tall is it?” → “Is that taller?”");
		expect(promptOf(item)).toEqual(["How tall is it?", "Is that taller?"]);
	});

	it("prefers an authored title", () => {
		expect(titleFor(weatherCase({ title: "Outside right now" }))).toBe("Outside right now");
	});
});

describe("verdicts and causes", () => {
	it("passes when every check passes", () => {
		const rec = beginCase(weatherCase());
		rec.check("expectTool", "weather", "weather", true);
		expect(rec.verdict).toBe("pass");
		expect(rec.cause).toBe("output");
	});

	it("fails with the earliest stage when several checks fail", () => {
		const rec = beginCase(weatherCase());
		rec.check("expectReplyContains", "rain", "no", false);
		rec.check("expectTool", "weather", "set_timer", false);
		expect(rec.verdict).toBe("fail");
		expect(rec.cause).toBe("routing");
	});

	it("records an error with its own cause", () => {
		const rec = beginCase(weatherCase());
		rec.check("expectTool", "weather", "weather", true);
		rec.error("weather tool failed", "app");
		expect(rec.verdict).toBe("error");
		expect(rec.cause).toBe("app");
		expect(rec.toJSON().error).toBe("weather tool failed");
	});

	it("treats a low-confidence judge pass as uncertain", () => {
		const rec = beginCase({ id: "q01", text: "?" });
		rec.judge({ rubric: "r", answer: "a", choice: "pass", pPass: 0.6, confidence: 0.6 });
		expect(rec.verdict).toBe("uncertain");
	});

	it("treats a confident judge fail as a failure and an unsure one as uncertain", () => {
		const sure = beginCase({ id: "q01", text: "?" });
		sure.judge({ rubric: "r", answer: "a", choice: "fail", pPass: 0.05, confidence: 0.95 });
		expect(sure.verdict).toBe("fail");

		const unsure = beginCase({ id: "q01", text: "?" });
		unsure.judge({ rubric: "r", answer: "a", choice: "fail", pPass: 0.45, confidence: 0.55 });
		expect(unsure.verdict).toBe("uncertain");
	});

	it("excludes a case whose only failures are excluded", () => {
		const rec = beginCase({ id: "q04", text: "?", excluded: "the payload drops URLs" });
		rec.exclude("the payload drops URLs");
		rec.judge({ rubric: "r", answer: "a", choice: "fail", pPass: 0.01, confidence: 0.99 });
		expect(rec.verdict).toBe("excluded");
		expect(rec.cause).toBe("app");
	});

	it("still fails when a turn outside the exclusion fails", () => {
		const rec = beginCase({ id: "p2", q1: "a", q2: "b" });
		rec.exclude("follow-up cannot be answered", 2);
		rec.judge({ turn: 1, rubric: "r", answer: "a", choice: "fail", pPass: 0.02, confidence: 0.98 });
		rec.judge({ turn: 2, rubric: "r", answer: "b", choice: "fail", pPass: 0.02, confidence: 0.98 });
		expect(rec.verdict).toBe("fail");
	});

	it("keeps verdict and cause inside the allowed sets", () => {
		const rec = beginCase(weatherCase());
		rec.check("somethingNew", 1, 2, false);
		expect(VERDICTS).toContain(rec.verdict);
		expect(CAUSES).toContain(rec.cause);
		expect(rec.cause).toBe("output");
	});
});

describe("stripping machine-specific strings", () => {
	it("replaces absolute paths and redacts secrets", () => {
		const out = sanitize({
			where: process.cwd() + "/tools/eval/x.mjs",
			home: os.homedir() + "/.config/tiny-agent/eval.json",
			other: "/home/someone-else/project/file.js",
			key: "token is sk-abcdefgh-12345678 here",
		}, ["sk-abcdefgh-12345678"]);
		expect(out.where).toBe("<repo>/tools/eval/x.mjs");
		expect(out.home).toBe("<home>/.config/tiny-agent/eval.json");
		expect(out.other).toBe("<home>/project/file.js");
		expect(out.key).toBe("token is <redacted> here");
	});

	it("turns dates and errors into plain JSON and drops undefined", () => {
		const error = new Error("boom");
		error.code = "network";
		const out = sanitize({ when: new Date("2026-12-13T00:00:00Z"), error, gone: undefined, fn: () => 1 });
		expect(out).toEqual({ when: "2026-12-13T00:00:00.000Z", error: { name: "Error", message: "boom", code: "network" } });
	});
});

describe("retrying calls", () => {
	it("reads structured signals only", () => {
		expect(isRetryable({ code: "network" })).toBe(true);
		expect(isRetryable({ code: "timeout" })).toBe(true);
		expect(isRetryable({ code: "deadline" })).toBe(true);
		expect(isRetryable({ status: 429 })).toBe(true);
		expect(isRetryable({ status: 503 })).toBe(true);
		expect(isRetryable({ code: "cloudflare-capacity", status: 429 })).toBe(true);
		expect(isRetryable({ code: "cloudflare-quota", status: 429 })).toBe(false);
		expect(isRetryable({ status: 400 })).toBe(false);
		expect(isRetryable({ code: "bad-clef" })).toBe(false);
		expect(isRetryable(null)).toBe(false);
	});

	it("classifies an error's cause", () => {
		expect(errorCause({ code: "network" })).toBe("transport");
		expect(errorCause({ code: "cloudflare-quota", status: 429 })).toBe("transport");
		expect(errorCause({ code: "bad-clef" })).toBe("app");
	});

	it("retries a retryable failure and gives up on the third", async () => {
		let calls = 0;
		const outcome = await callWithRetry(async () => {
			calls++;
			return { err: { code: "network" }, value: null };
		}, { attempts: 3, baseMs: 1 });
		expect(calls).toBe(3);
		expect(outcome.err).toEqual({ code: "network" });
		expect(outcome.attempts).toBe(3);
	});

	it("stops at the first non-retryable failure", async () => {
		let calls = 0;
		const outcome = await callWithRetry(async () => {
			calls++;
			return { err: { code: "bad-clef" }, value: null };
		}, { attempts: 3, baseMs: 1 });
		expect(calls).toBe(1);
		expect(outcome.attempts).toBe(1);
	});

	it("returns the first success", async () => {
		let calls = 0;
		const outcome = await callWithRetry(async () => {
			calls++;
			return calls === 2 ? { err: null, value: "ok" } : { err: { status: 500 }, value: null };
		}, { attempts: 3, baseMs: 1 });
		expect(calls).toBe(2);
		expect(outcome.value).toBe("ok");
	});
});

describe("writing a result", () => {
	it("lays out short flat structures on one line and long ones indented", () => {
		expect(stringify({ a: 1, b: "two" })).toBe('{ "a": 1, "b": "two" }');
		expect(stringify([1, 2, 3])).toBe("[1, 2, 3]");
		expect(stringify({})).toBe("{}");
		expect(stringify([])).toBe("[]");
		expect(stringify({ long: "x".repeat(200) })).toBe('{\n  "long": "' + "x".repeat(200) + '"\n}');
		expect(stringify({ list: [{ n: 1 }, { n: 2 }] })).toBe('{\n  "list": [\n    { "n": 1 },\n    { "n": 2 }\n  ]\n}');
		const round = JSON.parse(stringify({ s: "line\nbreak", deep: { a: [1, { b: 2 }] } }));
		expect(round).toEqual({ s: "line\nbreak", deep: { a: [1, { b: 2 }] } });
	});

	function twoCases() {
		const pass = beginCase(weatherCase());
		pass.check("expectTool", "weather", "weather", true);
		pass.end({ ms: 12, reply: "It is 21 degrees." });
		const fail = beginCase(weatherCase({ id: "w-rain-tomorrow" }));
		fail.check("expectTool", "weather", "set_timer", false);
		fail.step("clef", { label: "router", in: { state: "s" }, out: { answers: {} }, ms: 4 });
		fail.end({ ms: 20, reply: "Timer set." });
		return [pass, fail];
	}

	it("writes the envelope and one record per case", () => {
		quiet();
		const dir = tempDir();
		const { exitCode, file, result } = finishEval("weather", {
			startedAt: new Date().toISOString(),
			cases: twoCases(),
			models: { clef: CLEF_MODEL },
			dir,
		});
		expect(exitCode).toBe(1);
		expect(file).toBe(path.join(dir, "weather.json"));
		const written = JSON.parse(fs.readFileSync(file, "utf8"));
		expect(written.eval).toBe("weather");
		expect(written.command).toBe("npm run eval -- weather");
		expect(written.models).toEqual({ clef: CLEF_MODEL });
		expect(typeof written.commit).toBe("string");
		expect(Array.isArray(written.changedFiles)).toBe(true);
		expect(written.cases.map(item => item.verdict)).toEqual(["pass", "fail"]);
		expect(written.cases[1].cause).toBe("routing");
		expect(written.cases[1].chain[0]).toEqual({ stage: "clef", label: "router", in: { state: "s" }, out: { answers: {} }, ms: 4 });
		expect(result.cases[0].reply).toBe("It is 21 degrees.");
	});

	it("writes nothing for a check run", () => {
		quiet();
		const dir = tempDir();
		const { exitCode, file } = finishEval("weather", {
			startedAt: new Date().toISOString(),
			cases: twoCases(),
			only: "w-rain-tomorrow",
			dir,
		});
		expect(exitCode).toBe(1);
		expect(file).toBeNull();
		expect(fs.readdirSync(dir)).toEqual([]);
	});

	it("exits 0 when every case passes or is excluded", () => {
		quiet();
		const dir = tempDir();
		const pass = beginCase(weatherCase());
		pass.check("expectTool", "weather", "weather", true);
		const excluded = beginCase({ id: "q04", text: "?", excluded: "app" });
		excluded.exclude("app");
		excluded.judge({ rubric: "r", answer: "a", choice: "fail", pPass: 0, confidence: 1 });
		const { exitCode } = finishEval("weather", { startedAt: new Date().toISOString(), cases: [pass, excluded], dir });
		expect(exitCode).toBe(0);
	});

	it("replaces a file without leaving a temp file behind", () => {
		const dir = tempDir();
		const file = path.join(dir, "x.json");
		writeAtomic(file, "one");
		writeAtomic(file, "two");
		expect(fs.readFileSync(file, "utf8")).toBe("two");
		expect(fs.readdirSync(dir)).toEqual(["x.json"]);
	});
});

describe("decision model ids", () => {
	it("match the ids the app calls", () => {
		const source = fs.readFileSync(path.join(process.cwd(), "src/pkjs/agent/cloudflare.js"), "utf8");
		expect(source).toContain("'" + CLEF_MODEL + "'");
		expect(source).toContain("'" + CLAIRIC_MODEL + "'");
	});
});
