import { beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const engine = require("../src/pkjs/agent/engine.js");

beforeEach(() => {
	localStorage.clear();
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
});
