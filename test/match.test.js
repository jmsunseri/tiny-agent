import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const match = require("../src/pkjs/lib/match.js");

describe("shared matcher", () => {
	it("tokenizes, stems, folds accents, and maps concepts", () => {
		expect(match.tokens("My groceries")).toEqual(["grocery"]);
		expect(match.tokens("Café")).toEqual(["cafe"]);
		expect(match.tokens("歯医者")).toEqual(expect.arrayContaining(["歯", "歯医"]));
	});

	it("ranks by coverage and accepts extra stopwords", () => {
		const items = [{ title: "Dentist" }, { title: "Lunch" }];
		const ranked = match.rank("my dentist appointment", items, item => item.title, {
			stopwords: { appointment: true },
		});
		expect(ranked[0].value.title).toBe("Dentist");
		expect(ranked[0].score).toBe(1);
	});

	it("returns the threshold and margin used by callers", () => {
		expect(match.MATCH_THRESHOLD).toBe(0.5);
		expect(match.MATCH_MARGIN).toBe(0.15);
	});
});
