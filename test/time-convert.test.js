import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const timeConvert = require("../src/pkjs/agent/time-convert.js");

describe("time conversion tool", () => {
	it("converts an ET kickoff to the user's +08:00 timezone", () => {
		const result = timeConvert.convert({
			time: "1:00 PM",
			from: "ET",
			to: "+08:00",
			date: "2026-11-29"
		});
		expect(result.ok).toBe(true);
		expect(result.text).toBe("Monday, November 30 at 2:00 AM (+08:00)");
	});

	it("treats noon CT and 1 PM ET as the same instant", () => {
		const result = timeConvert.convert({
			time: "12:00 PM",
			from: "CT",
			to: "+08:00",
			date: "2026-11-29"
		});
		expect(result.text).toBe("Monday, November 30 at 2:00 AM (+08:00)");
	});

	it("applies US daylight saving to named timezones", () => {
		const result = timeConvert.convert({
			time: "7:00 PM",
			from: "PT",
			to: "ET",
			date: "2026-07-01"
		});
		expect(result.text).toBe("Wednesday, July 1 at 10:00 PM (-04:00)");
	});

	it("supports numeric offsets", () => {
		const result = timeConvert.convert({
			time: "09:00",
			from: "UTC",
			to: "+05:30",
			date: "2026-01-01"
		});
		expect(result.text).toBe("Thursday, January 1 at 2:30 PM (+05:30)");
	});

	it("extracts a time and date from an event snippet", () => {
		const extracted = timeConvert.extract(
			"Pelicans · @Golden 1 Center · November 30, 2026 · 9:00 PM CST · Arena: Golden 1 Center",
			"November 30 2026",
		);
		expect(extracted).toMatchObject({ time: "9:00 PM", from: "CST", date: "2026-11-30" });
	});

	it("extracts every game time from a schedule snippet", () => {
		const all = timeConvert.extractAll(
			"Pelicans vs Trail Blazers Nov 29, 5:00 PM CST. Mon. Nov 30, 9:00 PM CST Pelicans vs Kings.",
			"November 30 2026",
		);
		expect(all).toHaveLength(2);
		expect(all[0]).toMatchObject({ time: "5:00 PM", from: "CST", date: "2026-11-29" });
		expect(all[1]).toMatchObject({ time: "9:00 PM", from: "CST", date: "2026-11-30" });
	});

	it("extracts an unzoned US sports time with the expected zone", () => {
		const all = timeConvert.extractTimes(
			"Saints at Bengals, Sunday, November 29th, 1:00 PM, CBS",
			"ET",
		);
		expect(all).toHaveLength(1);
		expect(all[0]).toMatchObject({ time: "1:00 PM", from: "ET", date: "2026-11-29" });
	});

	it("does not attach the query date to an undated generic time", () => {
		const all = timeConvert.extractAll(
			"In Week 16, games are on Saturday at 4:30 PM ET and 8:00 PM ET.",
			"November 30 2026",
		);
		expect(all).toHaveLength(2);
		expect(all[0].date).toBeUndefined();
		expect(all[1].date).toBeUndefined();
	});

	it("uses a date near the time before the query fallback", () => {
		const extracted = timeConvert.extract(
			"Saints vs. Bengals kicks off Sunday, Nov. 29, at 1 p.m. ET on CBS.",
			"November 30 2026",
		);
		expect(extracted).toMatchObject({ time: "1 p.m.", from: "ET", date: "2026-11-29" });
	});

	it("rejects an unknown timezone", () => {
		const result = timeConvert.convert({
			time: "1:00 PM",
			from: "Mars",
			to: "+08:00"
		});
		expect(result.ok).toBe(false);
	});
});
