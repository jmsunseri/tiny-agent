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
