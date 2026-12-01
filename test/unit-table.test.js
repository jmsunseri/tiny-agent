import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const tool = require("../src/pkjs/agent/tools/convert.js");

// These expectations are derived from exact definitions, not copied from the
// table. If a factor in convert.js changes, this test fails even when the
// conversion examples in convert.test.js happen to agree with it.
const INCH = 0.0254; // metres, exact
const FOOT = INCH * 12;
const YARD = INCH * 36;
const MILE = INCH * 63360;
const POUND = 0.45359237; // kilograms, exact
const OUNCE = POUND / 16;
const STONE = POUND * 14;
const SHORT_TON = POUND * 2000;
const US_GALLON = 3.785411784; // litres, exact (231 in^3)
const IMPERIAL_GALLON = 4.54609; // litres, exact

const FACTORS = {
	// length, base metre
	mm: 0.001,
	cm: 0.01,
	m: 1,
	km: 1000,
	in: INCH,
	ft: FOOT,
	yd: YARD,
	mi: MILE,
	nmi: 1852,
	// mass, base kilogram
	mg: 0.000001,
	g: 0.001,
	kg: 1,
	tonne: 1000,
	ton: SHORT_TON,
	oz: OUNCE,
	lb: POUND,
	st: STONE,
	// volume, base litre
	ml: 0.001,
	l: 1,
	tsp: US_GALLON / 768,
	tbsp: US_GALLON / 256,
	floz: US_GALLON / 128,
	cup: US_GALLON / 16,
	pt: US_GALLON / 8,
	qt: US_GALLON / 4,
	gal: US_GALLON,
	impgal: IMPERIAL_GALLON,
	imppt: IMPERIAL_GALLON / 8,
	impqt: IMPERIAL_GALLON / 4,
	// speed, base metre per second
	mps: 1,
	kmh: 1000 / 3600,
	mph: MILE / 3600,
	knot: 1852 / 3600,
	// area, base square metre
	mm2: 0.000001,
	cm2: 0.0001,
	m2: 1,
	km2: 1000000,
	in2: INCH * INCH,
	ft2: FOOT * FOOT,
	yd2: YARD * YARD,
	mi2: MILE * MILE,
	acre: 43560 * FOOT * FOOT,
	ha: 10000,
	// time, base second
	s: 1,
	min: 60,
	h: 3600,
	day: 86400,
	week: 604800,
};

function close(actual, expected, label) {
	const scale = Math.max(Math.abs(expected), 1);
	expect(Math.abs(actual - expected) / scale, label).toBeLessThan(1e-12);
}

describe("unit table", () => {
	for (const unit of Object.keys(FACTORS)) {
		it("has the exact factor for " + unit, () => {
			expect(tool.UNITS[unit], unit).toBeDefined();
			close(tool.UNITS[unit].factor, FACTORS[unit], unit);
		});
	}

	it("keeps every factor in its declared dimension", () => {
		const dims = {
			length: ["mm", "cm", "m", "km", "in", "ft", "yd", "mi", "nmi"],
			mass: ["mg", "g", "kg", "tonne", "ton", "oz", "lb", "st"],
			volume: ["ml", "l", "tsp", "tbsp", "floz", "cup", "pt", "qt", "gal", "impgal", "imppt", "impqt"],
			speed: ["mps", "kmh", "mph", "knot"],
			area: ["mm2", "cm2", "m2", "km2", "in2", "ft2", "yd2", "mi2", "acre", "ha"],
			time: ["s", "min", "h", "day", "week"],
		};
		for (const dim of Object.keys(dims)) {
			for (const unit of dims[dim]) {
				expect(tool.UNITS[unit].dim, unit).toBe(dim);
			}
		}
		expect(tool.UNITS.c.dim).toBe("temperature");
		expect(tool.UNITS.f.dim).toBe("temperature");
		expect(tool.UNITS.k.dim).toBe("temperature");
	});
});

describe("unit identities", () => {
	const cases = [
		[1, "mi", "ft", 5280],
		[1, "mi", "yd", 1760],
		[1, "mi", "in", 63360],
		[1, "yd", "ft", 3],
		[1, "ft", "in", 12],
		[1, "nmi", "m", 1852],
		[1, "km", "m", 1000],
		[1, "gal", "qt", 4],
		[1, "gal", "pt", 8],
		[1, "gal", "cup", 16],
		[1, "gal", "floz", 128],
		[1, "cup", "tbsp", 16],
		[1, "tbsp", "tsp", 3],
		[1, "floz", "tbsp", 2],
		[1, "l", "ml", 1000],
		[1, "lb", "oz", 16],
		[1, "st", "lb", 14],
		[1, "ton", "lb", 2000],
		[1, "tonne", "kg", 1000],
		[1, "kg", "g", 1000],
		[1, "acre", "ft2", 43560],
		[1, "ha", "m2", 10000],
		[1, "km2", "m2", 1000000],
		[1, "m2", "cm2", 10000],
		[1, "h", "min", 60],
		[1, "day", "h", 24],
		[1, "week", "day", 7],
		[1, "min", "s", 60],
	];

	for (const [amount, from, to, expected] of cases) {
		it("converts " + amount + " " + from + " to " + expected + " " + to, () => {
			const actual = tool.convertValue(amount, from, to);
			expect(Math.abs(actual - expected), from + " -> " + to).toBeLessThan(1e-9);
		});
	}

	it("matches the exact speed definitions", () => {
		close(tool.convertValue(1, "kmh", "mps"), 1000 / 3600, "kmh");
		close(tool.convertValue(1, "mph", "mps"), MILE / 3600, "mph");
		close(tool.convertValue(1, "knot", "mps"), 1852 / 3600, "knot");
	});

	it("rejects conversions across dimensions", () => {
		expect(tool.convertValue(1, "mi", "kg")).toBe(null);
		expect(tool.convertValue(1, "gal", "h")).toBe(null);
		expect(tool.convertValue(1, "acre", "lb")).toBe(null);
	});
});

describe("temperature anchors", () => {
	const cases = [
		[0, "c", "f", 32],
		[100, "c", "f", 212],
		[-40, "c", "f", -40],
		[32, "f", "c", 0],
		[212, "f", "c", 100],
		[-40, "f", "c", -40],
		[0, "c", "k", 273.15],
		[273.15, "k", "c", 0],
		[0, "k", "c", -273.15],
	];

	for (const [amount, from, to, expected] of cases) {
		it("converts " + amount + " " + from + " to " + expected + " " + to, () => {
			const actual = tool.convertValue(amount, from, to);
			expect(Math.abs(actual - expected), from + " -> " + to).toBeLessThan(1e-9);
		});
	}
});
