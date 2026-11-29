import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const engine = require("../src/pkjs/agent/engine.js");
const location = require("../src/pkjs/location.js");

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("agent engine", () => {
	it("asks for credentials before calling a model", async () => {
		const result = await new Promise(resolve => engine.runTurn({
			prompt: "hello",
			done: (error, text) => resolve({ error, text }),
		}));
		expect(result.error).toBe(null);
		expect(result.text).toContain("Cloudflare account ID");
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
		]);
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
		]);
		expect(messages).toHaveLength(2);
		expect(JSON.stringify(messages)).not.toContain("save that information");
		expect(messages[0].content).toContain("Do not offer to save a note");
	});

	it("formats local time with a +HH:MM offset", () => {
		const date = new Date(2026, 10, 30, 1, 2, 3);
		expect(engine.formatLocalTime(date)).toMatch(/^2026-11-30T01:02:03[+-]\d{2}:\d{2}$/);
	});

	it("puts local time, offset, and position in the synthesis system prompt", () => {
		vi.spyOn(location, "isReady").mockReturnValue(true);
		vi.spyOn(location, "getPos").mockReturnValue({ lat: 25.033, lon: 121.5654 });
		const messages = engine.synthesisMessages("when is the game?", { name: "websearch" }, { ok: true, data: {} });
		const system = messages[0].content;
		expect(system).toMatch(/Current local time: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}\./);
		expect(system).toContain("User location (latitude, longitude): 25.0330, 121.5654.");
	});

	it("marks the synthesis location unavailable without a position", () => {
		const messages = engine.synthesisMessages("when is the game?", { name: "websearch" }, { ok: true, data: {} });
		expect(messages[0].content).toContain("User location: unavailable.");
	});

	it("recognises follow-ups but not independent questions", () => {
		expect(engine.needsPriorContext("Is that taller than Denali?")).toBe(true);
		expect(engine.needsPriorContext("When did he co-found it?")).toBe(true);
		expect(engine.needsPriorContext("What eventually happened to the company?")).toBe(true);
		expect(engine.needsPriorContext("What about tomorrow?")).toBe(true);
		expect(engine.needsPriorContext("What is the capital of Uzbekistan?")).toBe(false);
		expect(engine.needsPriorContext("Who is the current CEO of Cloudflare?")).toBe(false);
		expect(engine.needsPriorContext("How much does the Brave Search API cost per 1000 queries?")).toBe(false);
	});
});
