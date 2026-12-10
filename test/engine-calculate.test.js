import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const engine = require("../src/pkjs/agent/engine.js");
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

// Conversion is chat-owned: the chat model reads the language and hands the
// calculator a symbol expression. The tool does the arithmetic and formats the
// reply, so the turn ends on the tool text rather than a second model pass.
describe("calculate conversion in a turn", () => {
	it("turns a spoken conversion into the calculator and answers with it", async () => {
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "chat",
				tool: "chat",
				reason: "confident",
				needsSynthesis: false,
				usesPrior: false,
			});
		};
		cloudflare.chat = vi.fn((model, messages, schemas, options, callback) => {
			if (schemas && schemas.length) {
				callback(null, {
					text: "",
					toolCalls: [{ name: "calculate", arguments: { expression: "1.7 mi to m" } }],
				});
				return;
			}
			callback(null, { text: "unused" });
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "how many meters is one point seven miles",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({ error: null, text: "1.7 mi = 2,735.9 m" });
		expect(cloudflare.chat).toHaveBeenCalledTimes(1);
		const schemas = cloudflare.chat.mock.calls[0][2];
		expect(schemas.some(schema => schema.name === "calculate")).toBe(true);
		expect(schemas.some(schema => schema.name === "convert")).toBe(false);
	});
});
