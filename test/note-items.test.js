import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const noteItems = require("../src/pkjs/lib/note-items.js");

describe("note item instructions", () => {
	it("parses simple adds and removes", () => {
		expect(noteItems.parseInstruction("add carrots")).toMatchObject({
			direct: true,
			add: ["carrots"],
			remove: [],
		});
		expect(noteItems.parseInstruction("add carrots and remove celery from my grocery list")).toMatchObject({
			direct: true,
			add: ["carrots"],
			remove: ["celery"],
		});
		expect(noteItems.parseInstruction("remove the eggs")).toMatchObject({
			direct: true,
			add: [],
			remove: ["eggs"],
		});
		expect(noteItems.parseInstruction("don't get eggs")).toMatchObject({
			direct: true,
			remove: ["eggs"],
		});
	});

	it("parses a list of additions and strips nested verbs", () => {
		expect(noteItems.parseInstruction("add carrots, celery, and bread").add)
			.toEqual(["carrots", "celery", "bread"]);
		expect(noteItems.parseInstruction("also get garlic bread").add)
			.toEqual(["garlic bread"]);
		expect(noteItems.parseInstruction("put bread in the thing with the milk").add)
			.toEqual(["bread"]);
	});

	it("parses replacement and clearing", () => {
		expect(noteItems.parseInstruction("replace the list with bread and butter")).toMatchObject({
			direct: true,
			replace: true,
			items: ["bread", "butter"],
		});
		expect(noteItems.parseInstruction("clear the list")).toMatchObject({
			direct: true,
			replace: true,
			items: [],
		});
	});

	it("leaves complex instructions to the model", () => {
		expect(noteItems.parseInstruction("make it Wednesday 11am").direct).toBe(false);
		expect(noteItems.parseInstruction("put bread first on the list").direct).toBe(false);
		expect(noteItems.parseInstruction("actually get two litres of milk").direct).toBe(false);
		expect(noteItems.parseInstruction("change the second item to oat milk").direct).toBe(false);
	});

	it("applies an add to a note without touching its title or prose", () => {
		const note = { title: "Groceries", content: "For dinner", items: ["milk"] };
		expect(noteItems.applyChange(note, "add carrots")).toEqual({
			title: "Groceries",
			content: "For dinner",
			items: ["milk", "carrots"],
		});
	});

	it("does not duplicate an existing item", () => {
		const note = { title: "Groceries", content: "", items: ["milk", "eggs"] };
		expect(noteItems.applyChange(note, "add milk").items).toEqual(["milk", "eggs"]);
	});

	it("removes one item and leaves the rest", () => {
		const note = { title: "Groceries", content: "", items: ["milk", "eggs", "bread"] };
		expect(noteItems.applyChange(note, "remove the eggs").items).toEqual(["milk", "bread"]);
	});

	it("prefers an exact item over a containing item", () => {
		const note = { title: "Groceries", content: "", items: ["milk", "oat milk"] };
		expect(noteItems.applyChange(note, "remove milk").items).toEqual(["oat milk"]);
	});

	it("falls back when a removal is prose, not an item", () => {
		const note = { title: "Dinner", content: "I want pizza for dinner", items: [] };
		expect(noteItems.applyChange(note, "remove pizza")).toBe(null);
	});
});
