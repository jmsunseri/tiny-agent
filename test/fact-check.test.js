import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const factCheck = require("../src/pkjs/agent/fact-check.js");

describe("fact check shadow", () => {
	it("turns a comparison into two needs and a relation", () => {
		const plan = factCheck.buildPlan("How much smaller is Osaka?", {
			reference: "Osaka",
			attribute: "population",
			compareTo: "Tokyo",
			relation: "compare",
		}, { targetKind: "value" });
		expect(plan.relation).toBe("compare");
		expect(plan.needs).toHaveLength(2);
		expect(plan.needs[0].subject).toBe("Osaka");
		expect(plan.needs[1].subject).toBe("Tokyo");
		expect(plan.needs[1].role).toBe("against");
	});

	it("puts a prior value on the comparison side, not the new subject", () => {
		const evidence = factCheck.evidenceFromFacts({
			reference: "Osaka",
			attribute: "population",
			compareTo: "Tokyo",
			priorValue: "14 million",
		});
		expect(evidence).toHaveLength(1);
		expect(evidence[0].subject).toBe("Tokyo");
		expect(evidence[0].value).toBe("14 million");
	});

	it("does not bind last turn's value to a new property", () => {
		const evidence = factCheck.evidenceFromFacts({
			reference: "Pebble",
			attribute: "company",
			priorValue: "January 23, 2013",
		});
		expect(evidence).toEqual([]);
	});

	it("calls a raw snippet ambiguous and a structured extraction satisfied", () => {
		const result = {
			data: {
				source: "brave",
				results: [{
					title: "Osaka vs Tokyo: What is the difference?",
					description: "Fact: Population#f0; Tokyo: 13.18 million; Osaka: 2.6 million.",
				}],
			},
		};
		const facts = {
			reference: "Osaka",
			attribute: "population",
			compareTo: "Tokyo",
			relation: "compare",
			priorValue: "14 million",
		};
		const plan = factCheck.buildPlan("How much smaller is Osaka?", facts, {});
		const raw = factCheck.coverage(plan, factCheck.evidenceFromResult(result));
		expect(raw.ambiguous).toContain("need-subject");
		const extracted = factCheck.coverage(
			plan,
			factCheck.evidenceFromExtraction(facts, { answer: "2.6 million" }, result)
		);
		expect(extracted.satisfied).toContain("need-subject");
	});

	it("reports a missing need when no evidence names the subject", () => {
		const plan = factCheck.buildPlan("When was the Pebble released?", {
			reference: "Pebble",
			attribute: "release date",
		}, {});
		const coverage = factCheck.coverage(plan, []);
		expect(coverage.missing).toContain("need-subject");
	});

	it("matches wide-script subjects without an English word list", () => {
		const plan = factCheck.buildPlan("歯医者の予約はどこですか？", {
			reference: "歯医者",
			attribute: "",
		}, {});
		const evidence = [{
			id: "ev",
			subject: "歯医者",
			property: "",
			value: "美術館",
			source: { kind: "history" },
			raw: "歯医者",
		}];
		expect(factCheck.coverage(plan, evidence).satisfied).toContain("need-subject");
	});

	it("agrees on rounded measurements but not on whole-number changes", () => {
		expect(factCheck.valuesAgree("14 million", "13.18 million")).toBe(true);
		expect(factCheck.valuesAgree("2.6 million", "2.8 million")).toBe(true);
		expect(factCheck.valuesAgree("2009", "2019")).toBe(false);
	});
});
