import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { require, setClaySettings } from "./helpers.mjs";
const lib = require("../src/pkjs/lib/reminders.js");
const reminders = require("../src/pkjs/agent/tools/reminders.js");
const replies = require("../src/pkjs/agent/replies.js");
const tools = require("../src/pkjs/agent/tools/index.js");
const original = Object.assign({}, lib);

function setSettings(values) {
	setClaySettings(values);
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

	// Regression: "create a reminder at eleven am" landed at 11:11 because the
	// extracted datetime echoes the hour into the minute. The structured
	// minute (0 for an hour-only time) is authoritative, as for alarms.
	it("puts an hour-only reminder on the hour, not at 11:11", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 3, 7, 0, 0));
		let added = null;
		lib.add = (what, when) => {
			added = { what, when };
			return "id";
		};
		const when = new Date(2026, 11, 3, 11, 11, 0).toISOString();
		const result = await new Promise(resolve => reminders.setReminder.run(
			{ what: "call mum", when, minute: 0 },
			{},
			resolve
		));
		const target = new Date(added.when);
		expect(result.ok).toBe(true);
		expect(target.getDate()).toBe(3);
		expect(target.getHours()).toBe(11);
		expect(target.getMinutes()).toBe(0);
		expect(target.getSeconds()).toBe(0);
		expect(result.text).toContain("11:00 AM");
	});

	it("uses the top of the hour when no minute is provided", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 3, 7, 0, 0));
		let added = null;
		lib.add = (what, when) => {
			added = { what, when };
			return "id";
		};
		const when = new Date(2026, 11, 3, 11, 11, 0).toISOString();
		await new Promise(resolve => reminders.setReminder.run(
			{ what: "call mum", when },
			{},
			resolve
		));
		const target = new Date(added.when);
		expect(target.getHours()).toBe(11);
		expect(target.getMinutes()).toBe(0);
	});

	it("keeps an explicitly spoken 11:11", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 3, 7, 0, 0));
		let added = null;
		lib.add = (what, when) => {
			added = { what, when };
			return "id";
		};
		const when = new Date(2026, 11, 3, 11, 0, 0).toISOString();
		const result = await new Promise(resolve => reminders.setReminder.run(
			{ what: "call mum", when, minute: 11 },
			{},
			resolve
		));
		const target = new Date(added.when);
		expect(result.ok).toBe(true);
		expect(target.getHours()).toBe(11);
		expect(target.getMinutes()).toBe(11);
		expect(result.text).toContain("11:11 AM");
	});

	it("rolls an hour-only time past now to tomorrow after applying the minute", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 3, 11, 5, 0));
		let added = null;
		lib.add = (what, when) => {
			added = { what, when };
			return "id";
		};
		const when = new Date(2026, 11, 3, 11, 11, 0).toISOString();
		await new Promise(resolve => reminders.setReminder.run(
			{ what: "call mum", when, minute: 0 },
			{},
			resolve
		));
		const target = new Date(added.when);
		expect(target.getDate()).toBe(4);
		expect(target.getHours()).toBe(11);
		expect(target.getMinutes()).toBe(0);
	});

	it("ignores the minute for a relative reminder", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 3, 7, 0, 0));
		let added = null;
		lib.add = (what, when) => {
			added = { what, when };
			return "id";
		};
		const result = await new Promise(resolve => reminders.setReminder.run(
			{ what: "call mum", in_seconds: 600, minute: 37 },
			{},
			resolve
		));
		const target = new Date(added.when);
		expect(result.ok).toBe(true);
		expect(target.getHours()).toBe(7);
		expect(target.getMinutes()).toBe(10);
	});

	// The extractor guesses in_seconds for clock times too (10800 for
	// "eleven am" from 7:32). Mode=clock must ignore it and use `when`.
	it("ignores a guessed duration for a clock reminder", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 3, 7, 0, 0));
		let added = null;
		lib.add = (what, when) => {
			added = { what, when };
			return "id";
		};
		const when = new Date(2026, 11, 3, 11, 0, 0).toISOString();
		const result = await new Promise(resolve => reminders.setReminder.run(
			{ what: "call mum", when, minute: 0, in_seconds: 10800, mode: "clock" },
			{},
			resolve
		));
		const target = new Date(added.when);
		expect(result.ok).toBe(true);
		expect(target.getHours()).toBe(11);
		expect(target.getMinutes()).toBe(0);
	});

	// And the guessed `when` (roughly now) must not override a duration.
	it("ignores a guessed clock time for a duration reminder", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 3, 7, 0, 0));
		let added = null;
		lib.add = (what, when) => {
			added = { what, when };
			return "id";
		};
		const when = new Date(2026, 11, 4, 11, 0, 0).toISOString();
		const result = await new Promise(resolve => reminders.setReminder.run(
			{ what: "call mum", when, in_seconds: 600, mode: "duration" },
			{},
			resolve
		));
		const target = new Date(added.when);
		expect(result.ok).toBe(true);
		expect(target.getDate()).toBe(3);
		expect(target.getHours()).toBe(7);
		expect(target.getMinutes()).toBe(10);
	});

	// "tomorrow at 9" guessed Dec 10 in the datetime; the structured window
	// names Dec 20 and is authoritative for the date.
	it("puts a tomorrow reminder on tomorrow, not on the guessed date", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 19, 7, 39, 0));
		let added = null;
		lib.add = (what, when) => {
			added = { what, when };
			return "id";
		};
		const when = new Date(2026, 11, 10, 9, 0, 0).toISOString();
		const result = await new Promise(resolve => reminders.setReminder.run(
			{ what: "call mum", when, minute: 0, mode: "clock", window: "tomorrow" },
			{},
			resolve
		));
		const target = new Date(added.when);
		expect(result.ok).toBe(true);
		expect(target.getDate()).toBe(20);
		expect(target.getHours()).toBe(9);
		expect(target.getMinutes()).toBe(0);
		expect(result.text).toContain("December 20");
	});

	it("puts a weekday reminder on the coming weekday", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 19, 7, 39, 0)); // Saturday
		let added = null;
		lib.add = (what, when) => {
			added = { what, when };
			return "id";
		};
		const when = new Date(2026, 11, 19, 9, 0, 0).toISOString();
		await new Promise(resolve => reminders.setReminder.run(
			{ what: "call mum", when, minute: 0, mode: "clock", window: "this_week", weekday: "friday" },
			{},
			resolve
		));
		const target = new Date(added.when);
		expect(target.getDate()).toBe(25);
		expect(target.getHours()).toBe(9);
	});

	it("uses the resolved time window for the date when extraction has none", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 19, 7, 39, 0));
		let added = null;
		lib.add = (what, when) => {
			added = { what, when };
			return "id";
		};
		const when = new Date(2026, 11, 10, 9, 0, 0).toISOString();
		const ctx = { timeWindow: { kind: "tomorrow", start: new Date(2026, 11, 20).getTime() } };
		await new Promise(resolve => reminders.setReminder.run(
			{ what: "call mum", when, minute: 0, mode: "clock" },
			ctx,
			resolve
		));
		expect(new Date(added.when).getDate()).toBe(20);
	});

	it("offers the mode and structured minute to the chat model without requiring them", async () => {
		const schema = tools.chatTools().find(tool => tool.name === "set_reminder");
		expect(schema.parameters.properties.mode.enum).toEqual(["duration", "clock"]);
		expect(schema.parameters.properties.minute.type).toBe("number");
		expect(schema.parameters.required).not.toContain("mode");
		expect(schema.parameters.required).not.toContain("minute");
	});

	it("asks for a time when neither form is provided", async () => {
		const result = await new Promise(resolve => reminders.setReminder.run({ what: "answer the phone" }, {}, resolve));
		expect(result.ok).toBe(false);
		expect(result.error).toBe("When should I remind you?");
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
});
