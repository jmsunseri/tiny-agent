import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const eventsModule = require("../src/pkjs/agent/tools/events.js");
const replies = require("../src/pkjs/agent/replies.js");
const websearch = require("../src/pkjs/agent/tools/websearch.js");
const http = require("../src/pkjs/agent/http.js");

const tool = eventsModule.events;
const originalBrave = websearch.braveSearch;
const originalGetText = http.getText;

function jsonld(value) {
	return `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
}

function game(overrides) {
	return Object.assign({
		"@context": "https://schema.org",
		"@type": "SportsEvent",
		name: "Green Bay Packers vs New Orleans Saints",
		startDate: "2026-12-06T18:00:00",
		homeTeam: { "@type": "SportsTeam", name: "New Orleans Saints" },
		awayTeam: { "@type": "SportsTeam", name: "Green Bay Packers" },
		location: { "@type": "Place", name: "Caesars Superdome" },
	}, overrides || {});
}

function run(args) {
	return new Promise(resolve => tool.run(args, {}, resolve));
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-11-30T07:30:00Z"));
});

afterEach(() => {
	websearch.braveSearch = originalBrave;
	http.getText = originalGetText;
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("events tool flow hooks", () => {
	it("falls back to web search when the structured page cannot answer", () => {
		expect(tool.onFailure({ ok: false, error: "no page" })).toEqual({ tool: "websearch" });
	});

	it("reuses a resolved reference instead of extracting again", () => {
		expect(tool.resolveArgs({ resolvedFacts: { reference: "New Orleans Saints" } }))
			.toEqual({ args: { subject: "New Orleans Saints" } });
	});

	it("lets the extractor run when there is no resolved reference", () => {
		expect(tool.resolveArgs({ resolvedFacts: {} })).toBe(null);
	});
});

describe("events tool", () => {
	it("picks the earliest future event from the page's JSON-LD", async () => {
		websearch.braveSearch = vi.fn(function(query, callback) {
			callback(null, [{ url: "https://example.com/schedule" }]);
		});
		http.getText = vi.fn(function(url, headers, timeout, callback) {
			callback(null, 200, jsonld([
				game({ startDate: "2026-11-01T18:00:00" }),
				game({
					startDate: "2026-12-13T18:00:00",
					name: "New Orleans Saints vs Carolina Panthers",
					awayTeam: { name: "Carolina Panthers" },
					location: { name: "Bank of America Stadium" },
				}),
				game(),
			]), null);
		});

		const result = await run({ subject: "New Orleans Saints" });

		expect(result.ok).toBe(true);
		expect(result.data.event.other).toBe("Green Bay Packers");
		expect(result.data.event.venue).toBe("Caesars Superdome");
		expect(result.text).toContain("Next: Green Bay Packers");
		expect(result.text).toContain("at Caesars Superdome");
		expect(websearch.braveSearch.mock.calls[0][0]).toBe("New Orleans Saints schedule");
	});

	it("treats a zone-less startDate as UTC and keeps an explicit offset", () => {
		expect(eventsModule.eventDate("2026-12-06T18:00:00"))
			.toBe(Date.parse("2026-12-06T18:00:00Z"));
		expect(eventsModule.eventDate("2026-12-06T18:00:00-05:00"))
			.toBe(Date.parse("2026-12-06T23:00:00Z"));
		expect(eventsModule.eventDate("2027-01-06"))
			.toBe(Date.parse("2027-01-06T00:00:00Z"));
	});

	it("skips a page it cannot read and uses the next one", async () => {
		websearch.braveSearch = function(query, callback) {
			callback(null, [{ url: "https://a.example" }, { url: "https://b.example" }]);
		};
		let call = 0;
		http.getText = function(url, headers, timeout, callback) {
			call++;
			if (call === 1) {
				callback({ code: "network", message: "blocked" }, 0, "", null);
				return;
			}
			callback(null, 200, jsonld(game()), null);
		};

		const result = await run({ subject: "New Orleans Saints" });

		expect(result.ok).toBe(true);
		expect(result.data.source).toBe("https://b.example");
	});

	it("reports no upcoming events when the page lists only past events", async () => {
		websearch.braveSearch = function(query, callback) {
			callback(null, [{ url: "https://example.com/schedule" }]);
		};
		http.getText = function(url, headers, timeout, callback) {
			callback(null, 200, jsonld(game({ startDate: "2026-11-01T18:00:00" })), null);
		};

		const result = await run({ subject: "New Orleans Saints" });

		expect(result.ok).toBe(true);
		expect(result.data).toEqual({ event: null });
		expect(replies.lists.noEvents).toContain(result.text);
	});

	it("fails when no page could be read", async () => {
		websearch.braveSearch = function(query, callback) {
			callback(null, [{ url: "https://example.com/schedule" }]);
		};
		http.getText = function(url, headers, timeout, callback) {
			callback({ code: "network", message: "blocked" }, 0, "", null);
		};

		const result = await run({ subject: "New Orleans Saints" });

		expect(result.ok).toBe(false);
		expect(result.error).toContain("schedule");
	});

	it("is offered to the router but not to the chat model", () => {
		localStorage.setItem("clay-settings", JSON.stringify({ BRAVE_API_KEY: "key" }));
		const tools = require("../src/pkjs/agent/tools/index.js");
		expect(tools.criteria().events).toBeTruthy();
		expect(tools.chatTools().some(schema => schema.name === "events")).toBe(false);
	});

	it("prefers the full resolved reference over a short subject", () => {
		expect(eventsModule.subjectOf(
			{ subject: "Saints" },
			{ resolvedFacts: { reference: "New Orleans Saints" } }
		)).toBe("New Orleans Saints");
		expect(eventsModule.subjectOf(
			{},
			{ resolvedFacts: { reference: "New Orleans Saints" } }
		)).toBe("New Orleans Saints");
	});
});
