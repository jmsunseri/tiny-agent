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
