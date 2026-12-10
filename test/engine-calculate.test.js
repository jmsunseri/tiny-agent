import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { require, restoreStubs, setClaySettings, stub, turn } from "./helpers.mjs";

const engine = require("../src/pkjs/agent/engine.js");
const router = require("../src/pkjs/agent/router.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");
const location = require("../src/pkjs/location.js");
const history = require("../src/pkjs/agent/history.js");

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	restoreStubs();
	vi.restoreAllMocks();
});

// Conversion is chat-owned: the chat model reads the language and hands the
// calculator a symbol expression. The tool does the arithmetic and formats the
// reply, so the turn ends on the tool text rather than a second model pass.
describe("calculate conversion in a turn", () => {
	it("turns a spoken conversion into the calculator and answers with it", async () => {
		setClaySettings({ CF_ACCOUNT_ID: "account", CF_API_TOKEN: "token" });
		history.clear();
		stub(router, {
			decide: function(state, criteria, callback) {
				callback(null, {
					kind: "chat",
					tool: "chat",
					reason: "confident",
					needsSynthesis: false,
					usesPrior: false,
				});
			},
		});
		const chat = vi.fn((model, messages, schemas, options, callback) => {
			if (schemas && schemas.length) {
				callback(null, {
					text: "",
					toolCalls: [{ name: "calculate", arguments: { expression: "1.7 mi to m" } }],
				});
				return;
			}
			callback(null, { text: "unused" });
		});
		stub(cloudflare, { chat });
		stub(location, { isReady: () => true });

		const result = await turn(engine, { prompt: "how many meters is one point seven miles" });

		expect(result).toEqual({ error: null, text: "1.7 mi = 2,735.9 m" });
		expect(chat).toHaveBeenCalledTimes(1);
		const schemas = chat.mock.calls[0][2];
		expect(schemas.some(schema => schema.name === "calculate")).toBe(true);
		expect(schemas.some(schema => schema.name === "convert")).toBe(false);
	});
});
