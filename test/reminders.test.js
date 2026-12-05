import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const lib = require("../src/pkjs/lib/reminders.js");
const reminders = require("../src/pkjs/agent/tools/reminders.js");
const replies = require("../src/pkjs/agent/replies.js");
const original = Object.assign({}, lib);

function setSettings(values) {
	localStorage.setItem("clay-settings", JSON.stringify(values));
}

beforeEach(() => {
	localStorage.clear();
	Object.assign(lib, original);
	delete globalThis.Pebble.invokeAction;
});

afterEach(() => {
	delete globalThis.Pebble.invokeAction;
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("reminder tools", () => {
	it("adds a timeline reminder", async () => {
		let added = null;
		lib.add = (what, when) => {
			added = { what, when };
			return "id";
		};
		const when = new Date(Date.now() + 7200000).toISOString();
		const result = await new Promise(resolve => reminders.setReminder.run({ what: "milk", when }, {}, resolve));
		expect(added.what).toBe("milk");
		expect(result.ok).toBe(true);
		expect(result.text).toContain("Reminder set: milk");
	});

	it("mirrors a reminder to the configured reminder destination", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 3, 10, 0));
		setSettings({ SEND_INDEX_REMINDERS: true });
		lib.add = () => "id";
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		const when = new Date(2026, 11, 3, 15, 0).toISOString();
		const result = await new Promise(resolve => reminders.setReminder.run(
			{ what: "call mum", when },
			{},
			resolve
		));
		expect(result.ok).toBe(true);
		expect(invoke).toHaveBeenCalledWith({
			plugin: "00000000-0000-0000-0002-000000000004",
			action: "create_reminder",
			args: {
				message: "call mum",
				date_time_human: "December 3, 2026 at 3:00 PM",
			},
		});
	});

	it("does not mirror a reminder when the option is off", async () => {
		lib.add = () => "id";
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		const when = new Date(Date.now() + 7200000).toISOString();
		await new Promise(resolve => reminders.setReminder.run({ what: "milk", when }, {}, resolve));
		expect(invoke).not.toHaveBeenCalled();
	});

	it("uses a relative duration in seconds", async () => {
		let added = null;
		lib.add = (what, when) => {
			added = { what, when };
			return "id";
		};
		const before = Date.now();
		const result = await new Promise(resolve => reminders.setReminder.run({ what: "answer the phone", in_seconds: 600 }, {}, resolve));
		const target = new Date(added.when).getTime();
		expect(result.ok).toBe(true);
		expect(target).toBeGreaterThanOrEqual(before + 599000);
		expect(target).toBeLessThanOrEqual(before + 602000);
	});

	it("parses a relative phrase from the prompt", async () => {
		let added = null;
		lib.add = (what, when) => {
			added = { what, when };
			return "id";
		};
		const before = Date.now();
		const result = await new Promise(resolve => reminders.setReminder.run(
			{ what: "answer the phone" },
			{ prompt: "Set a reminder for ten minutes from now to answer the phone." },
			resolve
		));
		const target = new Date(added.when).getTime();
		expect(result.ok).toBe(true);
		expect(target).toBeGreaterThanOrEqual(before + 599000);
		expect(target).toBeLessThanOrEqual(before + 602000);
	});

	it("asks for a time when neither form is provided", async () => {
		const result = await new Promise(resolve => reminders.setReminder.run({ what: "answer the phone" }, {}, resolve));
		expect(result.ok).toBe(false);
		expect(result.error).toBe("When should I remind you?");
	});

	it("lists reminders", async () => {
		lib.all = () => [{ id: "1", what: "milk", time: new Date(Date.now() + 3600000).toISOString() }];
		const result = await new Promise(resolve => reminders.getReminders.run({}, {}, resolve));
		expect(result.ok).toBe(true);
		expect(result.text).toContain("1 reminder");
	});

	it("deletes the most recent reminder by default", async () => {
		let removed = null;
		lib.last = () => ({ id: "r1", what: "milk" });
		lib.remove = id => {
			removed = id;
			return true;
		};
		const result = await new Promise(resolve => reminders.deleteReminder.run({}, {}, resolve));
		expect(removed).toBe("r1");
		expect(replies.lists.deleted).toContain(result.text);
	});

	it("reports an empty list", async () => {
		lib.all = () => [];
		const result = await new Promise(resolve => reminders.getReminders.run({}, {}, resolve));
		expect(replies.lists.noReminders).toContain(result.text);
	});
});
