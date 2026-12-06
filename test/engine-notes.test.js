import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const engine = require("../src/pkjs/agent/engine.js");
const replies = require("../src/pkjs/agent/replies.js");

function expectNoted(value) {
	expect(replies.lists.noted).toContain(value);
}
const notes = require("../src/pkjs/lib/notes.js");
const router = require("../src/pkjs/agent/router.js");
const extract = require("../src/pkjs/agent/extract.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");
const location = require("../src/pkjs/location.js");

const originals = {
	decide: router.decide,
	extract: extract.run,
	chat: cloudflare.chat,
	isReady: location.isReady,
};

let calls;

function install(options) {
	calls = [];
	options = options || {};
	router.decide = function(state, criteria, callback) {
		callback(null, {
			kind: "tool",
			tool: options.tool,
			needsSynthesis: !!options.needsSynthesis,
			usesPrior: !!options.usesPrior,
			reason: "confident",
		});
	};
	extract.run = function(tool, state, callback) {
		callback(null, { args: options.args || {}, issues: [] });
	};
	cloudflare.chat = vi.fn(function(model, messages, tools, chatOptions, callback) {
		calls.push({ messages, chatOptions, callback });
	});
	location.isReady = function() {
		return true;
	};
}

function turn(prompt, notify) {
	return new Promise(resolve => {
		engine.runTurn({
			prompt,
			notify,
			done: (error, text) => resolve({ error, text }),
		});
	});
}

beforeEach(() => {
	localStorage.clear();
	localStorage.setItem("clay-settings", JSON.stringify({
		CF_ACCOUNT_ID: "account",
		CF_API_TOKEN: "token",
		NOTE_AI_CLEAN: true,
	}));
});

afterEach(() => {
	router.decide = originals.decide;
	extract.run = originals.extract;
	cloudflare.chat = originals.chat;
	location.isReady = originals.isReady;
	vi.restoreAllMocks();
});

describe("engine note turns", () => {
	it("saves a note, skips synthesis, and replies Noted", async () => {
		install({
			tool: "save_note",
			args: { content: "I want pizza for dinner" },
			needsSynthesis: true,
		});
		const result = await turn("make a note that I want pizza for dinner");
		expect(result.error).toBeNull();
		expectNoted(result.text);
		expect(notes.all()[0].content).toBe("I want pizza for dinner");
		// One model call: the background cleanup. Synthesis is skipped.
		expect(calls).toHaveLength(1);
		calls[0].callback(null, { text: '{"title":"Dinner","content":"I want pizza for dinner.","items":[]}' });
		expect(notes.all()[0].title).toBe("Dinner");
		expect(notes.all()[0].content).toBe("I want pizza for dinner.");
	});

	it("does not call the model again for a note saved from an explicit chat turn", async () => {
		localStorage.setItem("clay-settings", JSON.stringify({
			CF_ACCOUNT_ID: "account",
			CF_API_TOKEN: "token",
			NOTE_AI_CLEAN: false,
		}));
		calls = [];
		router.decide = function(state, criteria, callback) {
			callback(null, {
				kind: "chat",
				reason: "model-choice",
				needsSynthesis: false,
				usesPrior: false,
			});
		};
		cloudflare.chat = vi.fn(function(model, messages, tools, chatOptions, callback) {
			calls.push({ messages, tools, chatOptions });
			if (calls.length === 1) {
				callback(null, {
					text: "",
					toolCalls: [{ name: "save_note", arguments: { content: "buy milk" } }],
				});
				return;
			}
			callback(null, { text: "Noted" });
		});
		location.isReady = function() {
			return true;
		};

		const result = await turn("remember to buy milk");

		expect(result.error).toBeNull();
		expectNoted(result.text);
		expect(calls).toHaveLength(1);
		expect(notes.all()[0].content).toBe("buy milk");
	});

	it("saves the previous assistant reply for a 'save that' request", async () => {
		localStorage.setItem("clay-settings", JSON.stringify({
			CF_ACCOUNT_ID: "account",
			CF_API_TOKEN: "token",
			NOTE_AI_CLEAN: false,
		}));
		const history = require("../src/pkjs/agent/history.js");
		history.begin();
		history.append("user", "Who does the voice for the Chief?");
		history.append("assistant", "Lil Rel Howery provides the voice for the Chief.");
		install({ tool: "save_note", args: {}, usesPrior: true });
		const result = await turn("Could you save that information to a note?");
		expect(result.error).toBeNull();
		expectNoted(result.text);
		expect(notes.all()[0].content).toBe("Lil Rel Howery provides the voice for the Chief.");
	});

	it("updates a note optimistically and reports a failure later", async () => {
		const note = notes.add({ title: "Groceries", items: ["milk"] }, false);
		install({
			tool: "update_note",
			args: { find: "grocery", change: "make it Wednesday" },
		});
		const notified = [];
		const result = await turn("change my grocery note to Wednesday", text => notified.push(text));
		expectNoted(result.text);
		expect(notes.get(note.id).items).toEqual(["milk"]);
		expect(calls).toHaveLength(1);
		calls[0].callback({ message: "offline" });
		expect(notes.get(note.id).items).toEqual(["milk"]);
		expect(notified).toEqual([require("../src/pkjs/agent/tools/notes.js").UPDATE_FAILED]);
	});

	it("appends a simple item to the most recent note", async () => {
		const note = notes.add({ title: "Groceries", items: ["milk"] }, false);
		install({
			tool: "update_note",
			args: { find: "that note", change: "add carrots" },
		});
		const result = await turn("add carrots to that note");
		expectNoted(result.text);
		expect(calls).toHaveLength(0);
		expect(notes.get(note.id).items).toEqual(["milk", "carrots"]);
	});

	it("hands a deletion to the watch before removing the note", async () => {
		const note = notes.add({ title: "Groceries", items: ["milk"] }, false);
		install({ tool: "delete_note", args: { find: "groceries" } });
		const asked = [];
		let answer = null;
		const pending = new Promise(resolve => {
			engine.runTurn({
				prompt: "delete my grocery note",
				ask: function(action, callback) {
					asked.push(action);
					answer = callback;
				},
				done: (error, text) => resolve({ error, text }),
			});
		});
		expect(asked).toHaveLength(1);
		expect(asked[0].title).toBe("Delete Groceries?");
		expect(notes.get(note.id)).not.toBe(null);
		answer({ key: "confirm" });
		const result = await pending;
		expect(result.error).toBeNull();
		expect(notes.get(note.id)).toBe(null);
		expect(replies.lists.deleted).toContain(result.text);
	});
});
