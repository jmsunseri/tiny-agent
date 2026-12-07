import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const notes = require("../src/pkjs/lib/notes.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");
const noteTools = require("../src/pkjs/agent/tools/notes.js");
const replies = require("../src/pkjs/agent/replies.js");

function expectNoted(value) {
	expect(replies.lists.noted).toContain(value);
}

function expectDeleted(value) {
	expect(replies.lists.deleted).toContain(value);
}

let calls;
const originalChat = cloudflare.chat;
const originalClef = cloudflare.clef;
const originalClairic = cloudflare.clairic;

function setSettings(values) {
	localStorage.setItem("clay-settings", JSON.stringify(Object.assign({
		CF_ACCOUNT_ID: "account",
		CF_API_TOKEN: "token",
		NOTE_AI_CLEAN: true,
	}, values)));
}

function installChat() {
	calls = [];
	cloudflare.chat = vi.fn(function(model, messages, tools, options, callback) {
		calls.push({ model, messages, tools, options, callback });
	});
}

function installClef(destination) {
	const chosen = destination || "notes";
	cloudflare.clef = vi.fn(function(state, questions, callback) {
		callback(null, {
			answers: {
				destination: {
					choice: chosen,
					probabilities: chosen === "shopping" ?
						{ notes: 0.1, shopping: 0.9 } :
						{ notes: 0.9, shopping: 0.1 },
				},
				// A delete whose scope Clef has not been asked about explicitly
				// is one note, which is the low-probability answer.
				all_notes: { noul: 0.05 },
			},
		});
	});
}

function installDeleteScope(probability) {
	cloudflare.clef = vi.fn(function(state, questions, callback) {
		callback(null, { answers: { all_notes: { noul: probability } } });
	});
}

function installBrokenDeleteScope() {
	cloudflare.clef = vi.fn(function(state, questions, callback) {
		callback({ code: "cloudflare", message: "offline" });
	});
}

function installRenameClef(probability) {
	cloudflare.clef = vi.fn(function(state, questions, callback) {
		callback(null, { answers: { rename: { noul: probability } } });
	});
}

function installRenameClairic(pNull) {
	cloudflare.clairic = vi.fn(function(state, fields, referenceDate, callback) {
		callback(null, {
			answers: {
				rename: { value: pNull < 0.1 ? "rename it" : "", p_null: pNull },
			},
		});
	});
}

function respond(index, text) {
	const call = calls[index];
	if (!call)
		throw new Error("no chat call at index " + index);
	call.callback(null, { text });
}

function respondNote(index, note) {
	respond(index, JSON.stringify(note));
}

function fail(index, error) {
	const call = calls[index];
	if (!call)
		throw new Error("no chat call at index " + index);
	call.callback(error || { message: "boom" });
}

function truncate(index, text) {
	const call = calls[index];
	if (!call)
		throw new Error("no chat call at index " + index);
	call.callback(null, { text: text || "half a note", truncated: true });
}

function run(tool, args, ctx) {
	return new Promise(resolve => tool.run(args || {}, ctx || {}, resolve));
}

function asker(answer) {
	const calls = [];
	return {
		calls,
		ask(action, callback) {
			calls.push(action);
			callback(answer || { key: "cancel" });
		},
	};
}

function idle() {
	return new Promise(resolve => noteTools.whenIdle(resolve));
}

beforeEach(() => {
	localStorage.clear();
	setSettings({});
	installChat();
	installClef("notes");
	noteTools.reset();
	delete globalThis.Pebble.invokeAction;
});

afterEach(() => {
	cloudflare.chat = originalChat;
	cloudflare.clef = originalClef;
	cloudflare.clairic = originalClairic;
	delete globalThis.Pebble.invokeAction;
	vi.restoreAllMocks();
});

describe("note tools", () => {
	it("are all available without API keys", () => {
		const tools = require("../src/pkjs/agent/tools/index.js");
		const names = tools.available().map(tool => tool.name);
		expect(names).toEqual(expect.arrayContaining([
			"save_note", "update_note", "get_notes", "delete_note", "undo_note_change",
		]));
	});

	it("lets save_note accept a conversational reference", () => {
		expect(noteTools.saveNote.required).toEqual([]);
	});

	it("saves the last assistant reply when the request refers to it", async () => {
		setSettings({ NOTE_AI_CLEAN: false });
		const history = require("../src/pkjs/agent/history.js");
		history.begin();
		history.append("user", "Who does the voice for the Chief?");
		history.append("assistant", "Lil Rel Howery provides the voice for the Chief.");
		history.append("user", "Could you save that information to a note?");
		const result = await run(noteTools.saveNote, {}, { prompt: "Could you save that information to a note?", usePrior: true });
		expectNoted(result.text);
		expect(notes.all()[0].content).toBe("Lil Rel Howery provides the voice for the Chief.");
	});

	it("asks for content when there is no previous reply to save", async () => {
		const result = await run(noteTools.saveNote, {}, { prompt: "save that to a note", usePrior: true });
		expect(result).toEqual({ ok: false, error: "What should the note say?" });
	});

	it("does not treat an unrelated previous answer as a bare note request", async () => {
		setSettings({ NOTE_AI_CLEAN: false });
		const history = require("../src/pkjs/agent/history.js");
		history.begin();
		history.append("assistant", "It is sunny and 22 degrees.");
		history.append("user", "make a note");
		const result = await run(noteTools.saveNote, {}, { prompt: "make a note" });
		expect(result.ok).toBe(false);
	});

	it("does not save a bare acknowledgement as the note", async () => {
		setSettings({ NOTE_AI_CLEAN: false });
		const history = require("../src/pkjs/agent/history.js");
		history.begin();
		history.append("assistant", "Noted");
		history.append("user", "save that to a note");
		const result = await run(noteTools.saveNote, {}, { prompt: "save that to a note", usePrior: true });
		expect(result.ok).toBe(false);
	});

	it("acknowledges before cleanup lands and keeps the raw text meanwhile", async () => {
		const result = await run(noteTools.saveNote, { content: "Umm make a note that I want pizza" }, {});
		expect(result.ok).toBe(true);
		expectNoted(result.text);
		expect(result.data).toEqual(expect.any(Object));
		expect(notes.all()[0].content).toBe("Umm make a note that I want pizza");
		expect(notes.all()[0].cleaned).toBe(false);
		expect(calls).toHaveLength(1);
		respondNote(0, { title: "Dinner", content: "I want pizza.", items: [] });
		const note = notes.all()[0];
		expect(note.title).toBe("Dinner");
		expect(note.content).toBe("I want pizza.");
		expect(note.cleaned).toBe(true);
		expect(note.raw).toBe("Umm make a note that I want pizza");
	});

	it("turns a cleaned list into a title and items", async () => {
		await run(noteTools.saveNote, { content: "milk, eggs, bread" }, {});
		respondNote(0, { title: "Groceries", items: ["milk", "eggs", "bread"] });
		const note = notes.all()[0];
		expect(note.title).toBe("Groceries");
		expect(note.items).toEqual(["milk", "eggs", "bread"]);
		expect(notes.format(note)).toBe("Groceries: milk, eggs, bread");
	});

	it("falls back to text when the model ignores the JSON shape", async () => {
		await run(noteTools.saveNote, { content: "milk eggs" }, {});
		respond(0, 'Here is the note:\n```\nGroceries:\nmilk\neggs\n```');
		const note = notes.all()[0];
		expect(note.title).toBe("Groceries");
		expect(note.items).toEqual(["milk", "eggs"]);
	});

	it("copies a new note to the selected destination after cleanup", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		await run(noteTools.saveNote, { content: "milk and eggs" }, {});
		expect(invoke).not.toHaveBeenCalled();
		respondNote(0, { title: "Groceries", items: ["milk", "eggs"] });
		expect(invoke).toHaveBeenCalledWith({
			plugin: "00000000-0000-0000-0002-000000000003",
			action: "create_note",
			args: { text: "Groceries:\nmilk\neggs" },
		});
	});

	it("copies a new note immediately when cleanup is off", async () => {
		setSettings({ SEND_INDEX_NOTES: true, NOTE_AI_CLEAN: false });
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		await run(noteTools.saveNote, { content: "Groceries: milk" }, {});
		expect(invoke).toHaveBeenCalledTimes(1);
		expect(invoke.mock.calls[0][0].args.text).toBe("Groceries:\nmilk");
	});

	it("copies an update as a new note in the selected destination", async () => {
		setSettings({ SEND_INDEX_NOTES: true, NOTE_AI_CLEAN: false });
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		notes.add({ title: "Groceries", items: ["milk"] }, false);
		await run(noteTools.updateNote, { find: "grocery", change: "add carrots" }, {});
		await idle();
		expect(invoke).toHaveBeenCalledTimes(1);
		expect(invoke.mock.calls[0][0].args.text).toBe("Groceries:\nmilk\ncarrots");
	});

	it("adds shopping-note items to the Index Shopping list when Clef says so", async () => {
		setSettings({ SEND_INDEX_NOTES: true, NOTE_AI_CLEAN: false });
		installClef("shopping");
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		await run(noteTools.saveNote, { content: "Groceries: milk and eggs" }, {});
		await vi.waitFor(() => {
			expect(invoke).toHaveBeenCalledTimes(2);
		});
		expect(invoke).toHaveBeenNthCalledWith(1, {
			plugin: "00000000-0000-0000-0002-000000000005",
			action: "create_list_item",
			args: { list_name: "shopping", message: "milk", destination: "Built-in" },
		});
		expect(invoke).toHaveBeenNthCalledWith(2, {
			plugin: "00000000-0000-0000-0002-000000000005",
			action: "create_list_item",
			args: { list_name: "shopping", message: "eggs", destination: "Built-in" },
		});
	});

	it("does not copy notes when the Index option is off", async () => {
		setSettings({ NOTE_AI_CLEAN: false });
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		await run(noteTools.saveNote, { content: "milk" }, {});
		expect(invoke).not.toHaveBeenCalled();
	});

	it("does not copy an update that changes nothing", async () => {
		setSettings({ SEND_INDEX_NOTES: true, NOTE_AI_CLEAN: false });
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		notes.add({ title: "Groceries", items: ["milk"] }, false);
		await run(noteTools.updateNote, { find: "grocery", change: "add milk" }, {});
		await idle();
		expect(invoke).not.toHaveBeenCalled();
	});

	it("copies the restored note after an undo", async () => {
		setSettings({ SEND_INDEX_NOTES: true, NOTE_AI_CLEAN: false });
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		const note = notes.add({ title: "Groceries", items: ["milk"] }, false);
		notes.applyEdit(note.id, { title: "Groceries", items: ["milk", "eggs"] }, true);
		await run(noteTools.undoNote, {}, {});
		await idle();
		expect(invoke).toHaveBeenCalledTimes(1);
		expect(invoke.mock.calls[0][0].args.text).toBe("Groceries:\nmilk");
	});

	it("skips cleanup when the toggle is off", async () => {
		setSettings({ NOTE_AI_CLEAN: false });
		await run(noteTools.saveNote, { content: "make a note that I want pizza" }, {});
		expect(calls).toHaveLength(0);
		expect(notes.all()[0].content).toBe("make a note that I want pizza");
	});

	it("keeps the raw text when cleanup fails", async () => {
		await run(noteTools.saveNote, { content: "Umm pizza" }, {});
		fail(0, { message: "offline" });
		expect(notes.all()[0].content).toBe("Umm pizza");
		expect(notes.all()[0].cleaned).toBe(false);
	});

	it("keeps the raw text when cleanup runs out of room", async () => {
		await run(noteTools.saveNote, { content: "Umm pizza" }, {});
		truncate(0);
		expect(notes.all()[0].content).toBe("Umm pizza");
		expect(notes.all()[0].cleaned).toBe(false);
	});

	it("appends and removes list items without calling the model", async () => {
		const note = notes.add({ title: "Groceries", items: ["milk", "eggs"] }, false);
		const result = await run(noteTools.updateNote, {
			find: "my grocery list",
			change: "add carrots and remove eggs",
		}, {});
		expectNoted(result.text);
		await idle();
		expect(calls).toHaveLength(0);
		const updated = notes.get(note.id);
		expect(updated.items).toEqual(["milk", "carrots"]);
		expect(updated.previous.items).toEqual(["milk", "eggs"]);
		expect(updated.createdAt).toBe(note.createdAt);
	});

	it("uses the most recent note for a generic reference", async () => {
		notes.add({ title: "Old note", items: ["one"] }, false);
		const newest = notes.add({ title: "Groceries", items: ["milk", "eggs"] }, false);
		const result = await run(noteTools.updateNote, {
			find: "that note",
			change: "add bread",
		}, {});
		expectNoted(result.text);
		await idle();
		expect(notes.all()).toHaveLength(2);
		expect(notes.get(newest.id).items).toEqual(["milk", "eggs", "bread"]);
	});

	it("uses the most recent note when no reference is extracted", async () => {
		const note = notes.add({ title: "Groceries", items: ["milk"] }, false);
		await run(noteTools.updateNote, { change: "add carrots" }, {});
		await idle();
		expect(notes.all()).toHaveLength(1);
		expect(notes.get(note.id).items).toEqual(["milk", "carrots"]);
	});

	it("creates a new note when a named reference does not match", async () => {
		notes.add({ title: "Car service", content: "Oil change" }, false);
		await run(noteTools.updateNote, { find: "dentist", change: "book a checkup" }, {});
		const created = notes.all()[0];
		expect(created.title).toBe("Dentist");
		expect(notes.all()).toHaveLength(2);
	});

	it("uses the model for a complex update and replies before it lands", async () => {
		const note = notes.add({ title: "Groceries", items: ["milk", "eggs"] }, false);
		const result = await run(noteTools.updateNote, {
			find: "grocery",
			change: "actually get two litres of milk",
		}, {});
		expectNoted(result.text);
		expect(calls).toHaveLength(1);
		expect(calls[0].messages[1].content).toContain('"items":["milk","eggs"]');
		expect(calls[0].messages[1].content).toContain("two litres of milk");
		expect(notes.get(note.id).items).toEqual(["milk", "eggs"]);
		respondNote(0, { title: "Groceries", items: ["two litres of milk", "eggs"] });
		const updated = notes.get(note.id);
		expect(updated.items).toEqual(["two litres of milk", "eggs"]);
		expect(updated.previous.items).toEqual(["milk", "eggs"]);
		expect(updated.createdAt).toBe(note.createdAt);
	});

	it("keeps the title when the model renames a note and Clef is not sure", async () => {
		installRenameClef(0.62);
		installRenameClairic(0.5);
		const note = notes.add({ title: "Groceries", items: ["milk"] }, false);
		await run(noteTools.updateNote, { find: "grocery", change: "actually get oat milk" }, {});
		respondNote(0, { title: "Shopping list", items: ["oat milk"] });
		await idle();
		const updated = notes.get(note.id);
		expect(updated.title).toBe("Groceries");
		expect(updated.items).toEqual(["oat milk"]);
	});

	it("applies a rename when Clef is more than 90 percent sure", async () => {
		installRenameClef(0.95);
		installRenameClairic(0.5);
		const note = notes.add({ title: "Groceries", items: ["milk"] }, false);
		await run(noteTools.updateNote, { find: "grocery", change: "rename it to Weekend plans" }, {});
		respondNote(0, { title: "Weekend plans", items: ["milk"] });
		await idle();
		expect(notes.get(note.id).title).toBe("Weekend plans");
		expect(cloudflare.clairic).not.toHaveBeenCalled();
	});

	it("applies a rename when only Clairic is more than 90 percent sure", async () => {
		installRenameClef(0.4);
		installRenameClairic(0.04);
		const note = notes.add({ title: "Groceries", items: ["milk"] }, false);
		await run(noteTools.updateNote, { find: "grocery", change: "rename it to Weekend plans" }, {});
		respondNote(0, { title: "Weekend plans", items: ["milk"] });
		await idle();
		expect(notes.get(note.id).title).toBe("Weekend plans");
	});

	it("does not ask either model when the title is unchanged", async () => {
		installRenameClairic(0.04);
		const note = notes.add({ title: "Groceries", items: ["milk"] }, false);
		await run(noteTools.updateNote, { find: "grocery", change: "actually get oat milk" }, {});
		respondNote(0, { title: "Groceries", items: ["oat milk"] });
		await idle();
		expect(notes.get(note.id).title).toBe("Groceries");
		expect(cloudflare.clef).not.toHaveBeenCalled();
		expect(cloudflare.clairic).not.toHaveBeenCalled();
	});

	it("falls back to Clairic for a rename when Clef fails", async () => {
		cloudflare.clef = vi.fn(function(state, questions, callback) {
			callback({ message: "offline" });
		});
		installRenameClairic(0.04);
		const note = notes.add({ title: "Groceries", items: ["milk"] }, false);
		await run(noteTools.updateNote, { find: "grocery", change: "rename it to Weekend plans" }, {});
		respondNote(0, { title: "Weekend plans", items: ["milk"] });
		await idle();
		expect(cloudflare.clairic).toHaveBeenCalledTimes(1);
		expect(notes.get(note.id).title).toBe("Weekend plans");
	});

	it("refuses a rename when neither model is confident", async () => {
		cloudflare.clef = vi.fn(function(state, questions, callback) {
			callback({ message: "offline" });
		});
		installRenameClairic(0.4);
		const note = notes.add({ title: "Groceries", items: ["milk"] }, false);
		await run(noteTools.updateNote, { find: "grocery", change: "actually get oat milk" }, {});
		respondNote(0, { title: "Shopping list", items: ["oat milk"] });
		await idle();
		const updated = notes.get(note.id);
		expect(updated.title).toBe("Groceries");
		expect(updated.items).toEqual(["oat milk"]);
	});

	it("names an untitled note without asking for approval", async () => {
		installRenameClairic(0.04);
		const note = notes.add({ content: "pizza for dinner" }, false);
		await run(noteTools.updateNote, { change: "actually get garlic bread" }, {});
		respondNote(0, { title: "Dinner", content: "pizza for dinner and garlic bread" });
		await idle();
		expect(notes.get(note.id).title).toBe("Dinner");
		expect(cloudflare.clef).not.toHaveBeenCalled();
		expect(cloudflare.clairic).not.toHaveBeenCalled();
	});

	it("uses the minimal prompt when the toggle is off", async () => {
		setSettings({ NOTE_AI_CLEAN: false });
		notes.add({ title: "Groceries", items: ["milk"] }, false);
		await run(noteTools.updateNote, { find: "grocery", change: "make it Wednesday" }, {});
		expect(calls[0].messages[0].content).toContain("Apply only the requested change");
	});

	it("leaves the note untouched and posts an error when an update fails", async () => {
		const note = notes.add({ title: "Groceries", items: ["milk", "eggs"] }, false);
		const notified = [];
		await run(noteTools.updateNote, { find: "grocery", change: "make it Wednesday" }, {
			notify: text => notified.push(text),
		});
		fail(0);
		expect(notes.get(note.id).items).toEqual(["milk", "eggs"]);
		expect(notes.get(note.id).previous).toBe(null);
		expect(notified).toEqual([noteTools.UPDATE_FAILED]);
	});

	it("leaves the note untouched and posts an error when an update is truncated", async () => {
		const note = notes.add({ title: "Groceries", items: ["milk", "eggs"] }, false);
		const notified = [];
		await run(noteTools.updateNote, { find: "grocery", change: "make it Wednesday" }, {
			notify: text => notified.push(text),
		});
		truncate(0);
		expect(notes.get(note.id).items).toEqual(["milk", "eggs"]);
		expect(notes.get(note.id).previous).toBe(null);
		expect(notified).toEqual([noteTools.UPDATE_FAILED]);
	});

	it("serialises queued updates so they compose", async () => {
		notes.add({ title: "Groceries", items: ["milk"] }, false);
		await run(noteTools.updateNote, { find: "grocery", change: "make the first item oat milk" }, {});
		await run(noteTools.updateNote, { find: "grocery", change: "make the second item bread" }, {});
		expect(calls).toHaveLength(1);
		respondNote(0, { title: "Groceries", items: ["oat milk"] });
		expect(calls).toHaveLength(2);
		expect(calls[1].messages[1].content).toContain('"items":["oat milk"]');
		respondNote(1, { title: "Groceries", items: ["oat milk", "bread"] });
		expect(notes.all()[0].items).toEqual(["oat milk", "bread"]);
	});

	it("creates a note from the reference when nothing matches", async () => {
		const result = await run(noteTools.updateNote, {
			find: "grocery list",
			change: "add carrots",
		}, {});
		expectNoted(result.text);
		const created = notes.all()[0];
		expect(created.title).toBe("Grocery");
		expect(created.items).toEqual(["carrots"]);
		expect(calls).toHaveLength(1);
	});

	it("recovers a list title from the command when the extractor misses it", async () => {
		setSettings({ NOTE_AI_CLEAN: false });
		await run(noteTools.saveNote, { content: "milk" }, { prompt: "make a grocery list with milk" });
		const note = notes.all()[0];
		expect(note.title).toBe("Grocery list");
		expect(note.content).toBe("milk");
	});

	it("does not invent a title from a bare make-a-note command", async () => {
		setSettings({ NOTE_AI_CLEAN: false });
		await run(noteTools.saveNote, { content: "milk" }, { prompt: "make a note about milk" });
		expect(notes.all()[0].title).toBe("");
	});

	it("does not append a named change to an unrelated single list note", async () => {
		setSettings({ NOTE_AI_CLEAN: false });
		const unrelated = notes.add({
			title: "Tiny agent development tasks",
			items: ["fix item lookup"],
		}, false);
		const result = await run(noteTools.updateNote, {
			find: "shopping list",
			change: "Add eggs",
		}, {});
		await idle();
		expectNoted(result.text);
		expect(notes.get(unrelated.id).items).toEqual(["fix item lookup"]);
		expect(notes.all()).toHaveLength(2);
		const created = notes.all().find(note => note.id !== unrelated.id);
		expect(created.title).toBe("Shopping");
		expect(created.items).toEqual(["eggs"]);
		expect(calls).toHaveLength(0);
	});

	it("reads one note or lists recent notes", async () => {
		notes.add({ title: "Groceries", items: ["milk", "eggs"] }, false);
		notes.add({ title: "Car service", content: "Friday" }, false);
		const one = await run(noteTools.getNotes, { find: "grocery" }, {});
		expect(one.text).toBe("Groceries: milk, eggs");
		expect(one.data.items).toEqual(["milk", "eggs"]);
		const list = await run(noteTools.getNotes, {}, {});
		expect(list.text).toBe("2 notes: Car service; Groceries.");
		const missing = await run(noteTools.getNotes, { find: "dentist" }, {});
		expect(missing.text).toContain("couldn't find");
	});

	it("reads the note that was edited last when the request names none", async () => {
		notes.add({ title: "Groceries", items: ["milk", "eggs"] }, false);
		notes.add({ title: "Car service", content: "Friday" }, false);
		const last = await run(noteTools.getNotes, { latest: "the last note" }, {});
		expect(last.text).toBe("Car service: Friday");
		// A name still wins over "the last note": the reference is specific.
		const named = await run(noteTools.getNotes, { find: "groceries", latest: "the last note" }, {});
		expect(named.text).toBe("Groceries: milk, eggs");
		// With nothing named and nothing edited, the reply lists the titles.
		const list = await run(noteTools.getNotes, {}, {});
		expect(list.text).toBe("2 notes: Car service; Groceries.");
	});

	it("shows a short preview instead of the text of an untitled note", async () => {
		notes.add({ title: "Groceries", items: ["milk"] }, false);
		notes.add({ content: "Passport, socks, charger, adapters" }, false);
		const list = await run(noteTools.getNotes, {}, {});
		expect(list.text).toBe("2 notes: Passport, so...; Groceries.");
		// Reading the untitled note still returns all of it.
		const one = await run(noteTools.getNotes, { latest: "the last note" }, {});
		expect(one.text).toBe("Passport, socks, charger, adapters");
	});

	it("says when there are no notes", async () => {
		const result = await run(noteTools.getNotes, {}, {});
		expect(replies.lists.noNotes).toContain(result.text);
	});

	it("deletes the newest match or the newest note", async () => {
		const first = notes.add({ title: "Groceries", items: ["milk"] }, false);
		const second = notes.add({ title: "Groceries", items: ["bread"] }, false);
		const byFind = await run(noteTools.deleteNote, { find: "grocery" }, {});
		expectDeleted(byFind.text);
		expect(notes.get(second.id)).toBe(null);
		expect(notes.get(first.id)).not.toBe(null);
		const newest = await run(noteTools.deleteNote, {}, {});
		expectDeleted(newest.text);
		expect(notes.get(first.id)).toBe(null);
	});

	it("deletes every note only when Clef reads the request that way and the watch confirms", async () => {
		notes.add({ title: "Groceries", items: ["milk"] }, false);
		notes.add({ title: "Car service", content: "Friday" }, false);
		notes.add({ title: "Ideas", content: "Blue heron" }, false);
		installDeleteScope(0.95);
		const ctx = asker({ key: "confirm" });
		const result = await run(noteTools.deleteNote, { find: "all of them" },
			Object.assign({ prompt: "delete all of them" }, ctx));
		expect(result.text).toBe("Deleted all 3 notes.");
		expect(ctx.calls[0].title).toBe("Delete all 3 notes?");
		expect(ctx.calls[0].selected).toBe(0);
		expect(notes.all()).toEqual([]);
	});

	it("keeps every note when the confirmation is declined", async () => {
		notes.add({ title: "Groceries", items: ["milk"] }, false);
		notes.add({ title: "Car service", content: "Friday" }, false);
		installDeleteScope(0.95);
		const ctx = asker({ key: "cancel" });
		const result = await run(noteTools.deleteNote, {},
			Object.assign({ prompt: "delete everything" }, ctx));
		expect(result.text).toBe("Kept them.");
		expect(notes.all()).toHaveLength(2);
	});

	it("treats a below-the-bar scope answer as one note", async () => {
		notes.add({ title: "Groceries", items: ["milk"] }, false);
		const newest = notes.add({ title: "Car service", content: "Friday" }, false);
		installDeleteScope(0.60);
		const result = await run(noteTools.deleteNote, {}, { prompt: "delete everything" });
		expectDeleted(result.text);
		expect(notes.get(newest.id)).toBe(null);
		expect(notes.all()).toHaveLength(1);
	});

	it("refuses a bulk delete when no watch can confirm it", async () => {
		notes.add({ title: "Groceries", items: ["milk"] }, false);
		installDeleteScope(0.97);
		const result = await run(noteTools.deleteNote, {}, { prompt: "delete everything" });
		expect(result.ok).toBe(false);
		expect(result.error).toContain("confirmation");
		expect(notes.all()).toHaveLength(1);
	});

	it("treats a failed scope question as one note", async () => {
		notes.add({ title: "Groceries", items: ["milk"] }, false);
		const newest = notes.add({ title: "Car service", content: "Friday" }, false);
		installBrokenDeleteScope();
		const result = await run(noteTools.deleteNote, {}, { prompt: "delete everything" });
		expectDeleted(result.text);
		expect(notes.get(newest.id)).toBe(null);
		expect(notes.all()).toHaveLength(1);
	});

	it("does not treat a note-specific all instruction as every note", async () => {
		const groceries = notes.add({ title: "Groceries", items: ["milk", "eggs"] }, false);
		const car = notes.add({ title: "Car service", content: "Friday" }, false);
		const result = await run(noteTools.deleteNote,
			{ find: "grocery" }, { prompt: "delete all the milk from my grocery note" });
		expectDeleted(result.text);
		expect(notes.get(groceries.id)).toBe(null);
		expect(notes.get(car.id)).not.toBe(null);
		// A resolved named reference settles the scope, so the question is not
		// worth a round trip.
		expect(cloudflare.clef).not.toHaveBeenCalled();
	});

	it("empties a list and keeps the note", async () => {
		const note = notes.add({ title: "Groceries", items: ["milk", "eggs"] }, false);
		const result = await run(noteTools.updateNote,
			{ find: "grocery", clear: "clear my grocery list" }, {});
		expect(result.text).toBe("Cleared.");
		await idle();
		const kept = notes.get(note.id);
		expect(kept.title).toBe("Groceries");
		expect(kept.items).toEqual([]);
	});

	it("refuses to empty an untitled list instead of silently doing nothing", async () => {
		const bare = notes.add({ items: ["milk", "eggs"] }, false);
		const result = await run(noteTools.updateNote, { clear: "clear it" }, {});
		expect(result.ok).toBe(false);
		expect(result.error).toContain("no name");
		await idle();
		expect(notes.get(bare.id).items).toEqual(["milk", "eggs"]);
	});

	it("does not create a note in order to empty one", async () => {
		notes.add({ title: "Groceries", items: ["milk"] }, false);
		const result = await run(noteTools.updateNote,
			{ find: "dentist", clear: "clear my dentist list" }, {});
		expect(result.ok).toBe(false);
		expect(notes.all()).toHaveLength(1);
	});

	it("undoes the most recent change", async () => {
		const note = notes.add({ title: "Groceries", items: ["milk"] }, false);
		notes.applyEdit(note.id, { title: "Groceries", items: ["milk", "eggs"] }, true);
		const result = await run(noteTools.undoNote, {}, {});
		expect(result.text).toBe("Undone");
		expect(notes.get(note.id).items).toEqual(["milk"]);
		// The one-step swap makes a second undo a redo.
		const again = await run(noteTools.undoNote, {}, {});
		expect(again.text).toBe("Undone");
		expect(notes.get(note.id).items).toEqual(["milk", "eggs"]);
	});

	it("validates rewrites without editing them", () => {
		expect(noteTools.validateRewrite("", "   ", "")).toBe(null);
		expect(noteTools.validateRewrite("", "x".repeat(2500), "")).toBe(null);
		const long = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty twentyone";
		expect(noteTools.validateRewrite(long, "short", "add carrots")).toBe(null);
		expect(noteTools.validateRewrite(long, "short", "replace everything")).toBe("short");
		expect(noteTools.validateRewrite("milk", " Milk \n", "add")).toBe("Milk");
	});

	it("parses a JSON note wrapped in a code fence", () => {
		const value = noteTools.parseModelNote('```json\n{"title":"Groceries","items":["milk","eggs"]}\n```');
		expect(value.title).toBe("Groceries");
		expect(value.items).toEqual(["milk", "eggs"]);
	});
});
