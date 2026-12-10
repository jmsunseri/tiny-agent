import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { require, setClaySettings } from "./helpers.mjs";
const indexFeed = require("../src/pkjs/agent/index-feed.js");
const cloudflare = require("../src/pkjs/agent/cloudflare.js");

const originalClef = cloudflare.clef;

function setSettings(values) {
	setClaySettings(values);
}

function clefDestination(destination) {
	cloudflare.clef = vi.fn((state, questions, callback) => {
		callback(null, {
			answers: {
				destination: {
					choice: destination,
					probabilities: destination === "shopping" ?
						{ notes: 0.1, shopping: 0.9 } :
						{ notes: 0.9, shopping: 0.1 },
				},
			},
		});
	});
}

function installInvoke() {
	const invoke = vi.fn(() => Promise.resolve({ ok: true }));
	globalThis.Pebble.invokeAction = invoke;
	return invoke;
}

function copy(note) {
	return new Promise(resolve => indexFeed.copy(note, resolve));
}

beforeEach(() => {
	localStorage.clear();
	delete globalThis.Pebble.invokeAction;
	delete globalThis.Pebble.enumeratePlugins;
	indexFeed.reset();
	clefDestination("notes");
});

afterEach(() => {
	delete globalThis.Pebble.invokeAction;
	delete globalThis.Pebble.enumeratePlugins;
	indexFeed.reset();
	cloudflare.clef = originalClef;
	vi.restoreAllMocks();
});

describe("notes destination copy", () => {
	it("does nothing while the Clay option is off", async () => {
		const invoke = installInvoke();
		const result = await copy({ title: "Groceries", items: ["milk"] });
		expect(result).toEqual({ ok: false, skipped: true });
		expect(invoke).not.toHaveBeenCalled();
	});

	it("sends the full text to the app's selected note destination when Clef picks notes", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		clefDestination("notes");
		const invoke = installInvoke();
		const result = await copy({ title: "Packing list", items: ["passport", "socks"] });
		expect(result.ok).toBe(true);
		expect(invoke).toHaveBeenCalledWith({
			plugin: indexFeed.PLUGIN_UUID,
			action: "create_note",
			args: { text: "Packing list:\npassport\nsocks" },
		});
	});

	it("adds each shopping item to the Shopping list when Clef picks shopping", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		clefDestination("shopping");
		const invoke = installInvoke();
		const result = await copy({ title: "Groceries", items: ["milk", "eggs"] });
		expect(result).toEqual({ ok: true, count: 2 });
		expect(invoke).toHaveBeenCalledTimes(2);
		expect(invoke).toHaveBeenNthCalledWith(1, {
			plugin: indexFeed.LIST_PLUGIN_UUID,
			action: "create_list_item",
			args: { list_name: "shopping", message: "milk", destination: "Built-in" },
		});
		expect(invoke).toHaveBeenNthCalledWith(2, {
			plugin: indexFeed.LIST_PLUGIN_UUID,
			action: "create_list_item",
			args: { list_name: "shopping", message: "eggs", destination: "Built-in" },
		});
	});

	it("uses an enumerated plugin that offers create_list_item", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		clefDestination("shopping");
		globalThis.Pebble.enumeratePlugins = vi.fn(() => [{
			uuid: "custom-list-plugin",
			name: "Lists (Index)",
			actions: [{ name: "create_list_item" }],
		}]);
		const invoke = installInvoke();
		const result = await copy({ title: "Groceries", items: ["milk"] });
		expect(result).toEqual({ ok: true, count: 1 });
		expect(invoke).toHaveBeenCalledWith({
			plugin: "custom-list-plugin",
			action: "create_list_item",
			args: { list_name: "shopping", message: "milk", destination: "Built-in" },
		});
	});

	it("does not send shopping items when no list plugin is installed", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		clefDestination("shopping");
		globalThis.Pebble.enumeratePlugins = vi.fn(() => [{
			uuid: indexFeed.PLUGIN_UUID,
			name: "Notes (Index)",
			actions: [{ name: "create_note" }],
		}]);
		const invoke = installInvoke();
		const result = await copy({ title: "Groceries", items: ["milk"] });
		expect(result).toEqual({ ok: true, count: 0 });
		expect(invoke).not.toHaveBeenCalled();
	});

	it("only adds shopping items that were not successfully sent before", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		clefDestination("shopping");
		const invoke = installInvoke();
		await copy({ id: "note-1", title: "Groceries", items: ["milk"] });
		expect(invoke).toHaveBeenCalledTimes(1);
		const result = await copy({ id: "note-1", title: "Groceries", items: ["milk", "eggs"] });
		expect(result).toEqual({ ok: true, count: 1 });
		expect(invoke).toHaveBeenCalledTimes(2);
		expect(invoke.mock.calls[1][0].args.message).toBe("eggs");
	});

	it("reuses the cached destination for the same note and title", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		clefDestination("shopping");
		const clef = cloudflare.clef;
		installInvoke();
		await copy({ id: "note-cache", title: "Groceries", items: ["milk"] });
		await copy({ id: "note-cache", title: "Groceries", items: ["milk", "eggs"] });
		expect(clef).toHaveBeenCalledTimes(1);
	});

	it("re-asks the destination when the note title changes", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		clefDestination("shopping");
		const clef = cloudflare.clef;
		installInvoke();
		await copy({ id: "note-retitle", title: "Groceries", items: ["milk"] });
		await copy({ id: "note-retitle", title: "Party supplies", items: ["cups"] });
		expect(clef).toHaveBeenCalledTimes(2);
	});

	it("does not re-add shopping items when nothing new was sent", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		clefDestination("shopping");
		const invoke = installInvoke();
		await copy({ id: "note-2", title: "Groceries", items: ["milk"] });
		expect(invoke).toHaveBeenCalledTimes(1);
		const result = await copy({ id: "note-2", title: "Groceries", items: ["milk"] });
		expect(result).toEqual({ ok: true, skipped: true });
		expect(invoke).toHaveBeenCalledTimes(1);
	});

	it("retries shopping items after a refused send", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		clefDestination("shopping");
		globalThis.Pebble.invokeAction = vi.fn(() => Promise.resolve({
			ok: false,
			code: "PLUGIN_UNAVAILABLE",
			message: "no list plugin",
		}));
		const note = { id: "note-3", title: "Shopping", items: ["eggs", "salsa"] };
		await copy(note);
		const invoke = installInvoke();
		const result = await copy(note);
		expect(result).toEqual({ ok: true, count: 2 });
		expect(invoke).toHaveBeenCalledTimes(2);
	});

	it("falls back to the shopping title when Clef fails", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		cloudflare.clef = vi.fn((state, questions, callback) => {
			callback({ message: "offline" });
		});
		const invoke = installInvoke();
		await copy({ title: "Shopping list", items: ["milk"] });
		expect(invoke).toHaveBeenCalledWith({
			plugin: indexFeed.LIST_PLUGIN_UUID,
			action: "create_list_item",
			args: { list_name: "shopping", message: "milk", destination: "Built-in" },
		});
	});

	it("falls back to notes for an unrecognised list when Clef fails", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		cloudflare.clef = vi.fn((state, questions, callback) => {
			callback({ message: "offline" });
		});
		const invoke = installInvoke();
		await copy({ title: "Packing list", items: ["passport"] });
		expect(invoke).toHaveBeenCalledWith({
			plugin: indexFeed.PLUGIN_UUID,
			action: "create_note",
			args: { text: "Packing list:\npassport" },
		});
	});

	it("sends prose notes to the selected destination without asking Clef", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		const clef = vi.fn();
		cloudflare.clef = clef;
		const invoke = installInvoke();
		await copy({ title: "Dinner", content: "Pizza", items: [] });
		expect(clef).not.toHaveBeenCalled();
		expect(invoke.mock.calls[0][0].args.text).toBe("Dinner:\nPizza");
	});

	it("skips an empty note", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		const invoke = installInvoke();
		const result = await copy({ title: "", content: "   ", items: [] });
		expect(result).toEqual({ ok: false, skipped: true });
		expect(invoke).not.toHaveBeenCalled();
	});

	it("does not throw when the plugin bridge is unavailable", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		const result = await new Promise(resolve => indexFeed.sendNote("milk", resolve));
		expect(result).toEqual({ ok: false, code: "unavailable" });
	});

	it("surfaces a refused action without throwing", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		globalThis.Pebble.invokeAction = vi.fn(() => Promise.resolve({
			ok: false,
			code: "PERMISSION_DENIED",
			message: "not allowed",
		}));
		const result = await new Promise(resolve => indexFeed.sendNote("milk", resolve));
		expect(result).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
	});

	it("surfaces a rejected action without throwing", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		globalThis.Pebble.invokeAction = vi.fn(() => Promise.reject(new Error("boom")));
		const result = await new Promise(resolve => indexFeed.sendNote("milk", resolve));
		expect(result).toEqual({ ok: false, code: "failed" });
	});
});
