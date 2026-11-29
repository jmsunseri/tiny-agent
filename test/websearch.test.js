import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const websearch = require("../src/pkjs/agent/tools/websearch.js").websearch;
const engine = require("../src/pkjs/agent/engine.js");

const result = {
	ok: true,
	data: {
		query: "official website for the Moddable SDK",
		results: [
			{ title: "Moddable | SDK", url: "https://www.moddable.com/sdk.php", description: "The Moddable SDK is a suite of tools." },
			{ title: "Moddable", url: "https://www.moddable.com/", description: "Moddable is transforming embedded software." },
		],
	},
	text: "Top result: Moddable | SDK. The Moddable SDK is a suite of tools.",
};

describe("web search synthesis payload", () => {
	it("drops the query and every URL", () => {
		const payload = websearch.synthesisData(result);
		expect(payload.query).toBeUndefined();
		expect(JSON.stringify(payload)).not.toContain("moddable.com");
	});

	it("keeps the snippets the answer comes from", () => {
		const payload = websearch.synthesisData(result);
		expect(payload.results).toEqual([
			{ title: "Moddable | SDK", description: "The Moddable SDK is a suite of tools." },
			{ title: "Moddable", description: "Moddable is transforming embedded software." },
		]);
	});

	it("feeds the projection to the synthesis prompt", () => {
		const messages = engine.synthesisMessages("what is the Moddable SDK?", websearch, result);
		const user = messages[1].content;
		expect(user).toContain("Moddable | SDK");
		expect(user).not.toContain("https://");
		expect(user).not.toContain('"query"');
	});

	it("passes another tool's data through unchanged", () => {
		const weather = { name: "weather" };
		const messages = engine.synthesisMessages("weather?", weather, { ok: true, data: { temperature: 12 } });
		expect(messages[1].content).toContain('{"temperature":12}');
	});
});
