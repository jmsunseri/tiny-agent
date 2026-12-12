import { describe, expect, it } from "vitest";
import { require } from "./helpers.mjs";
const { parse } = require("../src/pkjs/lib/note-changes.js");

describe("Clay note changes", () => {
	it("accepts the legacy array of note ids", () => {
		expect(parse(JSON.stringify(["a", "b", 3]))).toEqual({ notes: ["a", "b"], items: [], edits: [] });
		expect(parse(["c"])).toEqual({ notes: ["c"], items: [], edits: [] });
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
			edits: [],
		});
	});

	it("reads full-value edits", () => {
		expect(parse(JSON.stringify({
			notes: [],
			items: [],
			edits: [
				{ id: "a", title: "Groceries", content: "For dinner", items: ["milk", "eggs", "milk", 4] },
				{ id: "b", title: "", content: "", items: [] },
			],
		}))).toEqual({
			notes: [],
			items: [],
			edits: [
				{ id: "a", title: "Groceries", content: "For dinner", items: ["milk", "eggs"] },
				{ id: "b", title: "", content: "", items: [] },
			],
		});
	});

	it("drops malformed edits instead of guessing at missing fields", () => {
		expect(parse({
			edits: [
				{ id: "a", title: "Kept" },
				{ id: "b", content: "Kept", items: [] },
				{ title: "No id", content: "", items: [] },
				{ id: "", title: "Empty id", content: "", items: [] },
				null,
				{ id: "c", title: 4, content: "", items: [] },
				{ id: "d", title: "", content: "", items: "milk" },
			],
		}).edits).toEqual([
			{ id: "d", title: "", content: "", items: [] },
		]);
	});

	it("keeps the first edit when a note id repeats", () => {
		expect(parse({
			edits: [
				{ id: "a", title: "First", content: "", items: [] },
				{ id: "a", title: "Second", content: "", items: [] },
			],
		}).edits).toEqual([
			{ id: "a", title: "First", content: "", items: [] },
		]);
	});

	it("survives missing or malformed values", () => {
		expect(parse("")).toEqual({ notes: [], items: [], edits: [] });
		expect(parse("not json")).toEqual({ notes: [], items: [], edits: [] });
		expect(parse(null)).toEqual({ notes: [], items: [], edits: [] });
		expect(parse({ notes: "a", items: {}, edits: {} })).toEqual({ notes: [], items: [], edits: [] });
	});
});
