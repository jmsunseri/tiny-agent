import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { parse } = require("../src/pkjs/lib/note-deletions.js");

describe("Clay note deletions", () => {
	it("accepts the legacy array of note ids", () => {
		expect(parse(JSON.stringify(["a", "b", 3]))).toEqual({ notes: ["a", "b"], items: [] });
		expect(parse(["c"])).toEqual({ notes: ["c"], items: [] });
	});

	it("reads note and item removals from the current object", () => {
		expect(parse(JSON.stringify({
			notes: ["a"],
			items: [
				{ id: "b", items: ["milk", "eggs", "milk", 4] },
				{ id: "", items: ["ignored"] },
				{ id: "c", items: [] },
			],
		}))).toEqual({
			notes: ["a"],
			items: [{ id: "b", items: ["milk", "eggs"] }],
		});
	});

	it("survives missing or malformed values", () => {
		expect(parse("")).toEqual({ notes: [], items: [] });
		expect(parse("not json")).toEqual({ notes: [], items: [] });
		expect(parse(null)).toEqual({ notes: [], items: [] });
		expect(parse({ notes: "a", items: {} })).toEqual({ notes: [], items: [] });
	});
});
