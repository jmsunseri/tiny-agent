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
