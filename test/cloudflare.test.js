import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const http = require("../src/pkjs/agent/http.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");

const originalPost = http.postJson;

beforeEach(() => {
	localStorage.clear();
	localStorage.setItem("clay-settings", JSON.stringify({
		CF_ACCOUNT_ID: "account",
		CF_API_TOKEN: "token",
	}));
});

afterEach(() => {
	http.postJson = originalPost;
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("cloudflare client", () => {
	it("routes with the full Clef model", async () => {
		let sent = null;
		http.postJson = vi.fn(function(url, headers, body, timeout, callback) {
			sent = body;
			callback(null, 200, "{}", {
				success: true,
				result: { answers: { tool: { choice: "chat" } } },
			});
		});

		const result = await new Promise(resolve => {
			cloudflare.clef("User: hello", {}, (err, value) => resolve({ err, value }));
		});

		expect(result.err).toBe(null);
		expect(sent.model).toBe("clef");
		expect(sent.state).toBe("User: hello");
	});

	it("tells the daily allowance 429 apart from the capacity 429", () => {
		const quota = cloudflare.errorFromResponse(429, {
			errors: [{
				code: 3036,
				message: "You have used up your daily free allocation of 10,000 neurons.",
			}],
		}, "");
		expect(quota.code).toBe("cloudflare-quota");
		expect(quota.resetAt).toBeGreaterThan(Date.now());

		const capacity = cloudflare.errorFromResponse(429, {
			errors: [{ code: 3040, message: "Capacity temporarily exceeded, please try again." }],
		}, "");
		expect(capacity.code).toBe("cloudflare-capacity");
		expect(capacity.retryAfter).toBe(2);
	});

	it("honours a retry-after header on a platform 429", () => {
		const failure = cloudflare.errorFromResponse(429, {
			errors: [{ code: 10000, message: "Rate limited" }],
		}, "", { "retry-after": "17" });
		expect(failure.retryAfter).toBe(17);
		expect(failure.message).toContain("17 seconds");
	});

	it("retries once when Cloudflare is out of capacity", async () => {
		vi.useFakeTimers();
		let calls = 0;
		http.postJson = vi.fn(function(url, headers, body, timeout, callback) {
			calls++;
			if (calls === 1) {
				callback(null, 429, "{}", {
					success: false,
					errors: [{ code: 3040, message: "Capacity temporarily exceeded, please try again." }],
				});
				return;
			}
			callback(null, 200, "{}", {
				success: true,
				result: { answers: { tool: { choice: "chat" } } },
			});
		});

		const pending = new Promise(resolve => {
			cloudflare.clef("User: hello", {}, (err, value) => resolve({ err, value }));
		});
		await vi.advanceTimersByTimeAsync(3000);
		const result = await pending;

		expect(result.err).toBe(null);
		expect(calls).toBe(2);
		vi.useRealTimers();
	});

	it("does not retry when the server asks for a pause longer than the cap", async () => {
		let calls = 0;
		http.postJson = vi.fn(function(url, headers, body, timeout, callback) {
			calls++;
			callback(null, 429, "{}", {
				success: false,
				errors: [{ code: 10000, message: "Rate limited" }],
			}, { "retry-after": "30" });
		});

		const result = await new Promise(resolve => {
			cloudflare.clef("User: hello", {}, (err, value) => resolve({ err, value }));
		});

		expect(result.err.retryAfter).toBe(30);
		expect(calls).toBe(1);
	});

	it("does not pause for a retry-after that cannot finish before the deadline", async () => {
		vi.useFakeTimers();
		let calls = 0;
		http.postJson = vi.fn(function(url, headers, body, timeout, callback) {
			calls++;
			setTimeout(() => {
				callback(null, 429, "{}", {
					success: false,
					errors: [{ code: 10000, message: "Rate limited" }],
				}, { "retry-after": "10" });
			}, 15000);
		});

		const pending = new Promise(resolve => {
			cloudflare.clef("User: hello", {}, (err, value) => resolve({ err, value }));
		});
		await vi.advanceTimersByTimeAsync(15000);
		const result = await pending;

		expect(result.err.retryAfter).toBe(10);
		expect(calls).toBe(1);
		vi.useRealTimers();
	});

	it("still retries a short retry-after inside the budget", async () => {
		vi.useFakeTimers();
		let calls = 0;
		http.postJson = vi.fn(function(url, headers, body, timeout, callback) {
			calls++;
			if (calls === 1) {
				callback(null, 429, "{}", {
					success: false,
					errors: [{ code: 10000, message: "Rate limited" }],
				}, { "retry-after": "5" });
				return;
			}
			callback(null, 200, "{}", {
				success: true,
				result: { answers: { tool: { choice: "chat" } } },
			});
		});

		const pending = new Promise(resolve => {
			cloudflare.clef("User: hello", {}, (err, value) => resolve({ err, value }));
		});
		await vi.advanceTimersByTimeAsync(6000);
		const result = await pending;

		expect(result.err).toBe(null);
		expect(calls).toBe(2);
	});

	it("gives Clef twenty seconds instead of the chat request timeout", async () => {
		let sentTimeout = null;
		http.postJson = vi.fn(function(url, headers, body, timeout, callback) {
			sentTimeout = timeout;
			callback(null, 200, "{}", {
				success: true,
				result: { answers: { tool: { choice: "chat" } } },
			});
		});

		await new Promise(resolve => {
			cloudflare.clef("User: hello", {}, () => resolve());
		});

		expect(cloudflare.SYSTEM_ONE_TIMEOUT_MS).toBe(20000);
		expect(sentTimeout).toBeLessThanOrEqual(20000);
		expect(sentTimeout).toBeGreaterThan(19000);
	});

	it("ends a Clef call that never answers with the timeout message", async () => {
		vi.useFakeTimers();
		http.postJson = vi.fn(function() {});
		let answered = 0;
		const pending = new Promise(resolve => {
			cloudflare.clef("User: hello", {}, err => {
				answered++;
				resolve(err);
			});
		});

		await vi.advanceTimersByTimeAsync(19999);
		expect(answered).toBe(0);
		await vi.advanceTimersByTimeAsync(1);
		const err = await pending;

		expect(err.code).toBe(cloudflare.DEADLINE_CODE);
		expect(err.message).toBe("That took too long. Try again.");
		expect(answered).toBe(1);
	});

	it("drops a Clef answer that lands after the deadline", async () => {
		vi.useFakeTimers();
		let respond = null;
		http.postJson = vi.fn(function(url, headers, body, timeout, callback) {
			respond = callback;
		});
		let answered = 0;
		const pending = new Promise(resolve => {
			cloudflare.clef("User: hello", {}, (err, value) => {
				answered++;
				resolve({ err, value });
			});
		});

		await vi.advanceTimersByTimeAsync(20000);
		const result = await pending;
		expect(result.err.code).toBe(cloudflare.DEADLINE_CODE);

		respond(null, 200, "{}", {
			success: true,
			result: { answers: { tool: { choice: "chat" } } },
		});
		expect(answered).toBe(1);
	});

	it("gives Clairic the same deadline", async () => {
		vi.useFakeTimers();
		http.postJson = vi.fn(function() {});
		const pending = new Promise(resolve => {
			cloudflare.clairic("User: hello", { note: { type: "text" } }, null, err => resolve(err));
		});

		await vi.advanceTimersByTimeAsync(20000);
		const err = await pending;

		expect(err.code).toBe(cloudflare.DEADLINE_CODE);
		expect(err.message).toBe("That took too long. Try again.");
	});

	it("gives the chat model twenty seconds", async () => {
		let sentTimeout = null;
		http.postJson = vi.fn(function(url, headers, body, timeout, callback) {
			sentTimeout = timeout;
			callback(null, 200, "{}", {
				success: true,
				result: { choices: [{ message: { content: "hi" }, finish_reason: "stop" }] },
			});
		});

		await new Promise(resolve => {
			cloudflare.chat("@cf/google/gemma-4-26b-a4b-it", [], [], {}, () => resolve());
		});

		expect(cloudflare.LLM_TIMEOUT_MS).toBe(20000);
		expect(sentTimeout).toBeLessThanOrEqual(20000);
		expect(sentTimeout).toBeGreaterThan(19000);
	});

	it("ends a chat call that never answers with the timeout message", async () => {
		vi.useFakeTimers();
		http.postJson = vi.fn(function() {});
		const pending = new Promise(resolve => {
			cloudflare.chat("@cf/google/gemma-4-26b-a4b-it", [], [], {}, err => resolve(err));
		});

		await vi.advanceTimersByTimeAsync(19999);
		expect(vi.getTimerCount()).toBeGreaterThan(0);
		await vi.advanceTimersByTimeAsync(1);
		const err = await pending;

		expect(err.code).toBe(cloudflare.DEADLINE_CODE);
		expect(err.message).toBe("That took too long. Try again.");
	});

	it("shares the twenty seconds with the truncation retry", async () => {
		vi.useFakeTimers();
		const timeouts = [];
		let calls = 0;
		http.postJson = vi.fn(function(url, headers, body, timeout, callback) {
			timeouts.push(timeout);
			calls++;
			if (calls > 1) {
				// The retry hangs, so only the shared deadline can end it.
				return;
			}
			// Six seconds pass inside the request, then it answers with a
			// truncated, empty completion, which triggers the retry.
			vi.setSystemTime(Date.now() + 6000);
			callback(null, 200, "{}", {
				success: true,
				result: { choices: [{ message: { content: "" }, finish_reason: "length" }] },
			});
		});

		const pending = new Promise(resolve => {
			cloudflare.chat("@cf/google/gemma-4-26b-a4b-it", [], [], {}, err => resolve(err));
		});
		await vi.advanceTimersByTimeAsync(14000);
		const err = await pending;

		expect(timeouts).toHaveLength(2);
		expect(timeouts[0]).toBeLessThanOrEqual(20000);
		expect(timeouts[1]).toBeLessThan(timeouts[0]);
		expect(err.code).toBe(cloudflare.DEADLINE_CODE);
	});

	it("does not hold the watch for a retry-after above the cap", async () => {
		let calls = 0;
		http.postJson = vi.fn(function(url, headers, body, timeout, callback) {
			calls++;
			callback(null, 429, "{}", {
				success: false,
				errors: [{ code: 10000, message: "Rate limited" }],
			}, { "retry-after": "11" });
		});

		const result = await new Promise(resolve => {
			cloudflare.clef("User: hello", {}, (err, value) => resolve({ err, value }));
		});

		expect(result.err.retryAfter).toBe(11);
		expect(calls).toBe(1);
	});

	it("does not retry the daily allowance", async () => {
		let calls = 0;
		http.postJson = vi.fn(function(url, headers, body, timeout, callback) {
			calls++;
			callback(null, 429, "{}", {
				success: false,
				errors: [{
					code: 3036,
					message: "You have used up your daily free allocation of 10,000 neurons.",
				}],
			});
		});

		const result = await new Promise(resolve => {
			cloudflare.clef("User: hello", {}, (err, value) => resolve({ err, value }));
		});

		expect(result.err.code).toBe("cloudflare-quota");
		expect(calls).toBe(1);
	});

	it("does not send app-only extraction options to Clairic", async () => {
		let sent = null;
		http.postJson = vi.fn(function(url, headers, body, timeout, callback) {
			sent = body;
			callback(null, 200, "{}", {
				success: true,
				result: { answers: { content: { value: "hello" } } },
			});
		});

		const result = await new Promise(resolve => {
			cloudflare.clairic("User: hello", {
				content: {
					type: "text",
					instructions: "The note.",
					acceptGrounded: true,
					question: "What should the note say?",
					questions: ["What should the note say?", "What is the note?"],
				},
			}, "2026-01-01", (err, value) => resolve({ err, value }));
		});

		expect(result.err).toBe(null);
		expect(sent.fields.content).toEqual({ type: "text", instructions: "The note." });
		expect(sent.reference_date).toBe("2026-01-01");
	});
});
