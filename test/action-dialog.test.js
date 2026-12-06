import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const actionDialog = require("../src/pkjs/lib/action-dialog.js");

function answer(payload) {
	const handlers = (Pebble.listeners && Pebble.listeners.appmessage) || [];
	for (const handler of handlers)
		handler({ payload });
}

function sentAction() {
	return JSON.parse(Pebble.sent[Pebble.sent.length - 1].Action);
}

function ask(action) {
	return new Promise(resolve => actionDialog.ask(action, resolve));
}

beforeEach(() => {
	actionDialog.reset();
	Pebble.sent.length = 0;
	delete globalThis.__pebbleSend;
});

afterEach(() => {
	actionDialog.reset();
	delete globalThis.__pebbleSend;
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("action dialog", () => {
	it("sends one action and resolves with the chosen key", async () => {
		const pending = ask({
			title: "Delete note?",
			body: "Groceries (2 items)",
			options: [
				{ key: "cancel", label: "Keep" },
				{ key: "confirm", label: "Delete" },
			],
		});
		const payload = sentAction();
		expect(payload.title).toBe("Delete note?");
		expect(payload.body).toBe("Groceries (2 items)");
		expect(payload.options).toEqual([
			{ key: "cancel", label: "Keep" },
			{ key: "confirm", label: "Delete" },
		]);
		expect(payload.selected).toBe(0);
		answer({ ActionResult: JSON.stringify({ id: payload.id, key: "confirm" }) });
		expect(await pending).toEqual({ key: "confirm" });
	});

	it("keeps deliberate line breaks in the body", async () => {
		const pending = ask({
			title: "Delete?",
			body: "Groceries\n2 items",
			options: [{ key: "confirm", label: "Delete" }],
		});
		expect(sentAction().body).toBe("Groceries\n2 items");
		answer({ ActionResult: JSON.stringify({ id: sentAction().id, key: "confirm" }) });
		await pending;
	});

	it("carries a requested default selection", async () => {
		ask({
			title: "Which note?",
			options: [{ key: "a", label: "One" }, { key: "b", label: "Two" }],
			selected: 1,
		});
		expect(sentAction().selected).toBe(1);
	});

	it("bounds the payload to what the watch can show", async () => {
		const options = [];
		for (let i = 0; i < 10; i++)
			options.push({ key: "ta-note-" + i.toString(36) + "-abcdef", label: "note " + i + " ".padEnd(12, "z") });
		ask({
			title: "A title that is far too long for a watch dialog and keeps going",
			body: "x".repeat(200),
			options,
		});
		const payload = sentAction();
		expect(payload.options).toHaveLength(8);
		expect(payload.title.length).toBeLessThanOrEqual(40);
		expect(payload.body.length).toBeLessThanOrEqual(80);
		expect(payload.title.endsWith("...")).toBe(true);
		expect(JSON.stringify(payload).length).toBeLessThan(900);
	});

	it("ignores an answer for a dialog it does not know", async () => {
		const pending = ask({
			title: "Delete note?",
			options: [{ key: "confirm", label: "Delete" }],
		});
		answer({ ActionResult: JSON.stringify({ id: "ask-nope", key: "confirm" }) });
		expect(actionDialog.waitingCount()).toBe(1);
		answer({ ActionResult: JSON.stringify({ id: sentAction().id, key: "confirm" }) });
		expect(await pending).toEqual({ key: "confirm" });
		expect(actionDialog.waitingCount()).toBe(0);
	});

	it("answers only once when the watch sends the same choice twice", async () => {
		const keys = [];
		actionDialog.ask({
			title: "Delete note?",
			options: [{ key: "confirm", label: "Delete" }],
		}, choice => keys.push(choice.key));
		const id = sentAction().id;
		answer({ ActionResult: JSON.stringify({ id, key: "confirm" }) });
		answer({ ActionResult: JSON.stringify({ id, key: "cancel" }) });
		expect(keys).toEqual(["confirm"]);
	});

	it("reports unavailable when the watch cannot be reached", async () => {
		globalThis.__pebbleSend = function(payload, success, failure) {
			failure();
		};
		expect(await ask({
			title: "Delete note?",
			options: [{ key: "confirm", label: "Delete" }],
		})).toEqual({ key: "unavailable" });
		expect(actionDialog.waitingCount()).toBe(0);
	});

	it("refuses to send a dialog with nothing to show", async () => {
		expect(await ask({ title: "Which note?", options: [] }))
			.toEqual({ key: "unavailable" });
		expect(Pebble.sent).toHaveLength(0);
	});

	it("expires an unanswered dialog", async () => {
		vi.useFakeTimers();
		let choice = null;
		actionDialog.ask({
			title: "Delete note?",
			options: [{ key: "confirm", label: "Delete" }],
		}, result => {
			choice = result.key;
		});
		const id = sentAction().id;
		Pebble.sent.length = 0;
		expect(choice).toBe(null);
		vi.advanceTimersByTime(actionDialog.TIMEOUT_MS);
		expect(choice).toBe("timeout");
		expect(actionDialog.waitingCount()).toBe(0);
		// The watch has no expiry of its own, so it is told to close the dialog.
		const close = Pebble.sent[Pebble.sent.length - 1];
		expect(Object.keys(close)).toEqual(["ActionResult"]);
		expect(JSON.parse(close.ActionResult)).toEqual({ id, key: "timeout" });
	});
});
