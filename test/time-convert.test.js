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

	it("accepts a full timezone name such as Pacific", () => {
		const result = timeConvert.convert({
			time: "3:00 PM",
			from: "Pacific",
			to: "+08:00",
			date: "2026-11-29"
		});
		expect(result.text).toBe("Monday, November 30 at 7:00 AM (+08:00)");
	});

	it("accepts a time with seconds from Clairic", () => {
		const result = timeConvert.convert({
			time: "21:00:00",
			from: "CST",
			to: "+08:00",
			date: "2026-11-30"
		});
		expect(result.ok).toBe(true);
		expect(result.time).toBe("11:00");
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

	it("rejects an unknown timezone", () => {
		const result = timeConvert.convert({
			time: "1:00 PM",
			from: "Mars",
			to: "+08:00"
		});
		expect(result.ok).toBe(false);
	});
});
