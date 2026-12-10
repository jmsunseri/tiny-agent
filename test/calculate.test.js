import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const tool = require("../src/pkjs/agent/tools/calculate.js");
const tools = require("../src/pkjs/agent/tools/index.js");

function run(args, ctx) {
	return new Promise(resolve => tool.run(args, ctx || {}, resolve));
}

describe("calculate", () => {
	it("respects precedence, parentheses, and unary minus", () => {
		expect(tool.evaluate("2 + 3 * 4")).toBe(14);
		expect(tool.evaluate("(2 + 3) * 4")).toBe(20);
		expect(tool.evaluate("-5 * (2 + 3)")).toBe(-25);
	});

	it("does the chain arithmetic exactly", () => {
		expect(tool.evaluate("6190 - 5895")).toBe(295);
		expect(tool.evaluate("6190 + 5895")).toBe(12085);
		expect(tool.evaluate("443.2 - 330")).toBeCloseTo(113.2, 6);
		expect(tool.evaluate("443.2 / 330")).toBeCloseTo(1.343, 3);
	});

	it("accepts separators and typographic operators", () => {
		expect(tool.evaluate("1,234.5 + 0.5")).toBe(1235);
		expect(tool.evaluate("12 \u00D7 3 \u00F7 4")).toBe(9);
	});

	it("converts compatible units before adding or subtracting", () => {
		const difference = tool.evaluateQuantity("443.2 m - 330 m");
		expect(difference.unit).toBe("m");
		expect(difference.value).toBeCloseTo(113.2, 6);

		const mixed = tool.evaluateQuantity("1 km + 500 m");
		expect(mixed.unit).toBe("km");
		expect(mixed.value).toBeCloseTo(1.5, 6);

		const mass = tool.evaluateQuantity("5 kg + 3 lb");
		expect(mass.unit).toBe("kg");
		expect(mass.value).toBeCloseTo(6.360777, 5);
	});

	it("turns a same-dimension division into a unitless ratio", () => {
		const ratio = tool.evaluateQuantity("12742 km / 4217 mi");
		expect(ratio.unit).toBe(null);
		expect(ratio.value).toBeCloseTo(1.8775, 3);
	});

	it("scales a measurement by a plain number", () => {
		const scaled = tool.evaluateQuantity("2 * 5 kg");
		expect(scaled.unit).toBe("kg");
		expect(scaled.value).toBe(10);

		const halved = tool.evaluateQuantity("5 m / 2");
		expect(halved.unit).toBe("m");
		expect(halved.value).toBe(2.5);
	});

	it("reads multi-word and compound units from the existing table", () => {
		expect(tool.evaluateQuantity("5 fl oz").unit).toBe("floz");
		expect(tool.evaluateQuantity("2 square metres").unit).toBe("m2");
		expect(tool.evaluateQuantity("10 km/h").unit).toBe("kmh");
	});

	it("rejects incompatible units instead of guessing", () => {
		expect(() => tool.evaluate("5 m + 3 s")).toThrow();
		expect(() => tool.evaluate("5 m + 3")).toThrow();
		expect(() => tool.evaluate("5 m / 3 kg")).toThrow();
		expect(() => tool.evaluate("5 apples + 1")).toThrow();
	});

	it("rejects bad input instead of returning a number", () => {
		expect(() => tool.evaluate("2 +")).toThrow();
		expect(() => tool.evaluate("1 / 0")).toThrow();
		expect(() => tool.evaluate("")).toThrow();
	});

	it("runs like a tool and formats the result", async () => {
		const ratio = await run({ expression: "12742 km / 4217 mi" });
		expect(ratio.ok).toBe(true);
		expect(ratio.data.unit).toBe(null);
		expect(ratio.text).toBe("12742 km / 4217 mi = 1.877522");

		const difference = await run({ expression: "443.2 m - 330 m" });
		expect(difference.ok).toBe(true);
		expect(difference.data.unit).toBe("m");
		expect(difference.text).toBe("443.2 m - 330 m = 113.2 m");
	});

	it("renders a measurement in the user's preferred units", async () => {
		const metric = await run({ expression: "1 km + 500 m" }, { units: "metric" });
		expect(metric.data.unit).toBe("km");
		expect(metric.data.result).toBeCloseTo(1.5, 6);

		const imperial = await run({ expression: "443.2 m - 330 m" }, { units: "imperial" });
		expect(imperial.data.unit).toBe("ft");
		expect(imperial.data.result).toBeCloseTo(371.391, 3);

		const mass = await run({ expression: "5 kg + 3 lb" }, { units: "imperial" });
		expect(mass.data.unit).toBe("lb");
		expect(mass.data.result).toBeCloseTo(14.0231, 3);
	});

	it("is a chat tool, not a router choice", () => {
		expect(tools.get("calculate")).toBe(tool);
		expect(tools.criteria().calculate).toBeUndefined();
		expect(tools.chatTools().some(schema => schema.name === "calculate")).toBe(true);
		expect(tool.noRouter).toBe(true);
	});
});

describe("conversion", () => {
	it("converts a single quantity to an explicit target unit", () => {
		const converted = tool.evaluateQuantity("1.7 mi to m");
		expect(converted.unit).toBe("mi");
		expect(converted.value).toBe(1.7);
		expect(converted.converted.unit).toBe("m");
		expect(converted.converted.value).toBeCloseTo(2735.8848, 4);
	});

	it("accepts in and into as the conversion keyword", () => {
		expect(tool.evaluateQuantity("5 mi in km").converted.value).toBeCloseTo(8.04672, 6);
		expect(tool.evaluateQuantity("5 mi into km").converted.value).toBeCloseTo(8.04672, 6);
	});

	it("keeps a bare in after a number as inches", () => {
		const inches = tool.evaluateQuantity("5 in");
		expect(inches.unit).toBe("in");
		expect(inches.converted).toBeUndefined();
	});

	it("converts temperature through its own function", () => {
		expect(tool.evaluateQuantity("72 f to c").converted.value).toBeCloseTo(22.2222, 4);
		expect(tool.evaluateQuantity("0 c to f").converted.value).toBe(32);
	});

	it("reads the target through the unit table", () => {
		expect(tool.evaluateQuantity("1 acre to square meters").converted.unit).toBe("m2");
		expect(tool.evaluateQuantity("100 km/h to mph").converted.value).toBeCloseTo(62.1371, 4);
		expect(tool.evaluateQuantity("2 hours to minutes").converted.value).toBe(120);
	});

	it("lets the other unit decide a bare c means a cup", async () => {
		const cups = await run({ expression: "1 c to fl oz" });
		expect(cups.ok).toBe(true);
		expect(cups.text).toBe("1 cup = 8 fl oz");
	});

	it("converts an arithmetic result when the expression needs it", () => {
		const mixed = tool.evaluateQuantity("1 km + 500 m to mi");
		expect(mixed.converted.unit).toBe("mi");
		expect(mixed.converted.value).toBeCloseTo(0.932057, 5);
	});

	it("keeps the explicit target instead of the preferred units", async () => {
		const imperial = await run({ expression: "1 mi to m" }, { units: "imperial" });
		expect(imperial.ok).toBe(true);
		expect(imperial.data.unit).toBe("m");
		expect(imperial.text).toBe("1 mi = 1,609.3 m");
	});

	it("formats the reply the way a conversion reads", async () => {
		const result = await run({ expression: "1.7 mi to m" });
		expect(result.ok).toBe(true);
		expect(result.text).toBe("1.7 mi = 2,735.9 m");
		expect(result.data.result).toBeCloseTo(2735.8848, 4);
		expect(result.data.unit).toBe("m");
		expect(result.data.fromUnit).toBe("mi");
		expect(result.data.conversion).toBe(true);
	});

	it("refuses a cross-dimension conversion with a readable reason", async () => {
		const result = await run({ expression: "5 mi to kg" });
		expect(result.ok).toBe(false);
		expect(result.error).toContain("measure different things");
	});

	it("asks for the unit when the target is missing", async () => {
		const result = await run({ expression: "5 mi to" });
		expect(result.ok).toBe(false);
		expect(result.error).toBe("Convert to what unit?");
	});

	it("names an unknown target unit", async () => {
		const result = await run({ expression: "5 mi to furlongs" });
		expect(result.ok).toBe(false);
		expect(result.error).toContain("furlongs");
	});

	it("refuses a target it cannot name", async () => {
		const result = await run({ expression: "1 kg to lb and oz" });
		expect(result.ok).toBe(false);
	});

	it("requires a source unit to convert from", async () => {
		const result = await run({ expression: "5 to mi" });
		expect(result.ok).toBe(false);
	});
});
