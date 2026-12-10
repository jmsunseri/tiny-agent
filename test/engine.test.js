import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { require, restoreStubs, setClaySettings, stub, turn } from "./helpers.mjs";
const engine = require("../src/pkjs/agent/engine.js");
const router = require("../src/pkjs/agent/router.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");
const location = require("../src/pkjs/location.js");
const history = require("../src/pkjs/agent/history.js");
const replies = require("../src/pkjs/agent/replies.js");

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	restoreStubs();
	vi.restoreAllMocks();
});

describe("agent engine", () => {
	it("asks for credentials before calling a model", async () => {
		const result = await turn(engine, { prompt: "hello" });
		expect(result.error).toBe(null);
		expect(result.text).toContain("Cloudflare account ID");
	});

	it("keeps the explicit answer source ahead of a higher-probability result", () => {
		const candidates = engine.sourceCandidates(2, [
			{ index: 1, probability: 0.7 },
			{ index: 2, probability: 0.3 },
			{ index: 3, probability: 0.1 },
		]);
		expect(candidates.map(c => c.index)).toEqual([2, 1, 3]);
		expect(candidates[0].probability).toBe(0.3);
	});

	it("has no candidates when the controller chose no source", () => {
		expect(engine.sourceCandidates(null, [{ index: 1, probability: 0.9 }])).toEqual([]);
	});

	it("sanitizes entities and tags in replies", () => {
		expect(engine.truncate("Gulf Coast Sports &amp; Entertainment <b>Network</b>"))
			.toBe("Gulf Coast Sports & Entertainment Network");
	});

	it("builds state with the recent conversation", () => {
		const state = engine.buildState("what about tomorrow?", "User: weather in Paris\nAssistant: It is sunny.");
		expect(state).toContain("Previous conversation:");
		expect(state).toContain("weather in Paris");
		expect(state).toContain("User: what about tomorrow?");
	});

	it("truncates long replies", () => {
		expect(engine.truncate("x".repeat(800))).toHaveLength(700);
	});

	it("collects the previous exchange and drops the current prompt", () => {
		const history = require("../src/pkjs/agent/history.js");
		history.clear();
		history.append("user", "How tall is Mount Kilimanjaro?");
		history.append("assistant", "5,895 meters.");
		history.append("user", "Is that taller than Denali?");
		expect(engine.priorExchange()).toEqual([
			{ role: "user", content: "How tall is Mount Kilimanjaro?" },
			{ role: "assistant", content: "5,895 meters." },
		]);
	});

	it("has no prior exchange on the first question", () => {
		const history = require("../src/pkjs/agent/history.js");
		history.clear();
		history.append("user", "Who is the CEO of Cloudflare?");
		expect(engine.priorExchange()).toEqual([]);
	});

	it("prepends the prior exchange to the synthesis prompt", () => {
		const tool = { name: "websearch", synthesisData: () => ({ results: [] }) };
		const messages = engine.synthesisMessages("Is that taller?", tool, { ok: true, data: {} }, [
			{ role: "user", content: "How tall is Kilimanjaro?" },
			{ role: "assistant", content: "5,895 meters." },
		], true);
		expect(messages).toHaveLength(4);
		expect(messages[1]).toEqual({ role: "user", content: "How tall is Kilimanjaro?" });
		expect(messages[2]).toEqual({ role: "assistant", content: "5,895 meters." });
		expect(messages[3].content).toContain("Question: Is that taller?");
	});

	it("does not leak a pending note request into a new topic", () => {
		const tool = { name: "websearch", synthesisData: () => ({ results: [] }) };
		const messages = engine.synthesisMessages("What is the capital of Uzbekistan?", tool, { ok: true, data: {} }, [
			{ role: "user", content: "Could you save that information to a note?" },
			{ role: "assistant", content: "What should the note say?" },
		], false);
		expect(messages).toHaveLength(2);
		expect(JSON.stringify(messages)).not.toContain("save that information");
		expect(messages[0].content).toContain("Do not offer to save a note");
	});

	it("formats local time with a +HH:MM offset", () => {
		const date = new Date(2026, 10, 30, 1, 2, 3);
		expect(engine.formatLocalTime(date)).toMatch(/^2026-11-30T01:02:03[+-]\d{2}:\d{2}$/);
	});

	it("puts the timezone offset and position in the synthesis system prompt", () => {
		vi.spyOn(location, "isReady").mockReturnValue(true);
		vi.spyOn(location, "getPos").mockReturnValue({ lat: 25.033, lon: 121.5654 });
		const messages = engine.synthesisMessages("when is the game?", { name: "websearch" }, { ok: true, data: {} });
		const system = messages[0].content;
		expect(system).toMatch(/User timezone offset: [+-]\d{2}:\d{2}\./);
		expect(system).toContain("User location (latitude, longitude): 25.0330, 121.5654.");
	});

	it("stands by a preflight decision unless the resolved facts contradict it", () => {
		const tool = { kind: "tool", tool: "websearch", reason: "confident", usesPrior: true };
		expect(engine.preflightStands(tool, { needsContext: true, place: "" })).toBe(true);
		expect(engine.preflightStands({ kind: "multi", reason: "model-choice" }, {})).toBe(true);
		expect(engine.preflightStands(null, {})).toBe(false);
		expect(engine.preflightStands(
			{ kind: "chat", reason: "low-confidence" }, { needsContext: false })).toBe(false);
		expect(engine.preflightStands(
			{ kind: "chat", reason: "unknown-tool" }, { needsContext: false })).toBe(false);
		expect(engine.preflightStands(
			{ kind: "tool", tool: "websearch", reason: "confident", usesPrior: false },
			{ needsContext: true })).toBe(false);
		expect(engine.preflightStands(
			{ kind: "tool", tool: "time", reason: "confident", usesPrior: false },
			{ needsContext: false, place: "Taipei" })).toBe(false);
		expect(engine.preflightStands(
			{ kind: "tool", tool: "time", reason: "confident", usesPrior: true },
			{ needsContext: true, place: "Taipei" })).toBe(true);
	});

	it("marks the synthesis location unavailable without a position", () => {
		const messages = engine.synthesisMessages("when is the game?", { name: "websearch" }, { ok: true, data: {} });
		expect(messages[0].content).toContain("User location: unavailable.");
	});

});

describe("convert fast path", () => {
	it("extracts the amount and units with Clairic, then computes locally", async () => {
		setClaySettings({ CF_ACCOUNT_ID: "account", CF_API_TOKEN: "token" });
		history.clear();
		stub(router, {
			decide: function(state, criteria, callback) {
				callback(null, {
					kind: "tool",
					tool: "convert",
					reason: "confident",
					needsSynthesis: false,
					usesPrior: false,
				});
			},
		});
		const clairic = vi.fn((state, fields, referenceDate, callback) => {
			callback(null, {
				answers: {
					amount: { value: "5", p_null: 0, confidence: 1, grounding_method: "literal_source" },
					from: { value: "miles", p_null: 0, confidence: 1, grounding_method: "literal_source" },
					to: { value: "km", p_null: 0, confidence: 1, grounding_method: "literal_source" },
				},
			});
		});
		stub(cloudflare, { clairic });
		stub(location, { isReady: () => true });

		const result = await turn(engine, { prompt: "5 miles to km" });

		expect(result).toEqual({ error: null, text: "5 mi is 8.047 km." });
		expect(clairic).toHaveBeenCalledTimes(1);
	});
});

describe("location concurrency", () => {
	it("does not block a turn on a pending position fix", async () => {
		setClaySettings({ CF_ACCOUNT_ID: "account", CF_API_TOKEN: "token" });
		history.clear();
		stub(router, {
			decide: function(state, criteria, callback) {
				callback(null, {
					kind: "tool",
					tool: "convert",
					reason: "confident",
					needsSynthesis: false,
					usesPrior: false,
				});
			},
		});
		const clairic = vi.fn((state, fields, referenceDate, callback) => {
			callback(null, {
				answers: {
					amount: { value: "5", p_null: 0, confidence: 1, grounding_method: "literal_source" },
					from: { value: "miles", p_null: 0, confidence: 1, grounding_method: "literal_source" },
					to: { value: "km", p_null: 0, confidence: 1, grounding_method: "literal_source" },
				},
			});
		});
		stub(cloudflare, { clairic });
		// The fix starts at turn start and never lands during the test; the
		// turn must still complete because convert needs no position.
		const request = vi.fn(() => {});
		stub(location, { isReady: () => false, request });

		const result = await turn(engine, { prompt: "5 miles to km" });

		expect(result).toEqual({ error: null, text: "5 mi is 8.047 km." });
		expect(request).toHaveBeenCalledTimes(1);
	});
});

describe("multi turns", () => {
	it("fails fast without calling the chat model or a tool", async () => {
		setClaySettings({ CF_ACCOUNT_ID: "account", CF_API_TOKEN: "token" });
		history.clear();
		stub(router, {
			decide: function(state, criteria, callback) {
				callback(null, {
					kind: "multi",
					tool: "multi",
					reason: "model-choice",
					needsSynthesis: false,
				});
			},
		});
		const chat = vi.fn();
		stub(cloudflare, { chat });
		stub(location, { isReady: () => true });

		const result = await turn(engine, {
			prompt: "Set a timer for 10 minutes and tell me the weather in Paris.",
		});

		expect(result.error).toBeNull();
		expect(replies.lists.multi).toContain(result.text);
		expect(chat).not.toHaveBeenCalled();
		const turns = history.load().turns;
		expect(turns[turns.length - 1]).toMatchObject({
			role: "assistant",
			text: result.text,
		});
	});
});
