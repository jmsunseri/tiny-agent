import { beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const lib = require("../src/pkjs/lib/reminders.js");
const reminders = require("../src/pkjs/agent/tools/reminders.js");
const original = Object.assign({}, lib);

beforeEach(() => {
	localStorage.clear();
	Object.assign(lib, original);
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
		expect(result.text).toBe("Reminder deleted.");
	});

	it("reports an empty list", async () => {
		lib.all = () => [];
		const result = await new Promise(resolve => reminders.getReminders.run({}, {}, resolve));
		expect(result.text).toBe("You have no reminders.");
	});
});
