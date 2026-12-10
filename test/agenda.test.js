import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { require } from "./helpers.mjs";
const reminders = require("../src/pkjs/agent/tools/reminders.js");
const lib = require("../src/pkjs/lib/reminders.js");
const tools = require("../src/pkjs/agent/tools/index.js");
const replies = require("../src/pkjs/agent/replies.js");
const timeWindow = require("../src/pkjs/agent/time-window.js");

const originalAll = lib.all;

function instance(title, startMs, options) {
	const value = options || {};
	const endMs = value.endMs || startMs + 3600000;
	const properties = {
		name: { shortText: { text: title }, longText: { text: title } },
		starts_at: {
			timestamp: { value: Math.floor(startMs / 1000) },
			shortText: { text: "10:00 AM" },
		},
		ends_at: {
			timestamp: { value: Math.floor(endMs / 1000) },
			shortText: { text: "11:00 AM" },
		},
		all_day: { boolean: { value: !!value.allDay } },
		calendar: { shortText: { text: value.calendar || "Home" } },
	};
	if (value.location) {
		properties.location = { shortText: { text: value.location } };
	}
	return {
		instanceId: String(value.id || 0),
		properties,
	};
}

function envelope(instances) {
	return { pluginUuid: "calendar", instances };
}

function reminder(startMs, what) {
	return { id: what, what: what, time: new Date(startMs).toISOString() };
}

function run(args, ctx) {
	return new Promise(resolve => reminders.getAgenda.run(args || {}, ctx || {}, resolve));
}

function installBridge(instances) {
	const unsubscribe = vi.fn();
	const subscribe = vi.fn(source => {
		if (source.onData)
			source.onData(envelope(instances));
		return { unsubscribe };
	});
	globalThis.Pebble.subscribeToSource = subscribe;
	return { subscribe, unsubscribe };
}

beforeEach(() => {
	lib.all = originalAll;
	delete globalThis.Pebble.subscribeToSource;
});

afterEach(() => {
	lib.all = originalAll;
	delete globalThis.Pebble.subscribeToSource;
	vi.restoreAllMocks();
});

describe("agenda tool", () => {
	it("is the single personal-event query, with an optional type", () => {
		expect(tools.get("get_agenda")).toBe(reminders.getAgenda);
		expect(tools.find("get_reminders")).toBe(null);
		expect(tools.find("get_calendar")).toBe(null);
		expect(tools.criteria().get_agenda).toContain("reminders");
		expect(tools.criteria().get_agenda).toContain("calendar");
		const schema = tools.chatTools().find(entry => entry.name === "get_agenda");
		expect(schema.parameters.properties.type.enum).toEqual(["all", "reminders"]);
	});

	it("detects the requested source from the prompt", () => {
		expect(reminders.detectType("what's coming up tomorrow")).toBe("all");
		expect(reminders.detectType("what reminders do I have")).toBe("reminders");
		expect(reminders.detectType("just reminders tomorrow")).toBe("reminders");
		expect(reminders.detectType("what's on my calendar")).toBe("all");
		expect(reminders.detectType("any events tomorrow")).toBe("all");
		expect(reminders.detectType("reminders and events")).toBe("all");
	});

	it("treats an explicit calendar scope as all", () => {
		expect(reminders.agendaType({ type: "calendar" }, {})).toBe("all");
	});

	it("extracts focus for calendar questions and skips it for reminders", () => {
		expect(reminders.getAgenda.resolveArgs({
			prompt: "what's on my calendar tomorrow",
			timeWindow: { kind: "tomorrow" },
		})).toBe(null);
		expect(reminders.getAgenda.resolveArgs({ prompt: "what reminders do I have tomorrow" }))
			.toEqual({ args: { type: "reminders" } });
		expect(reminders.getAgenda.resolveArgs({ prompt: "where is my dentist appointment" }))
			.toBe(null);
	});

	it("fuses when the request names the calendar", async () => {
		const start = Date.now() + 3600000;
		lib.all = () => [reminder(start, "Milk")];
		installBridge([instance("Dentist", start)]);
		const result = await run({}, { prompt: "what's on my calendar tomorrow" });
		expect(result.data.type).toBe("all");
		expect(result.data.items).toHaveLength(2);
	});

	it("fuses reminders and calendar events in time order", async () => {
		const now = Date.now();
		lib.all = () => [
			reminder(now + 2 * 3600000, "Call mum"),
			reminder(now + 4 * 3600000, "Take pills"),
		];
		installBridge([
			instance("Standup", now + 3600000, { id: 1 }),
			instance("Dentist", now + 3 * 3600000, { id: 2 }),
		]);
		const result = await run({ type: "all" }, {});
		expect(result.ok).toBe(true);
		expect(result.data.items.map(item => item.title)).toEqual([
			"Standup", "Call mum", "Dentist", "Take pills",
		]);
		expect(result.text).toContain("Reminder: Call mum");
		expect(result.text.indexOf("Standup")).toBeLessThan(result.text.indexOf("Call mum"));
	});

	it("filters both sources to the resolved tomorrow window", async () => {
		const offset = -(new Date()).getTimezoneOffset();
		const window = timeWindow.build("tomorrow", null, Date.now(), offset);
		lib.all = () => [
			reminder(window.start + 9 * 3600000, "Tomorrow reminder"),
			reminder(window.end + 9 * 3600000, "Day after reminder"),
		];
		installBridge([
			instance("Tomorrow meeting", window.start + 10 * 3600000, { id: 1 }),
			instance("Day after", window.end + 10 * 3600000, { id: 2 }),
		]);
		const result = await run({ type: "all" }, { timeWindow: window });
		expect(result.data.items.map(item => item.title)).toEqual([
			"Tomorrow reminder", "Tomorrow meeting",
		]);
		expect(result.text).toContain("2 events tomorrow");
	});

	it("does not touch the calendar for a reminders-only request", async () => {
		const bridge = installBridge([]);
		lib.all = () => [reminder(Date.now() + 3600000, "Milk")];
		const result = await run({ type: "reminders" }, {});
		expect(bridge.subscribe).not.toHaveBeenCalled();
		expect(result.text).toContain("Milk");
		expect(result.data.items).toHaveLength(1);
	});

	it("keeps both a reminder and a calendar event with the same name and time", async () => {
		const start = Date.now() + 3600000;
		lib.all = () => [reminder(start, "Dentist")];
		installBridge([instance("Dentist", start)]);
		const result = await run({ type: "all" }, {});
		expect(result.data.items).toHaveLength(2);
		expect(result.text).toContain("2 events");
		expect(result.text).toContain("Reminder: Dentist");
	});

	it("keeps reminders when the calendar is refused", async () => {
		lib.all = () => [reminder(Date.now() + 3600000, "Milk")];
		globalThis.Pebble.subscribeToSource = vi.fn(source => {
			source.onError({ code: "PERMISSION_DENIED" });
			return { unsubscribe: vi.fn() };
		});
		const result = await run({ type: "all" }, {});
		expect(result.ok).toBe(true);
		expect(result.text).toContain("Milk");
		expect(result.text).not.toContain("Allow Calendar");
	});

	it("reports the calendar error when there are no reminders to show", async () => {
		lib.all = () => [];
		globalThis.Pebble.subscribeToSource = vi.fn(source => {
			source.onError({ code: "PERMISSION_DENIED" });
			return { unsubscribe: vi.fn() };
		});
		const result = await run({ type: "all" }, {});
		expect(result.ok).toBe(false);
		expect(result.code).toBe("PERMISSION_DENIED");
		expect(result.error).toContain("Allow Calendar");
	});

	it("uses the reminder empty reply when the calendar bridge is missing", async () => {
		lib.all = () => [];
		const result = await run({ type: "all" }, {});
		expect(result.ok).toBe(true);
		expect(replies.lists.noReminders).toContain(result.text);
	});

	it("reports the calendar error when the user asked about the calendar and nothing else is available", async () => {
		lib.all = () => [];
		const result = await run({ type: "all" }, { prompt: "what is on my calendar tomorrow" });
		expect(result.ok).toBe(false);
		expect(result.code).toBe("PLUGIN_UNAVAILABLE");
	});

	it("formats an all-day calendar event without a clock time", async () => {
		lib.all = () => [];
		const offset = -(new Date()).getTimezoneOffset();
		const window = timeWindow.build("tomorrow", null, Date.now(), offset);
		installBridge([
			instance("Holiday", window.start, { allDay: true }),
		]);
		const result = await run({ type: "all" }, { timeWindow: window });
		expect(result.text).toContain("Holiday all day");
		expect(result.text).not.toContain("10:00 AM");
	});

	it("omits a calendar location from the reply", async () => {
		lib.all = () => [];
		installBridge([
			instance("Museum visit", Date.now() + 3600000, {
				location: "Taipei Fine Arts Museum No. 181 Zhongshan Section 3",
			}),
		]);
		const result = await run({ type: "all" }, {});
		expect(result.text).toContain("Museum visit");
		expect(result.text).not.toContain("Taipei Fine Arts Museum");
		expect(result.text).not.toContain("No. 181");
		expect(result.text).not.toContain("Zhongshan");
	});

	it("shows a specific event's location unedited", async () => {
		lib.all = () => [];
		const start = Date.now() + 3600000;
		installBridge([
			instance("Dentist", start, {
				location: "Taipei Fine Arts Museum No. 181 Zhongshan Section 3",
			}),
			instance("Lunch", start + 3600000, { id: 1, location: "123 Main St" }),
		]);
		const result = await run({ type: "all" }, {
			resolvedFacts: { reference: "dentist appointment" },
		});
		expect(result.data.items).toHaveLength(1);
		expect(result.text).toContain("@ Taipei Fine Arts Museum No. 181 Zhongshan Section 3");
		expect(result.text).not.toContain("123 Main St");
	});

	it("answers a named weekday from that day's events only", async () => {
		lib.all = () => [];
		const offset = -new Date().getTimezoneOffset();
		const window = timeWindow.build("none", null, Date.now(), offset, "sunday");
		installBridge([
			instance("Standup", window.start - 86400000, { id: 1 }),
			instance("Family lunch", window.start + 11 * 3600000, { id: 2 }),
			instance("Dentist", window.start + 2 * 86400000, { id: 3 }),
		]);
		const result = await run({ type: "all" }, {
			timeWindow: window,
			resolvedFacts: { reference: "Sunday" },
			ask: () => {
				throw new Error("no picker for a weekday list");
			},
		});
		expect(result.text).toContain("Family lunch");
		expect(result.text).not.toContain("Standup");
		expect(result.text).not.toContain("Dentist");
		expect(result.text).not.toContain("Which event?");
	});

	it("answers the window's list when the focus matches nothing", async () => {
		lib.all = () => [];
		const start = Date.now() + 3600000;
		installBridge([
			instance("Standup", start, { id: 1 }),
			instance("Brunch", start + 3600000, { id: 2 }),
		]);
		const result = await run({ type: "all" }, {
			resolvedFacts: { reference: "Sunday" },
			ask: () => {
				throw new Error("a focus that matches nothing must not open a picker");
			},
		});
		expect(result.text).toContain("2 events");
		expect(result.text).toContain("Standup");
		expect(result.text).toContain("Brunch");
		expect(result.data.items).toHaveLength(2);
	});

	it("asks which event when the focus matches more than one", async () => {
		lib.all = () => [];
		const start = Date.now() + 3600000;
		installBridge([
			instance("Dentist", start, { id: 1, location: "Museum" }),
			instance("Dentist checkup", start + 3600000, { id: 2, location: "Clinic" }),
		]);
		const ctx = {
			resolvedFacts: { reference: "dentist" },
			ask: (dialog, callback) => {
				expect(dialog.title).toBe("Which event?");
				expect(dialog.options.length).toBe(2);
				callback({ key: "1" });
			},
		};
		const result = await run({ type: "all" }, ctx);
		expect(result.text).toContain("@ Clinic");
		expect(result.text).not.toContain("Museum");
	});

	it("asks in text when no watch dialog is available", async () => {
		lib.all = () => [];
		const start = Date.now() + 3600000;
		installBridge([
			instance("Dentist", start, { id: 1 }),
			instance("Dentist checkup", start + 3600000, { id: 2 }),
		]);
		const result = await run({ type: "all" }, {
			resolvedFacts: { reference: "dentist" },
		});
		expect(result.text).toContain("Which event?");
		expect(result.text).toContain("Dentist");
		expect(result.data.items).toEqual([]);
	});

	it("matches an event name in several languages", async () => {
		lib.all = () => [];
		const start = Date.now() + 3600000;
		const cases = [
			{ title: "Dentista", focus: "cita con el dentista", location: "Museo de Arte" },
			{ title: "Dentiste", focus: "rendez-vous chez le dentiste", location: "Musée d'Art" },
			{ title: "Zahnarzt", focus: "Termin beim Zahnarzt", location: "Kunstmuseum" },
			{ title: "歯医者", focus: "歯医者の予約", location: "美術館" },
			{ title: "牙医", focus: "牙医预约", location: "美术馆" },
		];
		for (const item of cases) {
			installBridge([instance(item.title, start, { location: item.location })]);
			const result = await run({ type: "all", focus: item.focus }, {});
			expect(result.text, item.focus).toContain("@ " + item.location);
		}
	});

	it("separates multiple events with a bullet", async () => {
		lib.all = () => [];
		const now = Date.now();
		installBridge([
			instance("Dentist", now + 3600000, { id: 1, location: "The Palace Museum" }),
			instance("Lunch", now + 7200000, { id: 2, location: "123 Main St" }),
		]);
		const result = await run({ type: "all" }, {});
		expect(result.text).toContain(" • ");
		expect(result.text).not.toContain("The Palace Museum");
		expect(result.text).not.toContain("123 Main St");
	});

	it("returns one item for a next question and at most four for a window", async () => {
		lib.all = () => [];
		const now = Date.now();
		installBridge([
			instance("First", now + 3600000, { id: 1 }),
			instance("Second", now + 7200000, { id: 2 }),
		]);
		const next = await run({ type: "all" }, {
			timeWindow: { kind: "next", start: now, end: now + 30 * 86400000 },
		});
		expect(next.data.items).toHaveLength(1);

		lib.all = () => [1, 2, 3, 4, 5].map(index =>
			reminder(now + index * 3600000, "Reminder " + index));
		const many = await run({ type: "reminders" }, {});
		expect(many.data.items).toHaveLength(4);
	});

	it("skips the calendar when the window is beyond its horizon", async () => {
		const bridge = installBridge([]);
		const now = Date.now();
		await run({ type: "all" }, {
			timeWindow: { kind: "next", start: now + 30 * 86400000, end: now + 60 * 86400000 },
		});
		expect(bridge.subscribe).not.toHaveBeenCalled();
	});
});
