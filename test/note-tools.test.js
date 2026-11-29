import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const notes = require("../src/pkjs/lib/notes.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");
const noteTools = require("../src/pkjs/agent/tools/notes.js");

let calls;
const originalChat = cloudflare.chat;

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

function respond(index, text) {
	const call = calls[index];
	if (!call)
		throw new Error("no chat call at index " + index);
	call.callback(null, { text });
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

beforeEach(() => {
	localStorage.clear();
	setSettings({});
	installChat();
});

afterEach(() => {
	cloudflare.chat = originalChat;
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
		expect(result.text).toBe("Noted");
		expect(notes.all()[0].text).toBe("Lil Rel Howery provides the voice for the Chief.");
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

	it("answers Noted before the cleanup lands and keeps the raw text meanwhile", async () => {
		const result = await run(noteTools.saveNote, { content: "Umm make a note that I want pizza" }, {});
		expect(result).toEqual({ ok: true, text: "Noted", data: expect.any(Object) });
		expect(notes.all()[0].text).toBe("Umm make a note that I want pizza");
		expect(notes.all()[0].cleaned).toBe(false);
		expect(calls).toHaveLength(1);
		respond(0, "I want pizza.");
		expect(notes.all()[0].text).toBe("I want pizza.");
		expect(notes.all()[0].cleaned).toBe(true);
		expect(notes.all()[0].raw).toBe("Umm make a note that I want pizza");
	});

	it("skips cleanup when the toggle is off", async () => {
		setSettings({ NOTE_AI_CLEAN: false });
		await run(noteTools.saveNote, { content: "make a note that I want pizza" }, {});
		expect(calls).toHaveLength(0);
		expect(notes.all()[0].text).toBe("make a note that I want pizza");
	});

	it("keeps the raw text when cleanup fails", async () => {
		await run(noteTools.saveNote, { content: "Umm pizza" }, {});
		fail(0, { message: "offline" });
		expect(notes.all()[0].text).toBe("Umm pizza");
		expect(notes.all()[0].cleaned).toBe(false);
	});

	it("keeps the raw text when cleanup runs out of room", async () => {
		await run(noteTools.saveNote, { content: "Umm pizza" }, {});
		truncate(0);
		expect(notes.all()[0].text).toBe("Umm pizza");
		expect(notes.all()[0].cleaned).toBe(false);
	});

	it("updates a matching note and replies Noted immediately", async () => {
		const note = notes.add("Groceries: milk, eggs", false);
		const result = await run(noteTools.updateNote, {
			find: "my grocery list",
			change: "add carrots and remove eggs",
		}, {});
		expect(result.text).toBe("Noted");
		expect(calls).toHaveLength(1);
		expect(calls[0].messages[1].content).toContain("Groceries: milk, eggs");
		expect(calls[0].messages[1].content).toContain("add carrots and remove eggs");
		expect(notes.get(note.id).text).toBe("Groceries: milk, eggs");
		respond(0, "Groceries: milk, carrots");
		const updated = notes.get(note.id);
		expect(updated.text).toBe("Groceries: milk, carrots");
		expect(updated.previous.text).toBe("Groceries: milk, eggs");
		expect(updated.createdAt).toBe(note.createdAt);
	});

	it("uses the minimal prompt when the toggle is off", async () => {
		setSettings({ NOTE_AI_CLEAN: false });
		notes.add("Groceries: milk", false);
		await run(noteTools.updateNote, { find: "grocery", change: "add eggs" }, {});
		expect(calls[0].messages[0].content).toContain("Apply only the requested change");
	});

	it("leaves the note untouched and posts an error when an update fails", async () => {
		const note = notes.add("Groceries: milk, eggs", false);
		const notified = [];
		await run(noteTools.updateNote, { find: "grocery", change: "add carrots" }, {
			notify: text => notified.push(text),
		});
		fail(0);
		expect(notes.get(note.id).text).toBe("Groceries: milk, eggs");
		expect(notes.get(note.id).previous).toBe(null);
		expect(notified).toEqual([noteTools.UPDATE_FAILED]);
	});

	it("leaves the note untouched and posts an error when an update is truncated", async () => {
		const note = notes.add("Groceries: milk, eggs", false);
		const notified = [];
		await run(noteTools.updateNote, { find: "grocery", change: "add carrots" }, {
			notify: text => notified.push(text),
		});
		truncate(0);
		expect(notes.get(note.id).text).toBe("Groceries: milk, eggs");
		expect(notes.get(note.id).previous).toBe(null);
		expect(notified).toEqual([noteTools.UPDATE_FAILED]);
	});

	it("serialises queued updates so they compose", async () => {
		notes.add("Groceries: milk", false);
		await run(noteTools.updateNote, { find: "grocery", change: "add carrots" }, {});
		await run(noteTools.updateNote, { find: "grocery", change: "add bread" }, {});
		expect(calls).toHaveLength(1);
		respond(0, "Groceries: milk, carrots");
		expect(calls).toHaveLength(2);
		expect(calls[1].messages[1].content).toContain("Groceries: milk, carrots");
		respond(1, "Groceries: milk, carrots, bread");
		expect(notes.all()[0].text).toBe("Groceries: milk, carrots, bread");
	});

	it("creates a note from the reference when nothing matches", async () => {
		const result = await run(noteTools.updateNote, {
			find: "grocery list",
			change: "carrots",
		}, {});
		expect(result.text).toBe("Noted");
		const created = notes.all()[0];
		expect(created.text).toBe("grocery list\ncarrots");
		expect(calls).toHaveLength(1);
	});

	it("reads one note or lists recent notes", async () => {
		notes.add("Groceries: milk, eggs", false);
		notes.add("Car service Friday", false);
		const one = await run(noteTools.getNotes, { find: "grocery" }, {});
		expect(one.text).toBe("Groceries: milk, eggs");
		const list = await run(noteTools.getNotes, {}, {});
		expect(list.text).toBe("2 notes: Car service Friday; Groceries: milk, eggs.");
		const missing = await run(noteTools.getNotes, { find: "dentist" }, {});
		expect(missing.text).toContain("couldn't find");
	});

	it("says when there are no notes", async () => {
		const result = await run(noteTools.getNotes, {}, {});
		expect(result.text).toBe("You have no notes.");
	});

	it("deletes the newest match or the newest note", async () => {
		const first = notes.add("Groceries: milk", false);
		const second = notes.add("Groceries: bread", false);
		const byFind = await run(noteTools.deleteNote, { find: "grocery" }, {});
		expect(byFind.text).toBe("Deleted");
		expect(notes.get(second.id)).toBe(null);
		expect(notes.get(first.id)).not.toBe(null);
		const newest = await run(noteTools.deleteNote, {}, {});
		expect(newest.text).toBe("Deleted");
		expect(notes.get(first.id)).toBe(null);
	});

	it("undoes the most recent change", async () => {
		const note = notes.add("Groceries: milk", false);
		notes.applyEdit(note.id, "Groceries: milk, eggs", true);
		const result = await run(noteTools.undoNote, {}, {});
		expect(result.text).toBe("Undone");
		expect(notes.get(note.id).text).toBe("Groceries: milk");
		// The one-step swap makes a second undo a redo.
		const again = await run(noteTools.undoNote, {}, {});
		expect(again.text).toBe("Undone");
		expect(notes.get(note.id).text).toBe("Groceries: milk, eggs");
	});

	it("validates rewrites without editing them", () => {
		expect(noteTools.validateRewrite("", "   ", "")).toBe(null);
		expect(noteTools.validateRewrite("", "x".repeat(2500), "")).toBe(null);
		const long = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty twentyone";
		expect(noteTools.validateRewrite(long, "short", "add carrots")).toBe(null);
		expect(noteTools.validateRewrite(long, "short", "replace everything")).toBe("short");
		expect(noteTools.validateRewrite("milk", " Milk \n", "add")).toBe("Milk");
	});
});
