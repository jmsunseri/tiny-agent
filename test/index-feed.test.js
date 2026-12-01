import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const indexFeed = require("../src/pkjs/lib/index-feed.js");

function setSettings(values) {
	localStorage.setItem("clay-settings", JSON.stringify(values));
}

beforeEach(() => {
	localStorage.clear();
	delete globalThis.Pebble.invokeAction;
});

afterEach(() => {
	delete globalThis.Pebble.invokeAction;
	vi.restoreAllMocks();
});

describe("Index feed note copy", () => {
	it("does nothing while the Clay option is off", async () => {
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		const result = await new Promise(resolve => indexFeed.send("milk", resolve));
		expect(result).toEqual({ ok: false, skipped: true });
		expect(invoke).not.toHaveBeenCalled();
	});

	it("copies a structured note as create_note", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		const invoke = vi.fn(() => Promise.resolve({ ok: true, text: "Saved" }));
		globalThis.Pebble.invokeAction = invoke;
		const result = await new Promise(resolve => indexFeed.send({
			title: "Groceries",
			content: "",
			items: ["milk", "eggs"],
		}, resolve));
		expect(result.ok).toBe(true);
		expect(invoke).toHaveBeenCalledWith({
			plugin: indexFeed.PLUGIN_UUID,
			action: "create_note",
			args: { text: "Groceries:\nmilk\neggs", destination: "Index Notes" },
		});
	});

	it("skips an empty note", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		const result = await new Promise(resolve => indexFeed.send("   ", resolve));
		expect(result).toEqual({ ok: false, skipped: true });
		expect(invoke).not.toHaveBeenCalled();
	});

	it("does not throw when the plugin bridge is unavailable", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		const result = await new Promise(resolve => indexFeed.send("milk", resolve));
		expect(result).toEqual({ ok: false, code: "unavailable" });
	});

	it("surfaces a refused action without throwing", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		globalThis.Pebble.invokeAction = vi.fn(() => Promise.resolve({
			ok: false,
			code: "PERMISSION_DENIED",
			message: "not allowed",
		}));
		const result = await new Promise(resolve => indexFeed.send("milk", resolve));
		expect(result).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
	});

	it("surfaces a rejected action without throwing", async () => {
		setSettings({ SEND_INDEX_NOTES: true });
		globalThis.Pebble.invokeAction = vi.fn(() => Promise.reject(new Error("boom")));
		const result = await new Promise(resolve => indexFeed.send("milk", resolve));
		expect(result).toEqual({ ok: false, code: "failed" });
	});
});
