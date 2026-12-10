import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const tool = require("../src/pkjs/agent/tools/convert.js");
const tools = require("../src/pkjs/agent/tools/index.js");
const templates = require("../src/pkjs/agent/templates.js");

function convert(args) {
	return tool.convert(args);
}

describe("convert", () => {
	it("converts length in both directions", () => {
		expect(convert({ amount: "5", from: "miles", to: "km" }).text)
			.toBe("5 mi is 8.047 km.");
		expect(convert({ amount: "6", from: "feet", to: "cm" }).text)
			.toBe("6 ft is 182.9 cm.");
	});

	it("converts temperature", () => {
		expect(convert({ amount: "72", from: "fahrenheit", to: "celsius" }).text)
			.toBe("72\u00B0F is 22.22\u00B0C.");
		expect(convert({ amount: "0", from: "c", to: "f" }).text)
			.toBe("0\u00B0C is 32\u00B0F.");
		expect(convert({ amount: "100", from: "celsius", to: "fahrenheit" }).text)
			.toBe("100\u00B0C is 212\u00B0F.");
	});

	it("converts mass, volume, speed, area, and time", () => {
		expect(convert({ amount: "10", from: "kg", to: "pounds" }).text)
			.toBe("10 kg is 22.05 lb.");
		expect(convert({ amount: "1", from: "l", to: "ml" }).text)
			.toBe("1 L is 1,000 ml.");
		expect(convert({ amount: "100", from: "km/h", to: "mph" }).text)
			.toBe("100 km/h is 62.14 mph.");
		expect(convert({ amount: "1", from: "acre", to: "m2" }).text)
			.toBe("1 acre is 4,046.9 m\u00B2.");
		expect(convert({ amount: "2", from: "hours", to: "minutes" }).text)
			.toBe("2 h is 120 min.");
	});

	it("defaults to one when no amount is extracted", () => {
		expect(convert({ from: "gallon", to: "cups" }).text)
			.toBe("1 gal is 16 cups.");
	});

	it("reads fractions from the extracted amount", () => {
		expect(convert({ amount: "5 1/2", from: "feet", to: "cm" }).text)
			.toBe("5.5 ft is 167.6 cm.");
		expect(convert({ amount: "1/2", from: "cup", to: "ml" }).text)
			.toBe("0.5 cups is 118.3 ml.");
	});

	it("disambiguates a bare c as a cup for volume", () => {
		expect(convert({ amount: "1", from: "c", to: "fl oz" }).text)
			.toBe("1 cup is 8 fl oz.");
	});

	it("fails closed on an unreadable amount", () => {
		const result = convert({ amount: "a few", from: "kg", to: "lb" });
		expect(result.ok).toBe(false);
		expect(result.error).toContain("read the amount");
	});

	it("fails closed on a multi-unit extraction", () => {
		expect(tool.resolveUnit("lbs and oz")).toBe(null);
		const result = convert({ amount: "5", from: "kg", to: "lbs and oz" });
		expect(result.ok).toBe(false);
		expect(result.error).toContain("lbs and oz");
	});

	it("refuses mixed dimensions", () => {
		const result = convert({ amount: "5", from: "miles", to: "kg" });
		expect(result.ok).toBe(false);
		expect(result.error).toContain("different things");
	});

	it("names an unknown unit", () => {
		const result = convert({ amount: "5", from: "furlongs", to: "km" });
		expect(result.ok).toBe(false);
		expect(result.error).toContain("furlongs");
	});
});

describe("amount parsing", () => {
	it("accepts plain numbers, decimals, fractions, and one", () => {
		expect(tool.parseAmount("5")).toBe(5);
		expect(tool.parseAmount("5.5")).toBe(5.5);
		expect(tool.parseAmount("5 1/2")).toBe(5.5);
		expect(tool.parseAmount("1/2")).toBe(0.5);
		expect(tool.parseAmount("one")).toBe(1);
	});

	it("rejects anything that is not a literal amount", () => {
		expect(tool.parseAmount("5 km")).toBe(null);
		expect(tool.parseAmount("a few")).toBe(null);
		expect(tool.parseAmount("1/0")).toBe(null);
	});
});

describe("convert resolveArgs", () => {
	it("builds explicit conversions from the prompt without extraction", () => {
		const resolveArgs = tool.resolveArgs;
		expect(resolveArgs({ prompt: "5 miles to km" }))
			.toEqual({ args: { amount: "5", from: "mi", to: "km" } });
		expect(resolveArgs({ prompt: "72 fahrenheit in celsius" }))
			.toEqual({ args: { amount: "72", from: "f", to: "c" } });
		expect(resolveArgs({ prompt: "1 c to fl oz" }))
			.toEqual({ args: { amount: "1", from: "c", to: "floz" } });
	});

	it("keeps the source after 'in' for how-many questions", () => {
		const resolveArgs = tool.resolveArgs;
		expect(resolveArgs({ prompt: "how many centimeters are in 6 feet" }))
			.toEqual({ args: { amount: "6", from: "ft", to: "cm" } });
		expect(resolveArgs({ prompt: "how many cups in a gallon" }))
			.toEqual({ args: { amount: "a", from: "gal", to: "cup" } });
		expect(resolveArgs({ prompt: "6 feet equals how many cm" }))
			.toEqual({ args: { amount: "6", from: "ft", to: "cm" } });
	});

	it("leaves missing, spoken, multi, and mixed conversions to the extractor", () => {
		const resolveArgs = tool.resolveArgs;
		expect(resolveArgs({ prompt: "convert 5 miles" })).toBe(null);
		expect(resolveArgs({ prompt: "how many cups in two gallons" })).toBe(null);
		expect(resolveArgs({ prompt: "5 kg in lbs and oz" })).toBe(null);
		expect(resolveArgs({ prompt: "5 miles to kilograms" })).toBe(null);
	});
});

describe("convert registration", () => {
	it("is available to the router and chat", () => {
		expect(tools.get("convert")).toBe(tool);
		expect(tools.criteria().convert).toContain("Convert a measurement");
	});

	it("uses Clairic for extraction and the tool for math", () => {
		expect(tool.fields.amount.type).toBe("text");
		expect(tool.fields.from.type).toBe("text");
		expect(tool.fields.to.type).toBe("text");
		expect(tool.fields.value).toBeUndefined();
	});

	it("clarifies when a required unit is missing", () => {
		expect(tool.fields.to.questions)
			.toContain(templates.clarification(tool, [{ field: "to" }]));
	});
});
