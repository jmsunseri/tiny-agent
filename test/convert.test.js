import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const units = require("../src/pkjs/agent/tools/convert.js");

// The unit table itself and the arithmetic identities live in
// unit-table.test.js. This file covers the name resolution and the display
// helpers the calculator uses.

describe("unit names", () => {
	it("resolves the words and abbreviations a request contains", () => {
		expect(units.findUnits("miles").map(match => match.unit)).toEqual(["mi"]);
		expect(units.findUnits("kilometres").map(match => match.unit)).toEqual(["km"]);
		expect(units.findUnits("fl oz").map(match => match.unit)).toEqual(["floz"]);
		expect(units.findUnits("square metres").map(match => match.unit)).toEqual(["m2"]);
		expect(units.findUnits("km/h").map(match => match.unit)).toEqual(["kmh"]);
		expect(units.findUnits(units.normalize("Fahrenheit")).map(match => match.unit)).toEqual(["f"]);
		expect(units.findUnits("lbs").map(match => match.unit)).toEqual(["lb"]);
	});

	it("finds no unit in an unknown name instead of guessing", () => {
		expect(units.findUnits("furlongs")).toEqual([]);
		expect(units.findUnits("")).toEqual([]);
	});

	it("finds every unit in a longer string, longest match first", () => {
		const found = units.findUnits("5 fl oz to km/h");
		expect(found.map(match => match.unit)).toEqual(["floz", "kmh"]);
	});

	it("leaves two different units visible so the caller can refuse them", () => {
		expect(units.findUnits("lbs and oz").map(match => match.unit)).toEqual(["lb", "oz"]);
	});

	it("normalizes degrees, carets, dashes and spacing", () => {
		expect(units.normalize("  72\u00B0F  ")).toBe("72 deg f");
		expect(units.normalize("5 m\u00B2")).toBe("5 m2");
	});

	it("leaves a bare c ambiguous until the other unit decides", () => {
		expect(units.disambiguateCup("c", "floz")).toEqual({ from: "cup", to: "floz" });
		expect(units.disambiguateCup("floz", "c")).toEqual({ from: "floz", to: "cup" });
		expect(units.disambiguateCup("c", "f")).toEqual({ from: "c", to: "f" });
	});
});

describe("display", () => {
	it("groups thousands and keeps small values readable", () => {
		expect(units.formatNumber(2735.8848)).toBe("2,735.9");
		expect(units.formatNumber(1000)).toBe("1,000");
		expect(units.formatNumber(0)).toBe("0");
		expect(units.formatNumber(0.5)).toBe("0.5");
	});

	it("puts degrees against the number and a space before other units", () => {
		expect(units.joinUnit(72, "f")).toBe("72\u00B0F");
		expect(units.joinUnit(1.7, "mi")).toBe("1.7 mi");
		expect(units.joinUnit(2, "h")).toBe("2 h");
	});

	it("pluralizes a counted unit and keeps abbreviations short", () => {
		expect(units.joinUnit(1, "cup")).toBe("1 cup");
		expect(units.joinUnit(16, "cup")).toBe("16 cups");
		expect(units.joinUnit(1, "mi")).toBe("1 mi");
	});
});
