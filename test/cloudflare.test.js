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
				},
			}, "2026-01-01", (err, value) => resolve({ err, value }));
		});

		expect(result.err).toBe(null);
		expect(sent.fields.content).toEqual({ type: "text", instructions: "The note." });
		expect(sent.reference_date).toBe("2026-01-01");
	});
});
