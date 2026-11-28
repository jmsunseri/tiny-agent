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
});
