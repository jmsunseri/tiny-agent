import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const watch = require("../src/pkjs/lib/watch.js");
const alarms = require("../src/pkjs/agent/tools/alarms.js");
const original = Object.assign({}, watch);

function setSettings(values) {
	localStorage.setItem("clay-settings", JSON.stringify(values));
}

beforeEach(() => {
	localStorage.clear();
	Object.assign(watch, original);
	delete globalThis.Pebble.invokeAction;
});

afterEach(() => {
	delete globalThis.Pebble.invokeAction;
	vi.restoreAllMocks();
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
		const when = new Date();
		when.setDate(when.getDate() + 1);
		when.setHours(7, 30, 0, 0);
		const result = await new Promise(resolve => alarms.setAlarm.run(
			{ time: when.toISOString(), minute: 30, name: "wake" },
			{},
			resolve
		));
		expect(sentTime).toBe(when.toISOString());
		expect(result.text).toContain("Alarm set for");
	});

	it("uses the structured minute when one is provided", async () => {
		let sent = null;
		watch.setAlarm = (time, name, callback) => {
			sent = new Date(time);
			callback({ ok: true, data: {} });
		};
		const when = new Date();
		when.setDate(when.getDate() + 1);
		when.setHours(8, 0, 0, 0);
		await new Promise(resolve => alarms.setAlarm.run(
			{ time: when.toISOString(), minute: 9 },
			{},
			resolve
		));
		expect(sent.getHours()).toBe(8);
		expect(sent.getMinutes()).toBe(9);
	});

	it("uses the top of the hour when no minute is provided", async () => {
		let sent = null;
		watch.setAlarm = (time, name, callback) => {
			sent = new Date(time);
			callback({ ok: true, data: {} });
		};
		const when = new Date();
		when.setDate(when.getDate() + 1);
		when.setHours(8, 9, 0, 0);
		await new Promise(resolve => alarms.setAlarm.run(
			{ time: when.toISOString() },
			{},
			resolve
		));
		expect(sent.getHours()).toBe(8);
		expect(sent.getMinutes()).toBe(0);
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

	it("sets a phone timer instead of a watch timer", async () => {
		setSettings({ TIMER_ON_PHONE: true });
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		const watchTimer = vi.fn();
		watch.setTimer = watchTimer;
		const result = await new Promise(resolve => alarms.setTimer.run(
			{ duration_seconds: 300, name: "pasta" },
			{},
			resolve
		));
		expect(invoke).toHaveBeenCalledWith({
			plugin: "00000000-0000-0000-0002-000000000001",
			action: "set_timer",
			args: { time_human: "5 minutes" },
		});
		expect(watchTimer).not.toHaveBeenCalled();
		expect(result.text).toBe("Timer set for 5 minutes on your phone.");
	});

	it("sets a phone alarm instead of a watch alarm", async () => {
		setSettings({ ALARM_ON_PHONE: true });
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		const watchAlarm = vi.fn();
		watch.setAlarm = watchAlarm;
		const when = new Date();
		when.setHours(7, 30, 0, 0);
		const result = await new Promise(resolve => alarms.setAlarm.run(
			{ time: when.toISOString(), minute: 30, name: "wake" },
			{},
			resolve
		));
		expect(invoke).toHaveBeenCalledWith({
			plugin: "00000000-0000-0000-0002-000000000001",
			action: "set_alarm",
			args: { time_hours: 7, time_minutes: 30, label: "wake" },
		});
		expect(watchAlarm).not.toHaveBeenCalled();
		expect(result.text).toContain("on your phone");
	});

	it("does not fall back to the watch when the phone timer fails", async () => {
		setSettings({ TIMER_ON_PHONE: true });
		globalThis.Pebble.invokeAction = vi.fn(() => Promise.resolve({
			ok: false,
			code: "unavailable",
			message: "no clock app",
		}));
		const watchTimer = vi.fn();
		watch.setTimer = watchTimer;
		const result = await new Promise(resolve => alarms.setTimer.run(
			{ duration_seconds: 60 },
			{},
			resolve
		));
		expect(result.ok).toBe(false);
		expect(watchTimer).not.toHaveBeenCalled();
	});

	it("refuses a phone alarm for a date it cannot represent", async () => {
		setSettings({ ALARM_ON_PHONE: true });
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		const watchAlarm = vi.fn();
		watch.setAlarm = watchAlarm;
		const when = new Date();
		when.setDate(when.getDate() + 2);
		when.setHours(7, 30, 0, 0);
		const result = await new Promise(resolve => alarms.setAlarm.run(
			{ time: when.toISOString(), minute: 30 },
			{},
			resolve
		));
		expect(result.ok).toBe(false);
		expect(result.error).toContain("next time");
		expect(invoke).not.toHaveBeenCalled();
		expect(watchAlarm).not.toHaveBeenCalled();
	});

	it("does not read or cancel watch timers while timers run on the phone", async () => {
		setSettings({ TIMER_ON_PHONE: true });
		const list = vi.fn();
		const cancel = vi.fn();
		watch.list = list;
		watch.cancel = cancel;
		const listed = await new Promise(resolve => alarms.getTimers.run({}, {}, resolve));
		const cancelled = await new Promise(resolve => alarms.cancelTimer.run({}, {}, resolve));
		expect(listed.text).toContain("on your phone");
		expect(cancelled.ok).toBe(false);
		expect(list).not.toHaveBeenCalled();
		expect(cancel).not.toHaveBeenCalled();
	});
});
