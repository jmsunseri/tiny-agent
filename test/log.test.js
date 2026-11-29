import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const log = require("../src/pkjs/agent/log.js");

describe("structured log scrubbing", () => {
	it("keeps search-result fields instead of replacing them with [deep]", () => {
		const data = {
			name: "websearch",
			result: {
				ok: true,
				data: {
					query: "Saints game time",
					results: [
						{ title: "Saints vs. Bengals", url: "https://example.com", description: "Kickoff at 1:00 PM ET." },
					],
				},
			},
		};
		const out = log.scrub(data, 0);
		expect(out.result.data.results[0].title).toBe("Saints vs. Bengals");
		expect(out.result.data.results[0].description).toBe("Kickoff at 1:00 PM ET.");
		expect(JSON.stringify(out)).not.toContain("[deep]");
	});

	it("keeps the model's answer text", () => {
		const data = {
			result: {
				choices: [{
					message: { role: "assistant", content: "The game starts at 1:00 PM ET." },
				}],
			},
		};
		expect(log.scrub(data, 0).result.choices[0].message.content)
			.toBe("The game starts at 1:00 PM ET.");
	});

	it("redacts secrets at any depth", () => {
		const out = log.scrub({
			headers: { CF_API_TOKEN: "secret" },
			nested: { BRAVE_API_KEY: "secret" },
		}, 0);
		expect(out.headers.CF_API_TOKEN).toBe("***redacted***");
		expect(out.nested.BRAVE_API_KEY).toBe("***redacted***");
	});

	it("falls back to compact JSON past the depth limit", () => {
		let deep = { value: "bottom" };
		for (let i = 0; i < 15; i++) {
			deep = { child: deep };
		}
		const out = log.scrub(deep, 0);
		expect(JSON.stringify(out)).toContain("bottom");
		expect(JSON.stringify(out)).not.toContain("[deep]");
	});

	it("redacts secrets that are only reached by the compact path", () => {
		let deep = { CF_API_TOKEN: "secret" };
		for (let i = 0; i < 15; i++) {
			deep = { child: deep };
		}
		const out = JSON.stringify(log.scrub(deep, 0));
		expect(out).not.toContain("secret");
		expect(out).toContain("***redacted***");
	});

	it("does not recurse forever on a cyclic object", () => {
		const cyclic = { name: "loop" };
		cyclic.self = cyclic;
		expect(() => log.scrub(cyclic, 0)).not.toThrow();
	});
});
