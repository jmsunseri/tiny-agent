import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { require, setClaySettings } from "./helpers.mjs";
const watch = require("../src/pkjs/lib/watch.js");
const alarms = require("../src/pkjs/agent/tools/alarms.js");
const tools = require("../src/pkjs/agent/tools/index.js");
const original = Object.assign({}, watch);

function setSettings(values) {
	setClaySettings(values);
}

beforeEach(() => {
	localStorage.clear();
	Object.assign(watch, original);
	delete globalThis.Pebble.invokeAction;
});

afterEach(() => {
	delete globalThis.Pebble.invokeAction;
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("timer and alarm tools", () => {
	it("offers the timer mode enum to the chat model", () => {
		const schema = tools.chatTools().find(tool => tool.name === "set_timer");
		expect(schema.parameters.properties.mode.enum).toEqual(["duration", "clock"]);
	});

	it("offers a watch-or-phone destination on timers and alarms", () => {
		const timer = tools.chatTools().find(tool => tool.name === "set_timer");
		const alarm = tools.chatTools().find(tool => tool.name === "set_alarm");
		expect(timer.parameters.properties.destination.enum).toEqual(["watch", "phone"]);
		expect(alarm.parameters.properties.destination.enum).toEqual(["watch", "phone"]);
		expect(timer.parameters.required).not.toContain("destination");
		expect(alarm.parameters.required).not.toContain("destination");
	});

	it("sets a named timer", async () => {
		watch.set = (kind, target, title, sub, callback) => callback({ ok: true, data: {} });
		const result = await new Promise(resolve => alarms.setTimer.run({ duration_seconds: 300, name: "pasta" }, {}, resolve));
		expect(result.ok).toBe(true);
		expect(result.text).toBe("Timer set for 5 minutes.");
	});

	it("computes a timer until a clock time and subtracts the scheduling delay", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 3, 7, 0, 0));
		let sent = null;
		watch.set = (kind, target, title, sub, callback) => {
			sent = { seconds: Math.round((target - Date.now()) / 1000), name: title, sub: sub };
			callback({ ok: true, data: {} });
		};
		const ends = new Date(2026, 11, 3, 8, 0, 0).toISOString();
		const result = await new Promise(resolve => alarms.setTimer.run({ ends_at: ends }, {}, resolve));
		expect(sent.seconds).toBe(3600);
		expect(result.text).toBe("Timer set for 59 minutes 58 seconds.");
		expect(result.data.ends_at).toBe(ends);
	});

	it("rolls a past clock time to tomorrow", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 3, 9, 0, 0));
		let sent = null;
		watch.set = (kind, target, title, sub, callback) => {
			sent = { seconds: Math.round((target - Date.now()) / 1000), sub: sub };
			callback({ ok: true, data: {} });
		};
		const ends = new Date(2026, 11, 3, 8, 0, 0).toISOString();
		await new Promise(resolve => alarms.setTimer.run({ ends_at: ends }, {}, resolve));
		expect(sent.seconds).toBe(82800);
	});

	it("uses the structured minute for a clock timer", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 3, 7, 0, 0));
		let sent = null;
		watch.set = (kind, target, title, sub, callback) => {
			sent = { seconds: Math.round((target - Date.now()) / 1000), sub: sub };
			callback({ ok: true, data: {} });
		};
		const ends = new Date(2026, 11, 3, 8, 0, 0).toISOString();
		await new Promise(resolve => alarms.setTimer.run(
			{ ends_at: ends, minute: 9 },
			{},
			resolve
		));
		expect(sent.seconds).toBe(4140);
	});

	it("uses the top of the hour when a clock timer has no minute", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 3, 7, 0, 0));
		let sent = null;
		watch.set = (kind, target, title, sub, callback) => {
			sent = { seconds: Math.round((target - Date.now()) / 1000), sub: sub };
			callback({ ok: true, data: {} });
		};
		const ends = new Date(2026, 11, 3, 8, 9, 0).toISOString();
		await new Promise(resolve => alarms.setTimer.run({ ends_at: ends }, {}, resolve));
		expect(sent.seconds).toBe(3600);
	});

	it("does not subtract the scheduling delay from an explicit duration", async () => {
		let sent = null;
		watch.set = (kind, target, title, sub, callback) => {
			sent = { seconds: Math.round((target - Date.now()) / 1000), sub: sub };
			callback({ ok: true, data: {} });
		};
		await new Promise(resolve => alarms.setTimer.run({ duration_seconds: 600 }, {}, resolve));
		expect(sent.seconds).toBe(600);
	});

	it("uses the clock path when mode=clock even if a duration is also present", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 3, 7, 0, 0));
		let sent = null;
		watch.set = (kind, target, title, sub, callback) => {
			sent = { seconds: Math.round((target - Date.now()) / 1000), sub: sub };
			callback({ ok: true, data: {} });
		};
		const ends = new Date(2026, 11, 3, 8, 0, 0).toISOString();
		await new Promise(resolve => alarms.setTimer.run(
			{ mode: "clock", ends_at: ends, duration_seconds: 600 },
			{},
			resolve
		));
		expect(sent.seconds).toBe(3600);
	});

	it("uses the duration path when mode=duration even if a clock time is also present", async () => {
		let sent = null;
		watch.set = (kind, target, title, sub, callback) => {
			sent = { seconds: Math.round((target - Date.now()) / 1000), sub: sub };
			callback({ ok: true, data: {} });
		};
		const ends = new Date(Date.now() + 3600000).toISOString();
		await new Promise(resolve => alarms.setTimer.run(
			{ mode: "duration", ends_at: ends, duration_seconds: 600 },
			{},
			resolve
		));
		expect(sent.seconds).toBe(600);
	});

	it("asks for a duration when it is missing", async () => {
		const result = await new Promise(resolve => alarms.setTimer.run({}, {}, resolve));
		expect(result.ok).toBe(false);
		expect(result.error).toBe("How long should the timer be?");
	});

	it("reports a watch failure", async () => {
		watch.set = (kind, target, title, sub, callback) => callback({ ok: false, error: "Too many timers." });
		const result = await new Promise(resolve => alarms.setTimer.run({ duration_seconds: 60 }, {}, resolve));
		expect(result.ok).toBe(false);
		expect(result.error).toBe("Too many timers.");
	});

	it("sets an alarm for a future time", async () => {
		let sentTime = null;
		watch.set = (kind, target, title, sub, callback) => {
			sentTime = new Date(target).toISOString();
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
		watch.set = (kind, target, title, sub, callback) => {
			sent = new Date(target);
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
		watch.set = (kind, target, title, sub, callback) => {
			sent = new Date(target);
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

	it("puts a tomorrow alarm on tomorrow, not on the guessed date", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 19, 7, 39, 0));
		let sent = null;
		watch.set = (kind, target, title, sub, callback) => {
			sent = new Date(target);
			callback({ ok: true, data: {} });
		};
		const when = new Date(2026, 11, 10, 9, 0, 0).toISOString();
		await new Promise(resolve => alarms.setAlarm.run(
			{ time: when, minute: 0, window: "tomorrow" },
			{},
			resolve
		));
		expect(sent.getDate()).toBe(20);
		expect(sent.getHours()).toBe(9);
		expect(sent.getMinutes()).toBe(0);
	});

	it("puts a tomorrow clock timer on tomorrow, not on the guessed date", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 19, 7, 39, 0));
		let sent = null;
		watch.set = (kind, target, title, sub, callback) => {
			sent = { seconds: Math.round((target - Date.now()) / 1000) };
			callback({ ok: true, data: {} });
		};
		const ends = new Date(2026, 11, 10, 9, 0, 0).toISOString();
		const result = await new Promise(resolve => alarms.setTimer.run(
			{ mode: "clock", ends_at: ends, minute: 0, window: "tomorrow" },
			{},
			resolve
		));
		// Dec 20 09:00 from Dec 19 07:39 is 25h21m, with the 2s delay removed
		// by the tool's own arithmetic inside the rounded seconds.
		expect(result.data.ends_at).toBe(new Date(2026, 11, 20, 9, 0, 0).toISOString());
		expect(sent.seconds).toBe(91260);
	});

	it("lists running timers", async () => {
		watch.list = (kind, callback) => callback({ ok: true, data: [
			{ id: 11, title: "pasta", secondsLeft: 65 },
			{ id: 12, title: "", secondsLeft: 10 },
		] });
		const result = await new Promise(resolve => alarms.getTimers.run({}, {}, resolve));
		expect(result.text).toBe("Timers: pasta: 1m 05s, 10s.");
	});

	it("cancels the most recent timer by default", async () => {
		let target = null;
		watch.list = (kind, callback) => callback({ ok: true, data: [
			{ id: 11, title: "pasta" },
			{ id: 12, title: "rice" },
		] });
		watch.cancel = (id, callback) => {
			target = id;
			callback({ ok: true, data: { id: id } });
		};
		const result = await new Promise(resolve => alarms.cancelTimer.run({}, {}, resolve));
		expect(target).toBe(12);
		expect(result.text).toBe("Timer cancelled.");
	});

	it("cancels a named timer from the watch list", async () => {
		let target = null;
		watch.list = (kind, callback) => callback({ ok: true, data: [
			{ id: 11, title: "pasta" },
			{ id: 12, title: "rice" },
		] });
		watch.cancel = (id, callback) => {
			target = id;
			callback({ ok: true, data: { id: id } });
		};
		const result = await new Promise(resolve => alarms.cancelTimer.run({ name: "rice" }, {}, resolve));
		expect(target).toBe(12);
		expect(result.text).toBe("Timer cancelled.");
	});

	it("reports a timer that is not on the watch", async () => {
		watch.list = (kind, callback) => callback({ ok: true, data: [{ id: 11, title: "pasta" }] });
		watch.cancel = vi.fn();
		const result = await new Promise(resolve => alarms.cancelTimer.run({ name: "rice" }, {}, resolve));
		expect(result.ok).toBe(false);
		expect(result.error).toBe("I couldn't find that timer.");
	});

	it("sets a phone timer instead of a watch timer", async () => {
		setSettings({ TIMER_ON_PHONE: true });
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		const watchTimer = vi.fn();
		watch.set = watchTimer;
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
		expect(result.text).toBe("Timer set for 5 minutes.");
	});

	it("uses an explicit watch destination even when timers default to the phone", async () => {
		setSettings({ TIMER_ON_PHONE: true });
		const invoke = vi.fn();
		globalThis.Pebble.invokeAction = invoke;
		let sent = null;
		watch.set = (kind, target, title, sub, callback) => {
			sent = { seconds: Math.round((target - Date.now()) / 1000), name: title, sub: sub };
			callback({ ok: true, data: {} });
		};
		const result = await new Promise(resolve => alarms.setTimer.run(
			{ duration_seconds: 300, name: "pasta", destination: "watch" },
			{},
			resolve
		));
		expect(sent.seconds).toBe(300);
		expect(invoke).not.toHaveBeenCalled();
		expect(result.text).toBe("Timer set for 5 minutes on your watch.");
		expect(result.data.destination).toBe("watch");
	});

	it("uses an explicit phone destination even when timers default to the watch", async () => {
		setSettings({ TIMER_ON_PHONE: false });
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		const watchTimer = vi.fn();
		watch.set = watchTimer;
		const result = await new Promise(resolve => alarms.setTimer.run(
			{ duration_seconds: 300, name: "pasta", destination: "phone" },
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
		expect(result.data.destination).toBe("phone");
	});

	it("leaves the device out of the reply when a spoken timer destination is the default", async () => {
		setSettings({ TIMER_ON_PHONE: true });
		globalThis.Pebble.invokeAction = vi.fn(() => Promise.resolve({ ok: true }));
		watch.set = vi.fn();
		const onPhone = await new Promise(resolve => alarms.setTimer.run(
			{ duration_seconds: 300, destination: "phone" },
			{},
			resolve
		));
		expect(onPhone.text).toBe("Timer set for 5 minutes.");
		setSettings({ TIMER_ON_PHONE: false });
		watch.set = (kind, target, title, sub, callback) => callback({ ok: true, data: {} });
		const onWatch = await new Promise(resolve => alarms.setTimer.run(
			{ duration_seconds: 300, destination: "watch" },
			{},
			resolve
		));
		expect(onWatch.text).toBe("Timer set for 5 minutes.");
	});

	it("leaves the device out of the reply when a spoken alarm destination is the default", async () => {
		setSettings({ ALARM_ON_PHONE: true });
		globalThis.Pebble.invokeAction = vi.fn(() => Promise.resolve({ ok: true }));
		watch.set = vi.fn();
		const when = new Date();
		when.setHours(7, 30, 0, 0);
		const onPhone = await new Promise(resolve => alarms.setAlarm.run(
			{ time: when.toISOString(), minute: 30, destination: "phone" },
			{},
			resolve
		));
		expect(onPhone.text).toBe("Alarm set for 7:30 AM.");
		setSettings({ ALARM_ON_PHONE: false });
		watch.set = (kind, target, title, sub, callback) => callback({ ok: true, data: {} });
		const onWatch = await new Promise(resolve => alarms.setAlarm.run(
			{ time: when.toISOString(), minute: 30, destination: "watch" },
			{},
			resolve
		));
		expect(onWatch.text).toBe("Alarm set for 7:30 AM.");
	});

	it("sets a phone alarm instead of a watch alarm", async () => {
		setSettings({ ALARM_ON_PHONE: true });
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		const watchAlarm = vi.fn();
		watch.set = watchAlarm;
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
		expect(result.text).toContain("Alarm set for");
		expect(result.text).not.toContain("on your");
	});

	it("uses an explicit watch destination even when alarms default to the phone", async () => {
		setSettings({ ALARM_ON_PHONE: true });
		const invoke = vi.fn();
		globalThis.Pebble.invokeAction = invoke;
		let sent = null;
		watch.set = (kind, target, title, sub, callback) => {
			sent = { time: new Date(target).toISOString(), name: title, sub: sub };
			callback({ ok: true, data: {} });
		};
		const when = new Date();
		when.setDate(when.getDate() + 1);
		when.setHours(7, 30, 0, 0);
		const result = await new Promise(resolve => alarms.setAlarm.run(
			{ time: when.toISOString(), minute: 30, name: "wake", destination: "watch" },
			{},
			resolve
		));
		expect(sent.time).toBe(when.toISOString());
		expect(invoke).not.toHaveBeenCalled();
		expect(result.text).toContain("on your watch");
		expect(result.data.destination).toBe("watch");
	});

	it("uses an explicit phone destination even when alarms default to the watch", async () => {
		setSettings({ ALARM_ON_PHONE: false });
		const invoke = vi.fn(() => Promise.resolve({ ok: true }));
		globalThis.Pebble.invokeAction = invoke;
		const watchAlarm = vi.fn();
		watch.set = watchAlarm;
		const when = new Date();
		when.setHours(7, 30, 0, 0);
		const result = await new Promise(resolve => alarms.setAlarm.run(
			{ time: when.toISOString(), minute: 30, name: "wake", destination: "phone" },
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
		expect(result.data.destination).toBe("phone");
	});

	it("does not fall back to the watch when the phone timer fails", async () => {
		setSettings({ TIMER_ON_PHONE: true });
		globalThis.Pebble.invokeAction = vi.fn(() => Promise.resolve({
			ok: false,
			code: "unavailable",
			message: "no clock app",
		}));
		const watchTimer = vi.fn();
		watch.set = watchTimer;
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
		watch.set = watchAlarm;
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
