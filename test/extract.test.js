import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const extract = require("../src/pkjs/agent/extract.js");

const grounded = {
	value: "US dollars Taiwan dollar exchange rate",
	p_null: 0.00000001,
	confidence: 0.35,
	grounding_method: "literal_source",
	span: [10, 52]
};

describe("extraction", () => {
	it("accepts a low-confidence grounded web search query", () => {
		const tool = {
			fields: { query: { type: "text", acceptGrounded: true } },
			required: ["query"]
		};
		expect(extract.checkFields(tool, { query: grounded })).toEqual([]);
		expect(extract.buildArgs(tool, { query: grounded })).toEqual({
			query: grounded.value
		});
	});

	it("accepts a literal span that appears in the state without grounding metadata", () => {
		const tool = {
			fields: { change: { type: "text", acceptGrounded: true } },
			required: ["change"]
		};
		const state = "User: put bread in the thing with the milk";
		const answer = {
			value: "put bread in the thing with the milk",
			p_null: 0.01,
			confidence: 0.2
		};
		expect(extract.checkFields(tool, { change: answer }, state)).toEqual([]);
		expect(extract.buildArgs(tool, { change: answer }, state)).toEqual({
			change: "put bread in the thing with the milk"
		});
	});

	it("accepts a literal span even when p_null is just over the threshold", () => {
		const tool = {
			fields: { change: { type: "text", acceptGrounded: true } },
			required: ["change"]
		};
		const state = "User: put bread in the thing with the milk";
		const answer = {
			value: "put bread in the thing with the milk",
			p_null: 0.18,
			confidence: 0.62,
			grounding_method: "literal_source",
			span: [6, 42]
		};
		expect(extract.checkFields(tool, { change: answer }, state)).toEqual([]);
	});

	it("lets a field set its own confidence floor, including none", () => {
		const strict = { type: "text", minConfidence: 0.90 };
		const answer = { value: "clear my list", p_null: 0.01, confidence: 0.70 };
		expect(extract.isUncertain(strict, answer)).toBe(true);
		expect(extract.isUncertain(strict, Object.assign({}, answer, { confidence: 0.95 }))).toBe(false);
		// Zero turns the confidence check off; p_null still applies.
		const intentOnly = { type: "text", minConfidence: 0 };
		expect(extract.isUncertain(intentOnly, answer)).toBe(false);
		expect(extract.isUncertain(intentOnly, Object.assign({}, answer, { p_null: 0.90 }))).toBe(true);
		const tool = { fields: { clear: strict }, required: [] };
		expect(extract.buildArgs(tool, { clear: answer })).toEqual({});
		expect(extract.buildArgs(tool, { clear: Object.assign({}, answer, { confidence: 0.95 }) }))
			.toEqual({ clear: "clear my list" });
	});

	it("still flags low-confidence text that is not marked as grounded", () => {
		const tool = {
			fields: { query: { type: "text" } },
			required: ["query"]
		};
		const issues = extract.checkFields(tool, { query: grounded });
		expect(issues).toHaveLength(1);
		expect(issues[0].reason).toBe("uncertain");
	});
});
