import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	beginCase, buildFixture, driftAgainst, endCase, installFreeze, takeMisses,
} from "../tools/eval/freeze.mjs";
import { beginCase as beginResultCase, finishEval } from "../tools/eval/result.mjs";

const ENV_KEYS = ["TINY_AGENT_EVAL_FIXTURE", "TINY_AGENT_EVAL_RECORD", "TINY_AGENT_EVAL_RESULT", "TINY_AGENT_EVAL_MODE"];
const dirs = [];

// The freeze layer wraps globalThis.fetch once, so the base is a switchable
// stub and every test says what the network would answer.
let network;
let calls;
globalThis.fetch = (...args) => network(...args);
installFreeze();

function tempDir() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tiny-eval-freeze-"));
	dirs.push(dir);
	return dir;
}

function answer(text, status = 200) {
	return new Response(text, { status, headers: { "content-type": "application/json" } });
}

function writeFixture(entries) {
	const file = path.join(tempDir(), "fixture.json");
	const built = buildFixture("demo");
	built.entries = entries;
	built.hash = buildFixture("demo").hash;
	fs.writeFileSync(file, JSON.stringify(built));
	return file;
}

beforeEach(() => {
	calls = [];
	network = async (url) => {
		calls.push(url);
		return answer('{"live":true}');
	};
	for (const key of ENV_KEYS) delete process.env[key];
	installFreeze();
	vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
	for (const key of ENV_KEYS) delete process.env[key];
	for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
	dirs.length = 0;
	vi.restoreAllMocks();
});

describe("recording external inputs", () => {
	it("keeps what the app asked for and got, once per request", async () => {
		beginCase("c1");
		await fetch("https://api.search.brave.com/res/v1/web/search?q=osaka");
		await fetch("https://api.search.brave.com/res/v1/web/search?q=osaka");
		await fetch("https://api.open-meteo.com/v1/forecast?latitude=25");
		endCase();

		const fixture = buildFixture("demo", { commit: "abc1234" });
		expect(fixture.eval).toBe("demo");
		expect(fixture.commit).toBe("abc1234");
		expect(fixture.entries).toHaveLength(2);
		expect(fixture.entries.map(entry => entry.method)).toEqual(["GET", "GET"]);
		expect(fixture.entries[0].url).toContain("latitude=25");
		expect(fixture.entries.find(entry => entry.url.includes("q=osaka")).text).toBe('{"live":true}');
		expect(fixture.hash).toHaveLength(12);
	});

	it("never records model calls", async () => {
		beginCase("c1");
		await fetch("https://api.cloudflare.com/client/v4/accounts/1/ai/run/@cf/cloudflare/clef-2", {
			method: "POST",
			body: '{"state":"x"}',
		});
		endCase();
		expect(buildFixture("demo").entries).toHaveLength(0);
		expect(calls).toHaveLength(1);
	});

	it("tells a POST body apart from the same URL without one", async () => {
		beginCase("c1");
		await fetch("https://example.com/a", { method: "POST", body: "one" });
		await fetch("https://example.com/a", { method: "POST", body: "two" });
		endCase();
		expect(buildFixture("demo").entries).toHaveLength(2);
	});
});

describe("replaying a fixture", () => {
	async function frozen(text) {
		beginCase("c1");
		await fetch("https://api.search.brave.com/res/v1/web/search?q=osaka");
		endCase();
		const fixture = buildFixture("demo");
		fixture.entries[0].text = text;
		const file = path.join(tempDir(), "fixture.json");
		fs.writeFileSync(file, JSON.stringify(fixture));
		process.env.TINY_AGENT_EVAL_FIXTURE = file;
		installFreeze();
		network = async () => { throw new Error("the network must not be used"); };
		return file;
	}

	it("answers a recorded request without the network", async () => {
		await frozen('{"frozen":true}');
		const response = await fetch("https://api.search.brave.com/res/v1/web/search?q=osaka");
		expect(response.status).toBe(200);
		expect(await response.text()).toBe('{"frozen":true}');
		expect(takeMisses()).toEqual([]);
	});

	it("reports a request the fixture does not hold and fails it visibly", async () => {
		await frozen('{"frozen":true}');
		beginCase("c2");
		const response = await fetch("https://api.search.brave.com/res/v1/web/search?q=kyoto");
		endCase();
		expect(response.status).toBe(503);
		expect(takeMisses()).toEqual([{
			caseId: "c2",
			method: "GET",
			url: "https://api.search.brave.com/res/v1/web/search?q=kyoto",
		}]);
	});

	it("still sends model calls to the network", async () => {
		await frozen('{"frozen":true}');
		await expect(fetch("https://api.cloudflare.com/client/v4/accounts/1/ai/run/@cf/cloudflare/clef-2", {
			method: "POST",
			body: "{}",
		})).rejects.toThrow("the network must not be used");
	});
});

describe("live runs against a fixture", () => {
	it("notes a response that differs and one that is missing", async () => {
		const file = writeFixture([{
			key: "GET https://example.com/a",
			method: "GET",
			url: "https://example.com/a",
			status: 200,
			text: "old",
		}]);
		beginCase("c1");
		await fetch("https://example.com/a");
		await fetch("https://example.com/b");
		endCase();
		expect(driftAgainst(file)).toEqual({
			c1: ["live response differs from the frozen fixture", "not in the frozen fixture"],
		});
	});

	it("says nothing when the fixture still matches", async () => {
		const file = writeFixture([{
			key: "GET https://example.com/a",
			method: "GET",
			url: "https://example.com/a",
			status: 200,
			text: '{"live":true}',
		}]);
		beginCase("c1");
		await fetch("https://example.com/a");
		endCase();
		expect(driftAgainst(file)).toEqual({});
	});
});

describe("a bench run", () => {
	it("writes a cell where it is told, stamped with the model and fixture", async () => {
		const dir = tempDir();
		const fixtureFile = path.join(dir, "fixture.json");
		fs.writeFileSync(fixtureFile, JSON.stringify({
			eval: "calc",
			createdAt: "2026-12-13T00:00:00.000Z",
			hash: "abc123abc123",
			entries: [{ key: "GET https://example.com/a", method: "GET", url: "https://example.com/a", status: 200, text: "x" }],
		}));
		const cell = path.join(dir, "cell.json");
		process.env.TINY_AGENT_EVAL_MODE = "bench";
		process.env.TINY_AGENT_EVAL_FIXTURE = fixtureFile;
		process.env.TINY_AGENT_EVAL_RESULT = cell;
		installFreeze();

		const rec = beginResultCase({ id: "calc-1", prompt: "What is 4 times 2?" });
		await fetch("https://example.com/a");
		await fetch("https://example.com/missing");
		rec.check("expectReplyContains", "8", "8", true);
		rec.end({ ms: 5, reply: "8" });
		const { file, result } = finishEval("calc", {
			startedAt: new Date().toISOString(),
			cases: [rec],
			models: { chat: "@cf/test/model", judge: "@cf/cloudflare/clef-2" },
		});

		expect(file).toBe(cell);
		const written = JSON.parse(fs.readFileSync(cell, "utf8"));
		expect(written.mode).toBe("bench");
		expect(written.model).toBe("@cf/test/model");
		expect(written.judge).toBe("@cf/cloudflare/clef-2");
		expect(written.fixture).toEqual({ hash: "abc123abc123", createdAt: "2026-12-13T00:00:00.000Z" });
		expect(written.fixtureMisses).toEqual([{ caseId: "calc-1", method: "GET", url: "https://example.com/missing" }]);
		expect(result.cases[0].verdict).toBe("pass");
		expect(fs.existsSync(path.join(dir, "..", "results", "calc.json"))).toBe(false);
	});

	it("saves what a live run fetched as a fixture", () => {
		const dir = tempDir();
		const fixtureFile = path.join(dir, "fixture.json");
		process.env.TINY_AGENT_EVAL_RECORD = fixtureFile;
		installFreeze();

		const rec = beginResultCase({ id: "w-now", prompt: "how is it outside" });
		rec.check("expectTool", "weather", "weather", true);
		rec.end({ ms: 5, reply: "clear" });
		finishEval("weather", { startedAt: new Date().toISOString(), cases: [rec], dir });

		const fixture = JSON.parse(fs.readFileSync(fixtureFile, "utf8"));
		expect(fixture.eval).toBe("weather");
		expect(typeof fixture.hash).toBe("string");
		expect(Array.isArray(fixture.entries)).toBe(true);
	});
});
