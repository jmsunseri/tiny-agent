import { beforeEach, describe, expect, it, vi } from "vitest";
import { require } from "./helpers.mjs";
const util = require("../src/pkjs/agent/util.js");
const cache = require("../src/pkjs/agent/cache.js");
const location = require("../src/pkjs/location.js");

beforeEach(() => {
	localStorage.clear();
	vi.restoreAllMocks();
});

describe("util formatting", () => {
	it("pads single digits", () => {
		expect(util.pad(3)).toBe("03");
		expect(util.pad(12)).toBe("12");
	});

	it("formats timezone offsets from minutes", () => {
		expect(util.offsetLabel(480)).toBe("+08:00");
		expect(util.offsetLabel(-330)).toBe("-05:30");
		expect(util.offsetLabel(0)).toBe("+00:00");
	});

	it("labels the clock in 12-hour form", () => {
		expect(util.clockLabel(0, 5)).toBe("12:05 AM");
		expect(util.clockLabel(13, 5)).toBe("1:05 PM");
		expect(util.clockLabel(12, 0)).toBe("12:00 PM");
	});

	it("splits a timestamp into local parts at an offset", () => {
		const parts = util.localParts(Date.UTC(2026, 0, 1, 0, 0), 480);
		expect(parts).toMatchObject({ year: 2026, month: 0, day: 1, hours: 8, minutes: 0 });
	});

	it("tidies edges and collapses inner whitespace", () => {
		expect(util.tidy("  hello  ")).toBe("hello");
		expect(util.normalized(" a   b\n c ")).toBe("a b c");
	});

	it("applies a structured minute and zeroes the seconds", () => {
		const date = new Date(2026, 11, 3, 11, 11, 42, 500);
		util.applyMinute(date, 0);
		expect(date.getMinutes()).toBe(0);
		expect(date.getSeconds()).toBe(0);
		expect(date.getMilliseconds()).toBe(0);
		util.applyMinute(date, 11);
		expect(date.getMinutes()).toBe(11);
	});

	it("defaults a missing minute to the top of the hour and clamps the rest", () => {
		const date = new Date(2026, 11, 3, 11, 30, 0);
		util.applyMinute(date, undefined);
		expect(date.getMinutes()).toBe(0);
		util.applyMinute(date, 75);
		expect(date.getMinutes()).toBe(59);
		util.applyMinute(date, -3);
		expect(date.getMinutes()).toBe(0);
		util.applyMinute(date, "9");
		expect(date.getMinutes()).toBe(9);
	});

	// The datetime's date is a guess too: "tomorrow at 9" guessed Dec 10.
	// The structured window/weekday/date fields, turned into a day by
	// time-window.js, are authoritative for the calendar date.
	it("applies a structured tomorrow window to the date", () => {
		const now = new Date(2026, 11, 19, 7, 39, 0); // Saturday
		const date = new Date(2026, 11, 10, 9, 0, 0);
		util.applyClockDate(date, { window: "tomorrow" }, now, null);
		expect(date.getFullYear()).toBe(2026);
		expect(date.getMonth()).toBe(11);
		expect(date.getDate()).toBe(20);
		expect(date.getHours()).toBe(9);
	});

	it("applies a named weekday even when the window says this_week", () => {
		const now = new Date(2026, 11, 19, 7, 39, 0); // Saturday
		const date = new Date(2026, 11, 19, 9, 0, 0);
		util.applyClockDate(date, { window: "this_week", weekday: "friday" }, now, null);
		expect(date.getDate()).toBe(25);
		expect(date.getHours()).toBe(9);
	});

	it("applies an explicit date and leaves other forms unchanged", () => {
		const now = new Date(2026, 11, 19, 7, 39, 0);
		const explicit = new Date(2026, 11, 19, 9, 0, 0);
		util.applyClockDate(explicit, { window: "none", date: "2026-12-25" }, now, null);
		expect(explicit.getDate()).toBe(25);

		const plain = new Date(2026, 11, 19, 9, 0, 0);
		util.applyClockDate(plain, {}, now, null);
		expect(plain.getDate()).toBe(19);

		const week = new Date(2026, 11, 19, 9, 0, 0);
		util.applyClockDate(week, { window: "this_week" }, now, null);
		expect(week.getDate()).toBe(19);
	});

	it("prefers an already resolved window over the extracted fields", () => {
		const now = new Date(2026, 11, 19, 7, 39, 0);
		const tomorrow = new Date(2026, 11, 20, 0, 0, 0);
		const date = new Date(2026, 11, 10, 9, 0, 0);
		util.applyClockDate(date, {}, now, { kind: "tomorrow", start: tomorrow.getTime() });
		expect(date.getDate()).toBe(20);
	});

	it("ellipsizes only past the limit", () => {
		expect(util.ellipsize("short", 10)).toBe("short");
		expect(util.ellipsize("12345678901", 10)).toBe("1234567...");
	});

	it("reports the shared location line", () => {
		vi.spyOn(location, "isReady").mockReturnValue(true);
		vi.spyOn(location, "getPos").mockReturnValue({ lat: 25.033, lon: 121.5654 });
		expect(util.locationLine()).toBe("User location (latitude, longitude): 25.0330, 121.5654.");
		vi.spyOn(location, "isReady").mockReturnValue(false);
		expect(util.locationLine()).toBe("User location: unavailable.");
	});
});

describe("util storage", () => {
	it("returns the guarded localStorage", () => {
		expect(util.storage()).toBe(localStorage);
	});

	it("halves the named array and retries once on quota failure", () => {
		const writes = [];
		let failures = 1;
		const store = {
			setItem(key, value) {
				writes.push(JSON.parse(value));
				if (failures-- > 0) throw new Error("quota");
			},
		};
		const data = { items: [1, 2, 3, 4] };
		util.saveHalving(store, "k", data, "items");
		expect(writes).toHaveLength(2);
		expect(writes[1].items).toEqual([3, 4]);
		expect(data.items).toEqual([3, 4]);
	});

	it("gives up quietly when the retry also fails", () => {
		const store = {
			setItem() { throw new Error("quota"); },
		};
		const data = { items: [1, 2] };
		expect(() => util.saveHalving(store, "k", data, "items")).not.toThrow();
		expect(data.items).toEqual([2]);
	});
});

describe("cache", () => {
	it("round-trips entries and evicts the oldest past the cap", () => {
		cache.writeEntries("k", {
			old: { at: 1, v: "a" },
			mid: { at: 2, v: "b" },
			new: { at: 3, v: "c" },
		});
		const entries = cache.readEntries("k");
		expect(entries.mid.v).toBe("b");
		cache.evictOldest(entries, 2);
		expect(Object.keys(entries).sort()).toEqual(["mid", "new"]);
	});

	it("reads an empty object for missing or corrupt entries", () => {
		expect(cache.readEntries("nope")).toEqual({});
		localStorage.setItem("bad", "{not json");
		expect(cache.readEntries("bad")).toEqual({});
	});
});
