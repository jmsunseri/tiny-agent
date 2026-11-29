import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const router = require("../src/pkjs/agent/router.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");

const originalClef = cloudflare.clef;

afterEach(() => {
	cloudflare.clef = originalClef;
	vi.restoreAllMocks();
});

function decide() {
	return new Promise(resolve => {
		router.decide("User: hello", { set_timer: "Set a timer." }, (err, decision) => {
			resolve({ err, decision });
		});
	});
}

function clefAnswer(tool, probabilities, needsSynthesis) {
	return {
		answers: {
			tool: {
				choice: tool,
				probabilities: probabilities,
				confidence: probabilities[tool],
			},
			needs_synthesis: { noul: needsSynthesis ? 1 : 0 },
		},
	};
}

describe("router", () => {
	it("uses full Clef once and records the model", async () => {
		cloudflare.clef = vi.fn(function(state, questions, callback) {
			callback(null, clefAnswer("set_timer", { set_timer: 0.9, chat: 0.02 }, false));
		});

		const result = await decide();

		expect(result.err).toBe(null);
		expect(cloudflare.clef).toHaveBeenCalledTimes(1);
		expect(result.decision.kind).toBe("tool");
		expect(result.decision.tool).toBe("set_timer");
		expect(result.decision.via).toBe("clef");
		expect(result.decision.needsSynthesis).toBe(false);
	});

	it("falls back to chat when a tool misses the threshold", async () => {
		cloudflare.clef = vi.fn(function(state, questions, callback) {
			callback(null, clefAnswer("set_timer", { set_timer: 0.59, chat: 0.01 }, false));
		});

		const result = await decide();

		expect(result.decision.kind).toBe("chat");
		expect(result.decision.reason).toBe("low-confidence");
	});

	it("accepts chat and multi without applying the tool threshold", () => {
		expect(router.chooseKind("chat", { chat: 0.4, set_timer: 0.2 }, 0.4))
			.toEqual({ kind: "chat", reason: "model-choice" });
		expect(router.chooseKind("multi", { multi: 0.4, set_timer: 0.2 }, 0.4))
			.toEqual({ kind: "multi", reason: "model-choice" });
	});

	it("turns an unknown tool choice into chat", () => {
		const decision = router.evaluate({
			answers: {
				tool: {
					choice: "not_a_tool",
					probabilities: { not_a_tool: 0.9, chat: 0.01 },
					confidence: 0.9,
				},
			},
		}, { set_timer: "Set a timer." });

		expect(decision.kind).toBe("chat");
		expect(decision.reason).toBe("unknown-tool");
	});

	it("propagates a Clef error without retrying", async () => {
		cloudflare.clef = vi.fn(function(state, questions, callback) {
			callback({ code: "network", message: "Network request failed." });
		});

		const result = await decide();

		expect(result.err.code).toBe("network");
		expect(cloudflare.clef).toHaveBeenCalledTimes(1);
	});
});
