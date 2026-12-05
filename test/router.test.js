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

	it("answers the resolver's questions in the same router call", () => {
		const questions = router.buildQuestions({ set_timer: "Set a timer." });
		expect(questions.tool).toBeTruthy();
		expect(questions.needs_resolution).toBeTruthy();
		expect(questions.needs_context).toBeTruthy();
		expect(questions.target).toBeTruthy();
		expect(questions.polar).toBeTruthy();
	});

	it("exposes the resolution signal on the routing decision", () => {
		const decision = router.evaluate({
			answers: {
				tool: {
					choice: "set_timer",
					probabilities: { set_timer: 0.9, chat: 0.01 },
					confidence: 0.9,
				},
				needs_resolution: { noul: 0.46 },
				needs_context: { noul: 0.49 },
				target: { choice: "time" },
				polar: { noul: 0.8 },
			},
		}, { set_timer: "Set a timer." });

		expect(decision.kind).toBe("tool");
		expect(decision.needsResolution).toBe(true);
		expect(decision.needsContext).toBe(false);
		expect(decision.targetKind).toBe("time");
		expect(decision.polar).toBe(true);
	});

	it("keeps calls and email out of send_message", async () => {
		cloudflare.clef = vi.fn(function(state, questions, callback) {
			callback(null, clefAnswer("send_message", { send_message: 0.9, chat: 0.02 }, false));
		});
		const criteria = { send_message: "Send a message." };
		function prompt(value) {
			return new Promise(resolve => {
				router.decide("User: " + value, criteria, (err, decision) => resolve(decision));
			});
		}

		expect((await prompt("call Sarah")).kind).toBe("chat");
		expect((await prompt("email Sarah the report")).kind).toBe("chat");
		expect((await prompt("send an email to Sarah")).kind).toBe("chat");
		expect((await prompt("call Sarah and text her I'm late")).kind).toBe("chat");
		expect((await prompt("text Sarah that I'll call you later")).tool).toBe("send_message");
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
