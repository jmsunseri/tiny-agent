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

	it("does not make a comparison from a repeated subject", () => {
		const plan = factCheck.buildPlan("Who is taller Trey Murphy or Zion Williamson?", {
			reference: "Trey Murphy",
			attribute: "taller",
			compareTo: "Trey Murphy",
		}, { targetKind: "value" });
		expect(plan.needs).toHaveLength(1);
		expect(plan.relation).toBe("value");
	});

	it("puts a prior value on the comparison side, not the new subject", () => {
		const plan = factCheck.buildPlan("How much smaller is Osaka?", {
			reference: "Osaka",
			attribute: "population",
			compareTo: "Tokyo",
			relation: "compare",
		}, {});
		const evidence = factCheck.evidenceFromFacts({
			reference: "Osaka",
			attribute: "population",
			compareTo: "Tokyo",
			priorValue: "14 million",
		}, plan, { needs: [{ subject: "Tokyo", property: "population" }] });
		expect(evidence).toHaveLength(1);
		expect(evidence[0].subject).toBe("Tokyo");
		expect(evidence[0].value).toBe("14 million");
	});

	it("binds a prior value when the previous property matches", () => {
		const plan = factCheck.buildPlan("What is the population?", {
			reference: "Tokyo",
			attribute: "population",
		}, {});
		const evidence = factCheck.evidenceFromFacts({
			reference: "Tokyo",
			attribute: "population",
			priorValue: "14 million",
		}, plan, { needs: [{ subject: "Tokyo", property: "population" }] });
		expect(evidence).toHaveLength(1);
		expect(evidence[0].subject).toBe("Tokyo");
	});

	it("does not bind last turn's value to a new property", () => {
		const plan = factCheck.buildPlan("What eventually happened to the company?", {
			reference: "Pebble",
			attribute: "company",
			relation: "news",
		}, {});
		const evidence = factCheck.evidenceFromFacts({
			reference: "Pebble",
			attribute: "company",
			priorValue: "January 23, 2013",
		}, plan, { needs: [{ subject: "Pebble", property: "release date" }] });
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

	it("reads the value written next to each subject", () => {
		const text = "Osaka vs Tokyo: Population - Tokyo: 13.18 million; Osaka: 2.6 million.";
		expect(factCheck.findValue(text, "Osaka")).toBe("2.6 million");
		expect(factCheck.findValue(text, "Tokyo")).toBe("13.18 million");
	});

	it("creates structured evidence from the result for each need", () => {
		const result = {
			data: {
				source: "brave",
				results: [{
					title: "Osaka vs Tokyo",
					description: "Tokyo: 13.18 million; Osaka: 2.6 million.",
				}],
			},
		};
		const plan = factCheck.buildPlan("How much smaller is Osaka?", {
			reference: "Osaka",
			attribute: "population",
			compareTo: "Tokyo",
			relation: "compare",
			priorValue: "14 million",
		}, {});
		const evidence = factCheck.evidenceFromResult(result, plan);
		expect(evidence.some(item => item.subject === "Osaka" && item.value === "2.6 million")).toBe(true);
		expect(evidence.some(item => item.subject === "Tokyo" && item.value === "13.18 million")).toBe(true);
		const coverage = factCheck.coverage(plan, factCheck.evidenceFromFacts({
			reference: "Osaka",
			attribute: "population",
			compareTo: "Tokyo",
			priorValue: "14 million",
		}, plan).concat(evidence));
		expect(coverage.satisfied).toEqual(expect.arrayContaining(["need-subject", "need-against"]));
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
		expect(factCheck.valuesAgree("2,808,624", "2,828,297")).toBe(true);
		expect(factCheck.valuesAgree("2009", "2019")).toBe(false);
	});

	it("reads thousands separators as one number", () => {
		expect(factCheck.findValue("Population: 2,808,624 people", "Population"))
			.toBe("2,808,624 people");
	});
});
