import { describe, expect, it } from "vitest";
import { require } from "./helpers.mjs";
const timeWindow = require("../src/pkjs/agent/time-window.js");

const NOW = Date.parse("2026-11-30T04:03:53+08:00");
const OFFSET = 480;

describe("absolute time windows", () => {
	it("turns the user's local day into a UTC range", () => {
		const window = timeWindow.build("today", null, NOW, OFFSET);
		expect(new Date(window.start).toISOString()).toBe("2026-11-29T16:00:00.000Z");
		expect(new Date(window.end).toISOString()).toBe("2026-11-30T16:00:00.000Z");
		expect(window.label).toBe("Monday, November 30, 2026");
		expect(window.utcDates).toEqual(["2026-11-29", "2026-11-30"]);
	});

	it("contains the Pelicans game but not the Kings game", () => {
		const window = timeWindow.build("today", null, NOW, OFFSET);
		expect(timeWindow.contains(window, Date.parse("2026-11-29T23:00:00Z"))).toBe(true);
		expect(timeWindow.contains(window, Date.parse("2026-12-01T03:00:00Z"))).toBe(false);
	});

	it("builds tomorrow and tonight as ranges", () => {
		const tomorrow = timeWindow.build("tomorrow", null, NOW, OFFSET);
		expect(new Date(tomorrow.start).toISOString()).toBe("2026-11-30T16:00:00.000Z");
		const tonight = timeWindow.build("tonight", null, NOW, OFFSET);
		expect(new Date(tonight.start).toISOString()).toBe("2026-11-30T10:00:00.000Z");
		expect(new Date(tonight.end).toISOString()).toBe("2026-11-30T22:00:00.000Z");
	});

	it("uses an explicit date as a local day", () => {
		const window = timeWindow.build("none", "2026-11-29", NOW, OFFSET);
		expect(new Date(window.start).toISOString()).toBe("2026-11-28T16:00:00.000Z");
		expect(new Date(window.end).toISOString()).toBe("2026-11-29T16:00:00.000Z");
	});

	it("returns no window for a request with no time", () => {
		expect(timeWindow.build("none", null, NOW, OFFSET)).toBe(null);
	});

	it("formats the window's UTC dates for a search query", () => {
		const window = timeWindow.build("today", null, NOW, OFFSET);
		expect(timeWindow.queryDates(window)).toEqual(["November 29 2026", "November 30 2026"]);
	});

	it("builds one precise query per date in the window", () => {
		const window = timeWindow.build("today", null, NOW, OFFSET);
		expect(timeWindow.queries("New Orleans Pelicans game {DATE}", window)).toEqual([
			"New Orleans Pelicans game November 29 2026",
			"New Orleans Pelicans game November 30 2026",
		]);
	});

	it("uses local dates for the next-events window", () => {
		const window = timeWindow.build("next", null, NOW, OFFSET);
		expect(window.kind).toBe("next");
		expect(window.start).toBe(NOW);
		expect(window.label).toBe("the next 30 days");
		expect(window.localDates.slice(0, 2)).toEqual(["November 30 2026", "December 1 2026"]);
		expect(timeWindow.queryDates(window).slice(0, 2)).toEqual(["November 30 2026", "December 1 2026"]);
		expect(timeWindow.queries("New Orleans Pelicans game start time {DATE}", window)).toEqual([
			"New Orleans Pelicans game start time November 30 2026",
			"New Orleans Pelicans game start time December 1 2026",
		]);
	});

	it("turns a named weekday into its coming local day", () => {
		// NOW is Monday, November 30, 2026 in the user's zone.
		const window = timeWindow.build("none", null, NOW, OFFSET, "sunday");
		expect(window.kind).toBe("weekday");
		expect(new Date(window.start).toISOString()).toBe("2026-12-05T16:00:00.000Z");
		expect(new Date(window.end).toISOString()).toBe("2026-12-06T16:00:00.000Z");
		expect(window.label).toBe("Sunday, December 6, 2026");
	});

	it("counts today when the named weekday is today", () => {
		const window = timeWindow.build("none", null, NOW, OFFSET, "monday");
		expect(new Date(window.start).toISOString()).toBe("2026-11-29T16:00:00.000Z");
	});

	it("keeps a relative day word over a weekday the decoder also filled", () => {
		// "any events tomorrow?" can come back with window=tomorrow and
		// weekday=tuesday; the day word is the user's window.
		const window = timeWindow.build("tomorrow", null, NOW, OFFSET, "tuesday");
		expect(window.kind).toBe("tomorrow");
		expect(new Date(window.start).toISOString()).toBe("2026-11-30T16:00:00.000Z");
	});

	it("ignores a weekday that is not a day name", () => {
		expect(timeWindow.build("none", null, NOW, OFFSET, "someday")).toBe(null);
	});

	it("searches the named weekday's dates", () => {
		const window = timeWindow.build("none", null, NOW, OFFSET, "sunday");
		expect(timeWindow.queries("Dentist {DATE}", window)).toEqual([
			"Dentist December 5 2026",
			"Dentist December 6 2026",
		]);
	});
});
