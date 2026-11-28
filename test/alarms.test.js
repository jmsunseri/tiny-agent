import { beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const watch = require("../src/pkjs/lib/watch.js");
const alarms = require("../src/pkjs/agent/tools/alarms.js");
const original = Object.assign({}, watch);

beforeEach(() => {
	localStorage.clear();
	Object.assign(watch, original);
});

describe("timer and alarm tools", () => {
	it("sets a named timer", async () => {
		watch.setTimer = (seconds, name, callback) => callback({ ok: true, data: {} });
		const result = await new Promise(resolve => alarms.setTimer.run({ duration_seconds: 300, name: "pasta" }, {}, resolve));
		expect(result.ok).toBe(true);
		expect(result.text).toBe("Timer set for 5 minutes.");
	});

	it("asks for a duration when it is missing", async () => {
		const result = await new Promise(resolve => alarms.setTimer.run({}, {}, resolve));
		expect(result.ok).toBe(false);
		expect(result.error).toBe("How long should the timer be?");
	});

	it("reports a watch failure", async () => {
		watch.setTimer = (seconds, name, callback) => callback({ ok: false, error: "Too many timers." });
		const result = await new Promise(resolve => alarms.setTimer.run({ duration_seconds: 60 }, {}, resolve));
		expect(result.ok).toBe(false);
		expect(result.error).toBe("Too many timers.");
	});

	it("sets an alarm for a future time", async () => {
		let sentTime = null;
		watch.setAlarm = (time, name, callback) => {
			sentTime = time;
			callback({ ok: true, data: {} });
		};
		const when = new Date(Date.now() + 3600000).toISOString();
		const result = await new Promise(resolve => alarms.setAlarm.run({ time: when, name: "wake" }, {}, resolve));
		expect(sentTime).toBe(when);
		expect(result.text).toContain("Alarm set for");
	});

	it("lists running timers", async () => {
		watch.list = (kind, callback) => callback({ ok: true, data: [
			{ name: "pasta", secondsLeft: 65 },
			{ name: "", secondsLeft: 10 },
		] });
		const result = await new Promise(resolve => alarms.getTimers.run({}, {}, resolve));
		expect(result.text).toBe("Timers: pasta: 1m 05s, 10s.");
	});

	it("cancels the most recent timer by default", async () => {
		let target = null;
		watch.cancel = (kind, value, callback) => {
			target = value;
			callback({ ok: true, data: { id: "t1" } });
		};
		const result = await new Promise(resolve => alarms.cancelTimer.run({}, {}, resolve));
		expect(target).toBe("last");
		expect(result.text).toBe("Timer cancelled.");
	});
});
