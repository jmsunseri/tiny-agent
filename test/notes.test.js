import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const notes = require("../src/pkjs/lib/notes.js");

let clock = 0;

beforeEach(() => {
	localStorage.clear();
	clock = 1000;
	vi.spyOn(Date, "now").mockImplementation(() => ++clock);
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("notes store", () => {
	it("starts empty", () => {
		expect(notes.all()).toEqual([]);
		expect(notes.stats()).toMatchObject({ count: 0, maxNotes: 200, maxNoteChars: 2000 });
	});

	it("keeps notes newest first", () => {
		const first = notes.add("milk", false);
		const second = notes.add("eggs", false);
		const list = notes.all();
		expect(list.map(note => note.id)).toEqual([second.id, first.id]);
		expect(list[0].text).toBe("eggs");
		expect(list[0].raw).toBe("eggs");
		expect(list[0].cleaned).toBe(false);
	});

	it("trims a note to the per-note cap", () => {
		const note = notes.add("x".repeat(2500), false);
		expect(note.text).toHaveLength(notes.MAX_NOTE_CHARS);
		expect(notes.get(note.id).text).toHaveLength(notes.MAX_NOTE_CHARS);
	});

	it("prunes the oldest note when the count cap is reached", () => {
		for (let i = 0; i < notes.MAX_NOTES + 1; i++)
			notes.add("note " + i, false);
		expect(notes.all()).toHaveLength(notes.MAX_NOTES);
		expect(notes.stats().count).toBe(notes.MAX_NOTES);
		expect(notes.all().some(note => note.text === "note 0")).toBe(false);
	});

	it("keeps many long notes because there is no total character cap", () => {
		for (let i = 0; i < 60; i++)
			notes.add(String(i).padStart(4, "0") + "x".repeat(1996), false);
		expect(notes.stats().count).toBe(60);
	});

	it("moves an edited note to the top and finds it first", () => {
		const first = notes.add("Groceries: milk", false);
		const second = notes.add("Car service: oil change", false);
		notes.applyEdit(first.id, "Groceries: milk, eggs", true);
		expect(notes.all()[0].id).toBe(first.id);
		expect(notes.find("grocery").id).toBe(first.id);
		expect(notes.find("car").id).toBe(second.id);
	});

	it("finds the most recently edited matching note", () => {
		const old = notes.add("Groceries: milk", false);
		notes.add("Groceries: eggs", false);
		notes.applyEdit(old.id, "Groceries: milk, carrots", true);
		expect(notes.find("grocery").id).toBe(old.id);
	});

	it("does not prune an old note that was just edited", () => {
		const first = notes.add("note 0", false);
		for (let i = 1; i < notes.MAX_NOTES; i++)
			notes.add("note " + i, false);
		notes.applyEdit(first.id, "note 0 edited", true);
		notes.add("overflow", false);
		expect(notes.get(first.id)).not.toBe(null);
		expect(notes.all().some(note => note.text === "note 1")).toBe(false);
	});

	it("finds the newest matching note", () => {
		notes.add("Groceries: milk, eggs, bread", false);
		const newest = notes.add("Groceries: coffee and tea", false);
		const match = notes.find("my grocery list");
		expect(match.id).toBe(newest.id);
	});

	it("stems plurals when matching", () => {
		const note = notes.add("Groceries: milk and eggs", false);
		expect(notes.find("grocery list").id).toBe(note.id);
		expect(notes.find("the grocery list").id).toBe(note.id);
		expect(notes.find("add carrots to my grocery list").id).toBe(note.id);
	});

	it("maps common note names onto the same concept", () => {
		const grocery = notes.add("Groceries: milk and eggs", false);
		expect(notes.find("my shopping list").id).toBe(grocery.id);
		expect(notes.find("the shopping thing").id).toBe(grocery.id);
		expect(notes.find("my list for the shop").id).toBe(grocery.id);
		expect(notes.find("the food shop list").id).toBe(grocery.id);

		const car = notes.add("Car service: oil change Friday", false);
		expect(notes.find("the vehicle thing").id).toBe(car.id);
		const trip = notes.add("Trip packing list:\npassport", false);
		expect(notes.find("my vacation").id).toBe(trip.id);
	});

	it("does not let a synonym create a false match", () => {
		notes.add("Groceries: milk and eggs", false);
		expect(notes.find("food poisoning")).toBe(null);
		expect(notes.find("stock market")).toBe(null);
	});

	it("does not match an unrelated note", () => {
		notes.add("Car service: oil change on Friday", false);
		expect(notes.find("grocery list")).toBe(null);
	});

	it("applies an edit and keeps the previous version", () => {
		const note = notes.add("Groceries: milk, eggs", false);
		const before = note.createdAt;
		const edited = notes.applyEdit(note.id, "Groceries: milk, eggs, carrots", true);
		expect(edited.text).toBe("Groceries: milk, eggs, carrots");
		expect(edited.createdAt).toBe(before);
		expect(edited.updatedAt).toBeGreaterThan(before);
		expect(edited.cleaned).toBe(true);
		expect(edited.previous.text).toBe("Groceries: milk, eggs");
		expect(notes.all()[0].text).toBe("Groceries: milk, eggs, carrots");
	});

	it("undoes and redoes the last change", () => {
		const note = notes.add("Groceries: milk, eggs", false);
		notes.applyEdit(note.id, "Groceries: milk, eggs, carrots", true);
		const undone = notes.undo(note.id);
		expect(undone.text).toBe("Groceries: milk, eggs");
		expect(undone.previous.text).toBe("Groceries: milk, eggs, carrots");
		const redone = notes.undo(note.id);
		expect(redone.text).toBe("Groceries: milk, eggs, carrots");
	});

	it("tracks the most recently changed note with something to undo", () => {
		const old = notes.add("old note", false);
		const newer = notes.add("newer note", false);
		notes.applyEdit(old.id, "old note changed", true);
		notes.applyEdit(newer.id, "newer note changed", true);
		expect(notes.lastChanged().id).toBe(newer.id);
		notes.undo(newer.id);
		// The undo itself becomes the newest change, so the same note is the
		// redo target until another note is edited.
		expect(notes.lastChanged().id).toBe(newer.id);
		notes.clear();
		expect(notes.lastChanged()).toBe(null);
	});

	it("removes and clears notes", () => {
		const one = notes.add("one", false);
		const two = notes.add("two", false);
		expect(notes.remove(one.id)).toBe(true);
		expect(notes.all().map(note => note.id)).toEqual([two.id]);
		notes.clear();
		expect(notes.all()).toEqual([]);
	});
});
