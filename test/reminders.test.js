import { beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const lib = require("../src/pkjs/lib/reminders.js");
const watch = require("../src/pkjs/lib/watch.js");
const reminders = require("../src/pkjs/agent/tools/reminders.js");
const originalLib = Object.assign({}, lib);
const originalWatch = Object.assign({}, watch);

beforeEach(() => {
	localStorage.clear();
	Object.assign(lib, originalLib);
	Object.assign(watch, originalWatch);
});

describe("reminder tools", () => {
	it("stores a reminder on the phone and schedules a watch wakeup", async () => {
		let added = null;
		let scheduled = null;
		let watchId = null;
		lib.add = (what, when) => {
			added = { what, when };
			return { id: "r1", what, when, watchId: null };
		};
		lib.setWatchId = (id, value) => {
			watchId = value;
			return true;
		};
		watch.setReminder = (time, name, callback) => {
			scheduled = { time, name };
			callback({ ok: true, data: { id: "w1" } });
		};
		const when = new Date(Date.now() + 7200000).toISOString();
		const result = await new Promise(resolve => reminders.setReminder.run({ what: "milk", when }, {}, resolve));
		expect(added.what).toBe("milk");
		expect(scheduled).toEqual({ time: when, name: "milk" });
		expect(watchId).toBe("w1");
		expect(result.ok).toBe(true);
		expect(result.text).toContain("Reminder set: milk");
	});

	it("warns when the watch is not connected", async () => {
		lib.add = () => ({ id: "r1", what: "milk", when: "", watchId: null });
		watch.setReminder = (time, name, callback) => callback({ ok: false, error: "The watch is not connected." });
		const when = new Date(Date.now() + 7200000).toISOString();
		const result = await new Promise(resolve => reminders.setReminder.run({ what: "milk", when }, {}, resolve));
		expect(result.ok).toBe(true);
		expect(result.text).toContain("saved on this phone");
	});

	it("lists reminders", async () => {
		lib.all = () => [{ id: "1", what: "milk", time: new Date(Date.now() + 3600000).toISOString() }];
		const result = await new Promise(resolve => reminders.getReminders.run({}, {}, resolve));
		expect(result.ok).toBe(true);
		expect(result.text).toContain("1 reminder");
	});

	it("deletes the most recent reminder and cancels its wakeup", async () => {
		let removed = null;
		let cancelled = null;
		lib.last = () => ({ id: "r1", what: "milk", watchId: "w1" });
		lib.remove = id => {
			removed = id;
			return true;
		};
		watch.cancel = (kind, target, callback) => {
			cancelled = { kind, target };
			callback({ ok: true });
		};
		const result = await new Promise(resolve => reminders.deleteReminder.run({}, {}, resolve));
		expect(removed).toBe("r1");
		expect(cancelled).toEqual({ kind: "reminder", target: "w1" });
		expect(result.text).toBe("Reminder deleted.");
	});

	it("reports an empty list", async () => {
		lib.all = () => [];
		const result = await new Promise(resolve => reminders.getReminders.run({}, {}, resolve));
		expect(result.text).toBe("You have no reminders.");
	});
});
