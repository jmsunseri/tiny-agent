import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const engine = require("../src/pkjs/agent/engine.js");
const replies = require("../src/pkjs/agent/replies.js");
const router = require("../src/pkjs/agent/router.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");
const location = require("../src/pkjs/location.js");
const history = require("../src/pkjs/agent/history.js");

const originals = {
	decide: router.decide,
	chat: cloudflare.chat,
	isReady: location.isReady,
};

beforeEach(() => {
	localStorage.clear();
	localStorage.setItem("clay-settings", JSON.stringify({
		CF_ACCOUNT_ID: "account",
		CF_API_TOKEN: "token",
	}));
	history.clear();
});

afterEach(() => {
	router.decide = originals.decide;
	cloudflare.chat = originals.chat;
	location.isReady = originals.isReady;
	vi.restoreAllMocks();
});

describe("multi turns", () => {
	it("fails fast without calling the chat model or a tool", async () => {
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "multi",
				tool: "multi",
				reason: "model-choice",
				needsSynthesis: false,
			});
		};
		cloudflare.chat = vi.fn();
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "Set a timer for 10 minutes and tell me the weather in Paris.",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result.error).toBeNull();
		expect(replies.lists.multi).toContain(result.text);
		expect(cloudflare.chat).not.toHaveBeenCalled();
		const turns = history.load().turns;
		expect(turns[turns.length - 1]).toMatchObject({
			role: "assistant",
			text: result.text,
		});
	});
});
