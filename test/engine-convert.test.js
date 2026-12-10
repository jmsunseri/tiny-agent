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
	clairic: cloudflare.clairic,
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
	cloudflare.clairic = originals.clairic;
	location.isReady = originals.isReady;
	vi.restoreAllMocks();
});

describe("convert fast path", () => {
	it("builds the amount and units from the prompt, then computes locally", async () => {
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "tool",
				tool: "convert",
				reason: "confident",
				needsSynthesis: false,
				usesPrior: false,
			});
		};
		cloudflare.clairic = vi.fn((state, fields, referenceDate, callback) => {
			callback(null, {
				answers: {
					amount: { value: "5", p_null: 0, confidence: 1, grounding_method: "literal_source" },
					from: { value: "miles", p_null: 0, confidence: 1, grounding_method: "literal_source" },
					to: { value: "km", p_null: 0, confidence: 1, grounding_method: "literal_source" },
				},
			});
		});
		location.isReady = function() {
			return true;
		};

		const result = await new Promise(resolve => engine.runTurn({
			prompt: "5 miles to km",
			done: (error, text) => resolve({ error, text }),
		}));

		expect(result).toEqual({ error: null, text: "5 mi is 8.047 km." });
		// The prompt states amount and both units, so no extraction pass runs.
		expect(cloudflare.clairic).not.toHaveBeenCalled();
	});
});
