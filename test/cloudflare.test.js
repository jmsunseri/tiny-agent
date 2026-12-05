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

	it("pauses for retry-after and retries", async () => {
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
		vi.useRealTimers();
	});

	it("still pauses for a retry-after of ten seconds", async () => {
		vi.useFakeTimers();
		let calls = 0;
		http.postJson = vi.fn(function(url, headers, body, timeout, callback) {
			calls++;
			if (calls === 1) {
				callback(null, 429, "{}", {
					success: false,
					errors: [{ code: 10000, message: "Rate limited" }],
				}, { "retry-after": "10" });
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
		await vi.advanceTimersByTimeAsync(11000);
		const result = await pending;

		expect(result.err).toBe(null);
		expect(calls).toBe(2);
		vi.useRealTimers();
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
