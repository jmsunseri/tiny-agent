import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { require } from "./helpers.mjs";
const notes = require("../src/pkjs/lib/notes.js");

let clock = 0;

function text(note) {
	return notes.format(note);
}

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

	it("parses a structured note and keeps notes newest first", () => {
		const first = notes.add({ title: "Groceries", items: ["milk"] }, false);
		const second = notes.add({ title: "Car service", content: "Oil change Friday" }, false);
		const list = notes.all();
		expect(list.map(note => note.id)).toEqual([second.id, first.id]);
		expect(list[0].title).toBe("Car service");
		expect(list[0].content).toBe("Oil change Friday");
		expect(list[1].items).toEqual(["milk"]);
		expect(list[1].cleaned).toBe(false);
	});

	it("parses a dictated heading into a title and items", () => {
		const note = notes.add("Groceries: milk and eggs", false);
		expect(note.title).toBe("Groceries");
		expect(note.items).toEqual(["milk", "eggs"]);
		expect(text(note)).toBe("Groceries: milk, eggs");
	});

	it("formats prose and items as one line for the watch", () => {
		const note = notes.add({ title: "Plumber", content: "He comes Thursday", items: ["new washer", "valve"] }, false);
		// The prose is closed before the items run on, so the reply does not
		// read "Thursday, new washer".
		expect(text(note)).toBe("Plumber: He comes Thursday. new washer, valve");
		const closed = notes.add({ title: "Dinner", content: "Pizza.", items: ["wine"] }, false);
		expect(text(closed)).toBe("Dinner: Pizza. wine");
		// An export keeps the block form: one item per line.
		expect(notes.formatMultiline(closed)).toBe("Dinner:\nPizza.\nwine");
		expect(notes.formatMultiline(note)).toBe("Plumber:\nHe comes Thursday\nnew washer\nvalve");
	});

	it("treats a single prose line as content, not a title", () => {
		const note = notes.add("I want pizza for dinner", false);
		expect(note.title).toBe("");
		expect(note.content).toBe("I want pizza for dinner");
		expect(note.items).toEqual([]);
	});

	it("trims a note to the per-note cap", () => {
		const note = notes.add("x".repeat(2500), false);
		expect(text(note).length).toBeLessThanOrEqual(notes.MAX_NOTE_CHARS);
		expect(text(notes.get(note.id)).length).toBeLessThanOrEqual(notes.MAX_NOTE_CHARS);
	});

	it("prunes the oldest note when the count cap is reached", () => {
		for (let i = 0; i < notes.MAX_NOTES + 1; i++)
			notes.add({ title: "Note " + i }, false);
		expect(notes.all()).toHaveLength(notes.MAX_NOTES);
		expect(notes.stats().count).toBe(notes.MAX_NOTES);
		expect(notes.all().some(note => note.title === "Note 0")).toBe(false);
	});

	it("keeps many long notes because there is no total character cap", () => {
		for (let i = 0; i < 60; i++)
			notes.add(String(i).padStart(4, "0") + "x".repeat(1996), false);
		expect(notes.stats().count).toBe(60);
	});

	it("moves an edited note to the top and finds it first", () => {
		const first = notes.add({ title: "Groceries", items: ["milk"] }, false);
		const second = notes.add({ title: "Car service", content: "Oil change" }, false);
		notes.applyEdit(first.id, { title: "Groceries", items: ["milk", "eggs"] }, true);
		expect(notes.all()[0].id).toBe(first.id);
		expect(notes.find("grocery").id).toBe(first.id);
		expect(notes.find("car").id).toBe(second.id);
	});

	it("finds the most recently edited matching note", () => {
		const old = notes.add({ title: "Groceries", items: ["milk"] }, false);
		notes.add({ title: "Groceries", items: ["eggs"] }, false);
		notes.applyEdit(old.id, { title: "Groceries", items: ["milk", "carrots"] }, true);
		expect(notes.find("grocery").id).toBe(old.id);
	});

	it("does not prune an old note that was just edited", () => {
		const first = notes.add({ title: "Note 0" }, false);
		for (let i = 1; i < notes.MAX_NOTES; i++)
			notes.add({ title: "Note " + i }, false);
		notes.applyEdit(first.id, { title: "Note 0 edited" }, true);
		notes.add({ title: "Overflow" }, false);
		expect(notes.get(first.id)).not.toBe(null);
		expect(notes.all().some(note => note.title === "Note 1")).toBe(false);
	});

	it("finds the newest matching note", () => {
		notes.add({ title: "Groceries", items: ["milk", "eggs", "bread"] }, false);
		const newest = notes.add({ title: "Groceries", items: ["coffee", "tea"] }, false);
		const match = notes.find("my grocery list");
		expect(match.id).toBe(newest.id);
	});

	it("stems plurals and ignores command words when matching", () => {
		const note = notes.add({ title: "Groceries", items: ["milk", "eggs"] }, false);
		expect(notes.find("grocery list").id).toBe(note.id);
		expect(notes.find("the grocery list").id).toBe(note.id);
		expect(notes.find("add carrots to my grocery list").id).toBe(note.id);
	});

	it("maps common note names onto the same concept", () => {
		const grocery = notes.add({ title: "Groceries", items: ["milk", "eggs"] }, false);
		expect(notes.find("my shopping list").id).toBe(grocery.id);
		expect(notes.find("the shopping thing").id).toBe(grocery.id);
		expect(notes.find("my list for the shop").id).toBe(grocery.id);
		expect(notes.find("the food shop list").id).toBe(grocery.id);

		const car = notes.add({ title: "Car service", content: "Oil change Friday" }, false);
		expect(notes.find("the vehicle thing").id).toBe(car.id);
		const trip = notes.add({ title: "Trip packing list", items: ["passport"] }, false);
		expect(notes.find("my vacation").id).toBe(trip.id);
	});

	it("matches a note by its title, not by its items", () => {
		const note = notes.add({ title: "Groceries", items: ["milk", "eggs"] }, false);
		notes.add({ title: "Car service" }, false);
		expect(notes.find("milk")).toBe(null);
		expect(notes.find("the thing with the milk")).toBe(null);
		expect(notes.find("groceries").id).toBe(note.id);
	});

	it("matches an untitled note by its body", () => {
		const note = notes.add({ content: "Buy milk and eggs on the way home" }, false);
		expect(notes.find("milk").id).toBe(note.id);
		expect(notes.find("eggs").id).toBe(note.id);
	});

	it("does not let a synonym create a false match", () => {
		notes.add({ title: "Groceries", items: ["milk", "eggs"] }, false);
		expect(notes.find("food poisoning")).toBe(null);
		expect(notes.find("stock market")).toBe(null);
	});

	it("does not match an unrelated note", () => {
		notes.add({ title: "Car service", content: "Oil change on Friday" }, false);
		expect(notes.find("grocery list")).toBe(null);
	});

	it("resolves a generic reference to the most recent note", () => {
		notes.add({ title: "Groceries", items: ["milk"] }, false);
		const newest = notes.add({ title: "Car service", content: "Oil change" }, false);
		expect(notes.isGeneric("that note")).toBe(true);
		expect(notes.isGeneric("the note")).toBe(true);
		expect(notes.isGeneric("it")).toBe(true);
		expect(notes.resolve("that note").id).toBe(newest.id);
		expect(notes.resolve("the note").id).toBe(newest.id);
		expect(notes.resolve("grocery").title).toBe("Groceries");
	});

	it("appends and removes items without duplicating them", () => {
		const note = notes.add({ title: "Groceries", items: ["milk", "eggs"] }, false);
		notes.appendItems(note.id, ["carrots", "milk"], false);
		expect(notes.get(note.id).items).toEqual(["milk", "eggs", "carrots"]);
		notes.removeItems(note.id, ["eggs"], false);
		expect(notes.get(note.id).items).toEqual(["milk", "carrots"]);
		expect(notes.get(note.id).previous.items).toEqual(["milk", "eggs", "carrots"]);
	});

	it("keeps an untitled list when its last item is removed", () => {
		const note = notes.add({ items: ["milk", "eggs"] }, false);
		expect(notes.removeItems(note.id, ["milk", "eggs"], false)).toBe(null);
		const kept = notes.get(note.id);
		expect(kept.items).toEqual(["milk", "eggs"]);
		expect(kept.previous).toBe(null);
	});

	it("empties a titled note when its last item is removed", () => {
		const note = notes.add({ title: "Groceries", items: ["milk"] }, false);
		notes.removeItems(note.id, ["milk"], false);
		const kept = notes.get(note.id);
		expect(kept.title).toBe("Groceries");
		expect(kept.items).toEqual([]);
	});

	it("loads a note whose fields are empty while the raw dictation remains", () => {
		const note = notes.add("milk\neggs", false);
		expect(note.items).toEqual(["milk", "eggs"]);
		const data = JSON.parse(localStorage.getItem(notes.STORAGE_KEY));
		data.notes[0].items = [];
		localStorage.setItem(notes.STORAGE_KEY, JSON.stringify(data));
		expect(notes.all().map(entry => entry.id)).toEqual([note.id]);
	});

	it("drops a stored record that has no content at all", () => {
		const note = notes.add({ title: "Groceries" }, false);
		const data = JSON.parse(localStorage.getItem(notes.STORAGE_KEY));
		delete data.notes[0].title;
		delete data.notes[0].raw;
		localStorage.setItem(notes.STORAGE_KEY, JSON.stringify(data));
		expect(notes.get(note.id)).toBe(null);
	});

	it("applies an edit and keeps the previous version", () => {
		const note = notes.add({ title: "Groceries", items: ["milk", "eggs"] }, false);
		const before = note.createdAt;
		const edited = notes.applyEdit(note.id, { title: "Groceries", items: ["milk", "eggs", "carrots"] }, true);
		expect(edited.title).toBe("Groceries");
		expect(edited.items).toEqual(["milk", "eggs", "carrots"]);
		expect(edited.createdAt).toBe(before);
		expect(edited.updatedAt).toBeGreaterThan(before);
		expect(edited.cleaned).toBe(true);
		expect(edited.previous.items).toEqual(["milk", "eggs"]);
		expect(notes.all()[0].items).toEqual(["milk", "eggs", "carrots"]);
	});

	it("undoes and redoes the last change", () => {
		const note = notes.add({ title: "Groceries", items: ["milk", "eggs"] }, false);
		notes.applyEdit(note.id, { title: "Groceries", items: ["milk", "eggs", "carrots"] }, true);
		const undone = notes.undo(note.id);
		expect(undone.items).toEqual(["milk", "eggs"]);
		expect(undone.previous.items).toEqual(["milk", "eggs", "carrots"]);
		const redone = notes.undo(note.id);
		expect(redone.items).toEqual(["milk", "eggs", "carrots"]);
	});

	it("applies a manual edit, preserving cleanup state and keeping undo", () => {
		const note = notes.add({ title: "Groceries", content: "For dinner", items: ["milk"] }, true);
		const edited = notes.applyManualEdit(note.id, {
			title: "Shopping",
			content: "For Friday",
			items: ["milk", "eggs"],
		});
		expect(edited.title).toBe("Shopping");
		expect(edited.content).toBe("For Friday");
		expect(edited.items).toEqual(["milk", "eggs"]);
		expect(edited.cleaned).toBe(true);
		expect(edited.updatedAt).toBeGreaterThan(note.updatedAt);
		expect(edited.previous.title).toBe("Groceries");
		const undone = notes.undo(note.id);
		expect(undone.title).toBe("Groceries");
		expect(undone.items).toEqual(["milk"]);
	});

	it("treats a manual edit that matches the stored note as a no-op", () => {
		const note = notes.add({ title: "Groceries", items: ["milk", "eggs"] }, false);
		const same = notes.applyManualEdit(note.id, {
			title: " Groceries ",
			content: "",
			items: ["milk", "eggs", "milk"],
		});
		expect(same.updatedAt).toBe(note.updatedAt);
		expect(same.previous).toBe(null);
		expect(same.cleaned).toBe(false);
	});

	it("refuses an empty manual edit and an unknown note", () => {
		const note = notes.add({ title: "Groceries", items: ["milk"] }, false);
		expect(notes.applyManualEdit(note.id, { title: "", content: "", items: [] })).toBe(null);
		expect(notes.applyManualEdit("missing", { title: "Nope" })).toBe(null);
		expect(notes.get(note.id).title).toBe("Groceries");
	});

	it("clamps a manual edit to the title cap", () => {
		const note = notes.add({ title: "Groceries", items: ["milk"] }, false);
		const edited = notes.applyManualEdit(note.id, {
			title: "x".repeat(90),
			content: "",
			items: ["milk"],
		});
		expect(edited.title).toHaveLength(notes.MAX_TITLE_CHARS);
		expect(edited.items).toEqual(["milk"]);
	});

	it("tracks the most recently changed note with something to undo", () => {
		const old = notes.add({ title: "Old" }, false);
		const newer = notes.add({ title: "Newer" }, false);
		notes.applyEdit(old.id, { title: "Old changed" }, true);
		notes.applyEdit(newer.id, { title: "Newer changed" }, true);
		expect(notes.lastChanged().id).toBe(newer.id);
		notes.undo(newer.id);
		// The undo itself becomes the newest change, so the same note is the
		// redo target until another note is edited.
		expect(notes.lastChanged().id).toBe(newer.id);
		notes.clear();
		expect(notes.lastChanged()).toBe(null);
	});

	it("removes and clears notes", () => {
		const one = notes.add({ title: "One" }, false);
		const two = notes.add({ title: "Two" }, false);
		expect(notes.remove(one.id)).toBe(true);
		expect(notes.all().map(note => note.id)).toEqual([two.id]);
		notes.clear();
		expect(notes.all()).toEqual([]);
	});

	it("removes every note at once", () => {
		notes.add({ title: "One" }, false);
		notes.add({ title: "Two" }, false);
		expect(notes.removeAll()).toBe(2);
		expect(notes.all()).toEqual([]);
		expect(notes.removeAll()).toBe(0);
	});

	it("migrates plain-text notes from the old schema", () => {
		localStorage.setItem("ta.notes", JSON.stringify({
			version: 1,
			notes: [{
				id: "old-note",
				text: "Groceries:\nmilk\neggs",
				raw: "Groceries: milk and eggs",
				createdAt: 10,
				updatedAt: 20,
				cleaned: true,
				previous: null,
			}],
		}));
		const list = notes.all();
		expect(list).toHaveLength(1);
		expect(list[0].title).toBe("Groceries");
		expect(list[0].items).toEqual(["milk", "eggs"]);
		expect(list[0].raw).toBe("Groceries: milk and eggs");
		expect(notes.load().version).toBe(notes.SCHEMA_VERSION);
	});

	it("migrates a headingless plain-text list without promoting the first item", () => {
		localStorage.setItem("ta.notes", JSON.stringify({
			version: 1,
			notes: [{
				id: "old-list",
				text: "milk\neggs\nbread",
				createdAt: 10,
				updatedAt: 20,
				cleaned: true,
				previous: null,
			}],
		}));
		const note = notes.all()[0];
		expect(note.title).toBe("");
		expect(note.items).toEqual(["milk", "eggs", "bread"]);
	});

	it("ignores stored data from an unknown schema", () => {
		localStorage.setItem("ta.notes", JSON.stringify({
			version: 99,
			notes: [{ id: "future", title: "Nope" }],
		}));
		expect(notes.all()).toEqual([]);
	});
});
