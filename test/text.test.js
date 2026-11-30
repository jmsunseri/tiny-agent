import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const text = require("../src/pkjs/agent/text.js");

describe("text sanitizing", () => {
	it("decodes named and numeric entities", () => {
		expect(text.clean("Gulf Coast Sports &amp; Entertainment Network")).toBe(
			"Gulf Coast Sports & Entertainment Network"
		);
		expect(text.clean("It&#x27;s &quot;ready&quot; &lt;now&gt;")).toBe("It's \"ready\" <now>");
	});

	it("strips tags and collapses whitespace", () => {
		expect(text.clean("  <b>Hello</b>\n  world  ")).toBe("Hello world");
	});

	it("leaves unknown entities alone", () => {
		expect(text.clean("A &unknown; B")).toBe("A &unknown; B");
	});
});
