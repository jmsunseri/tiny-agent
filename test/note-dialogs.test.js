import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const notes = require("../src/pkjs/lib/notes.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");
const noteTools = require("../src/pkjs/agent/tools/notes.js");
const replies = require("../src/pkjs/agent/replies.js");

const originalChat = cloudflare.chat;
let chat;

function setSettings(values) {
	localStorage.setItem("clay-settings", JSON.stringify(Object.assign({
		CF_ACCOUNT_ID: "account",
		CF_API_TOKEN: "token",
		NOTE_AI_CLEAN: false,
	}, values)));
}

// Holds the tool's turn open until the test answers, so a test can prove what
// happened before and after the tap.
function asker() {
	const calls = [];
	let callback = null;
	return {
		calls,
		ask(action, answer) {
			calls.push(action);
			callback = answer;
		},
		answer(key) {
			const answer = callback;
			callback = null;
			answer({ key });
		},
	};
}

function run(tool, args, ctx) {
	return new Promise(resolve => tool.run(args || {}, ctx || {}, resolve));
}

beforeEach(() => {
	localStorage.clear();
	setSettings({});
	noteTools.reset();
	chat = vi.fn();
	cloudflare.chat = chat;
});

afterEach(() => {
	cloudflare.chat = originalChat;
	vi.restoreAllMocks();
});

describe("note deletion dialog", () => {
	it("proposes the deletion and waits for a tap", async () => {
		const note = notes.add({ title: "Groceries", items: ["milk", "eggs"] }, true);
		const ctx = asker();
		const pending = run(noteTools.deleteNote, { find: "groceries" }, ctx);
		expect(ctx.calls).toHaveLength(1);
		expect(ctx.calls[0]).toEqual({
			title: "Delete Groceries?",
			selected: 0,
			options: [
				{ key: "cancel", label: "Keep" },
				{ key: "confirm", label: "Delete" },
			],
		});
		expect(notes.get(note.id)).not.toBe(null);
		ctx.answer("confirm");
		const result = await pending;
		expect(notes.get(note.id)).toBe(null);
		expect(replies.lists.deleted).toContain(result.text);
	});

	it("clips a long name and keeps the question mark", async () => {
		const long = notes.add({
			title: "A very long note title that will not fit on a watch screen anywhere",
			items: ["x"],
		}, true);
		const ctx = asker();
		const pending = run(noteTools.deleteNote, { find: "a very long note title" }, ctx);
		const title = ctx.calls[0].title;
		expect(title.startsWith("Delete ")).toBe(true);
		expect(title.endsWith("...?")).toBe(true);
		expect(title.length).toBeLessThanOrEqual(40);
		ctx.answer("cancel");
		await pending;
		expect(notes.get(long.id)).not.toBe(null);
	});

	it("keeps the note when the dialog is declined", async () => {
		const note = notes.add({ title: "Groceries", items: ["milk"] }, true);
		const ctx = asker();
		const pending = run(noteTools.deleteNote, { find: "groceries" }, ctx);
		ctx.answer("cancel");
		const result = await pending;
		expect(result.ok).toBe(true);
		expect(result.text).toBe("Kept it.");
		expect(notes.get(note.id)).not.toBe(null);
	});

	it("keeps the note when the watch cannot answer", async () => {
		const note = notes.add({ title: "Groceries", items: ["milk"] }, true);
		const ctx = asker();
		const pending = run(noteTools.deleteNote, { find: "groceries" }, ctx);
		ctx.answer("unavailable");
		await pending;
		expect(notes.get(note.id)).not.toBe(null);
	});

	it("deletes straight away when there is no dialog channel", async () => {
		const note = notes.add({ title: "Groceries", items: ["milk"] }, true);
		const result = await run(noteTools.deleteNote, { find: "groceries" }, {});
		expect(notes.get(note.id)).toBe(null);
		expect(replies.lists.deleted).toContain(result.text);
	});
});

describe("note picker dialog", () => {
	it("offers near-miss notes plus a new note", async () => {
		notes.add({ title: "Car maintenance", items: ["oil"] }, true);
		const ctx = asker();
		const pending = run(noteTools.updateNote, {
			find: "car parts shop",
			change: "add wipers",
		}, ctx);
		expect(ctx.calls[0].title).toBe("Pick one");
		expect(ctx.calls[0].body).toBe(undefined);
		expect(ctx.calls[0].options.map(option => option.label))
			.toEqual(["Car maintenance", "New note"]);
		ctx.answer("new");
		const result = await pending;
		expect(result.data.created).toBe(true);
		expect(notes.find("car parts shop").items).toEqual(["wipers"]);
		expect(notes.find("car maintenance").items).toEqual(["oil"]);
	});

	it("applies the change to the note the user picks", async () => {
		const car = notes.add({ title: "Car maintenance", items: ["oil"] }, true);
		const ctx = asker();
		const pending = run(noteTools.updateNote, {
			find: "car parts shop",
			change: "add wipers",
		}, ctx);
		ctx.answer(car.id);
		const result = await pending;
		expect(result.data.created).toBe(false);
		expect(notes.get(car.id).items).toEqual(["oil", "wipers"]);
		expect(notes.all()).toHaveLength(1);
	});

	it("changes nothing when the picker is cancelled", async () => {
		notes.add({ title: "Car maintenance", items: ["oil"] }, true);
		const ctx = asker();
		const pending = run(noteTools.updateNote, {
			find: "car parts shop",
			change: "add wipers",
		}, ctx);
		ctx.answer("cancel");
		const result = await pending;
		expect(result.text).toBe("Nothing changed.");
		expect(notes.all()).toHaveLength(1);
		expect(notes.all()[0].items).toEqual(["oil"]);
	});

	it("asks when two notes match equally well", async () => {
		const groceries = notes.add({ title: "Groceries", items: ["milk"] }, true);
		const groceryRun = notes.add({ title: "Grocery run", items: ["bags"] }, true);
		const ctx = asker();
		const pending = run(noteTools.updateNote, {
			find: "grocery list",
			change: "add bread",
		}, ctx);
		expect(ctx.calls).toHaveLength(1);
		expect(ctx.calls[0].options).toHaveLength(3);
		expect(ctx.calls[0].options.map(option => option.key))
			.toEqual(expect.arrayContaining([groceries.id, groceryRun.id, "new"]));
		expect(ctx.calls[0].options.map(option => option.label))
			.toContain("New note");
		ctx.answer(groceries.id);
		await pending;
		expect(notes.get(groceries.id).items).toEqual(["milk", "bread"]);
		expect(notes.get(groceryRun.id).items).toEqual(["bags"]);
	});

	it("caps the picker at eight options", async () => {
		for (let i = 0; i < 9; i++)
			notes.add({ title: "Grocery " + i, items: ["item " + i] }, true);
		const ctx = asker();
		const pending = run(noteTools.updateNote, {
			find: "grocery",
			change: "add milk",
		}, ctx);
		expect(ctx.calls).toHaveLength(1);
		expect(ctx.calls[0].options).toHaveLength(8);
		expect(ctx.calls[0].options[7]).toEqual({ key: "new", label: "New note" });
		ctx.answer("cancel");
		await pending;
	});

	it("starts a new note from the picker without touching either match", async () => {
		const groceries = notes.add({ title: "Groceries", items: ["milk"] }, true);
		const groceryRun = notes.add({ title: "Grocery run", items: ["bags"] }, true);
		const ctx = asker();
		const pending = run(noteTools.updateNote, {
			find: "grocery list",
			change: "add bread",
		}, ctx);
		ctx.answer("new");
		const result = await pending;
		expect(result.data.created).toBe(true);
		expect(notes.get(groceries.id).items).toEqual(["milk"]);
		expect(notes.get(groceryRun.id).items).toEqual(["bags"]);
		expect(notes.all()).toHaveLength(3);
		expect(notes.mostRecent().items).toEqual(["bread"]);
	});

	it("does not ask for a bare add or a clear match", async () => {
		const groceries = notes.add({ title: "Groceries", items: ["milk"] }, true);
		const car = notes.add({ title: "Car maintenance", items: ["oil"] }, true);
		const bare = asker();
		await run(noteTools.updateNote, { change: "add bread" }, bare);
		expect(bare.calls).toHaveLength(0);
		// A bare add means the most recently changed note.
		expect(notes.get(car.id).items).toEqual(["oil", "bread"]);
		expect(notes.get(groceries.id).items).toEqual(["milk"]);
		const named = asker();
		await run(noteTools.updateNote, {
			find: "the car note",
			change: "add wipers",
		}, named);
		expect(named.calls).toHaveLength(0);
		expect(notes.get(car.id).items).toEqual(["oil", "bread", "wipers"]);
	});

	it("creates a note when nothing shares a word with the reference", async () => {
		notes.add({ title: "Groceries", items: ["milk"] }, true);
		const ctx = asker();
		const result = await run(noteTools.updateNote, {
			find: "birthday plans",
			change: "add cake",
		}, ctx);
		expect(ctx.calls).toHaveLength(0);
		expect(result.data.created).toBe(true);
		expect(notes.find("birthday plans").items).toEqual(["cake"]);
	});
});
