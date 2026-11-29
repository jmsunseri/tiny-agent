import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const eventTime = require("../src/pkjs/agent/event-time.js");

describe("absolute event times", () => {
	it("extracts a UTC clock time with its date", () => {
		const times = eventTime.findAbsoluteTimes(
			"New Orleans Pelicans will play the next match on Nov 29, 2026, 11:00:00 PM UTC",
		);
		expect(times).toHaveLength(1);
		expect(new Date(times[0].timestamp).toISOString()).toBe("2026-11-29T23:00:00.000Z");
	});

	it("extracts an ISO timestamp", () => {
		const times = eventTime.findAbsoluteTimes("Updated 2026-11-29T23:00:00Z");
		expect(times).toHaveLength(1);
		expect(times[0].timestamp).toBe(Date.parse("2026-11-29T23:00:00Z"));
	});

	it("formats the instant in the user's timezone", () => {
		const timestamp = Date.parse("2026-11-29T23:00:00Z");
		expect(eventTime.formatLocal(timestamp, 480)).toBe("Monday, November 30 at 7:00 AM (+08:00)");
	});

	it("compares by the user's local calendar day", () => {
		const timestamp = Date.parse("2026-11-29T23:00:00Z");
		expect(eventTime.isSameLocalDay(timestamp, Date.parse("2026-11-30T03:00:00+08:00"), 480)).toBe(true);
		expect(eventTime.isSameLocalDay(timestamp, Date.parse("2026-12-01T03:00:00+08:00"), 480)).toBe(false);
	});

	it("does not interpret relative words without an absolute timestamp", () => {
		expect(eventTime.findAbsoluteTimes("The game is today at 7 AM")).toEqual([]);
	});

	it("rewrites a raw ISO timestamp into local time", () => {
		expect(eventTime.localizeIso("Starts 2026-11-29T23:00:00Z", 480))
			.toBe("Starts Monday, November 30 at 7:00 AM");
	});

	it("rewrites a UTC clock phrase into local time", () => {
		expect(eventTime.localize("Next match Nov 29, 2026, 11:00:00 PM UTC", 480))
			.toBe("Next match Monday, November 30 at 7:00 AM");
	});
});
