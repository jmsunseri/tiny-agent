import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const eventLookup = require("../src/pkjs/agent/event-lookup.js");
const pageextract = require("../src/pkjs/agent/tools/pageextract.js");
const websearchModule = require("../src/pkjs/agent/tools/websearch.js");
const history = require("../src/pkjs/agent/history.js");
const http = require("../src/pkjs/agent/http.js");
const tools = require("../src/pkjs/agent/tools/index.js");

const originalGetJson = http.getJson;
const originalExtract = pageextract.extract;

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

function braveResponse(results) {
	return vi.fn(function(url, headers, timeout, callback) {
		callback(null, 200, "{}", { web: { results: results } });
	});
}

function runSearch(query, prompt, ctx) {
	return new Promise(resolve => websearchModule.websearch.run(
		{ query: query },
		Object.assign({ prompt: prompt || query }, ctx || {}),
		resolve
	));
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-11-30T07:30:00Z"));
	localStorage.clear();
	localStorage.setItem("clay-settings", JSON.stringify({ BRAVE_API_KEY: "key" }));
	websearchModule.resetBraveCooldown();
	history.clear();
});

afterEach(() => {
	http.getJson = originalGetJson;
	pageextract.extract = originalExtract;
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("event prompt detection", () => {
	it("recognises next-game and next-concert questions", () => {
		expect(eventLookup.isEventPrompt("who do the Saints play next?")).toBe(true);
		expect(eventLookup.isEventPrompt("when do the Lakers play next?")).toBe(true);
		expect(eventLookup.isEventPrompt("when is the next Pearl Jam concert?")).toBe(true);
		expect(eventLookup.isEventPrompt("where is that game?")).toBe(false);
	});

	it("does not treat ordinary lookups as events", () => {
		expect(eventLookup.isEventPrompt("what is the capital of France?")).toBe(false);
		expect(eventLookup.isEventPrompt("when is the next election?")).toBe(false);
		expect(eventLookup.isEventPrompt("latest news about the NBA")).toBe(false);
	});

	it("uses the full request when the subject is one ambiguous word", () => {
		expect(eventLookup.eventQuery(
			{ subject: "Saints", query: "who do the Saints play next?" },
			{}
		)).toBe("who do the Saints play next? schedule");
		expect(eventLookup.eventQuery(
			{ subject: "Pearl Jam", query: "when is the next Pearl Jam concert?" },
			{}
		)).toBe("Pearl Jam schedule");
	});
});

describe("event JSON-LD", () => {
	it("collects future and past events with teams and venue", () => {
		const events = pageextract.collectEvents(jsonld([
			game({ startDate: "2026-11-01T18:00:00" }),
			game({
				startDate: "2026-12-13T18:00:00",
				name: "New Orleans Saints vs Carolina Panthers",
				awayTeam: { name: "Carolina Panthers" },
				location: { name: "Bank of America Stadium" },
			}),
		]));
		expect(events).toHaveLength(2);
		expect(events[1].name).toBe("New Orleans Saints vs Carolina Panthers");
		expect(events[1].teams).toEqual(["New Orleans Saints", "Carolina Panthers"]);
		expect(events[1].venue).toBe("Bank of America Stadium");
	});

	it("picks the earliest future event and names the opponent", () => {
		const events = pageextract.collectEvents(jsonld([
			game({ startDate: "2026-11-01T18:00:00" }),
			game({ startDate: "2026-12-13T18:00:00" }),
			game({
				startDate: "2026-12-20T18:00:00",
				name: "New Orleans Saints vs Atlanta Falcons",
				awayTeam: { name: "Atlanta Falcons" },
			}),
		]));
		const event = eventLookup.firstFutureEvent(
			events,
			"New Orleans Saints",
			Date.parse("2026-12-09T00:00:00Z")
		);
		expect(event.other).toBe("Green Bay Packers");
		expect(event.when).toBe(Date.parse("2026-12-13T18:00:00Z"));
		expect(event.venue).toBe("Caesars Superdome");
	});

	it("reads zone-less schema dates as UTC and keeps an explicit offset", () => {
		const events = pageextract.collectEvents(jsonld([
			game({ startDate: "2026-12-06T18:00:00" }),
			game({ startDate: "2026-12-06T18:00:00-05:00" }),
		]));
		expect(events[0].when).toBe(Date.parse("2026-12-06T18:00:00Z"));
		expect(events[1].when).toBe(Date.parse("2026-12-06T23:00:00Z"));
	});

	it("returns no event when every record is in the past", () => {
		const events = pageextract.collectEvents(jsonld([
			game({ startDate: "2026-11-01T18:00:00" }),
		]));
		expect(eventLookup.firstFutureEvent(
			events,
			"New Orleans Saints",
			Date.parse("2026-12-09T00:00:00Z")
		)).toBe(null);
	});
});

describe("event lookup", () => {
	it("skips a page it cannot read and uses the next one", async () => {
		const urls = ["https://a.example", "https://b.example"];
		pageextract.extract = vi.fn(function(url, callback) {
			if (url === "https://a.example") {
				callback({ code: "page-http", message: "blocked" });
				return;
			}
			callback(null, {
				title: "Saints schedule",
				text: "",
				events: pageextract.collectEvents(jsonld(game())),
			});
		});

		const found = await new Promise(resolve => eventLookup.lookup(
			urls.map(url => ({ url: url })),
			"New Orleans Saints",
			(err, value) => resolve(value)
		));
		expect(found.sourceUrl).toBe("https://b.example");
		expect(found.event.other).toBe("Green Bay Packers");
	});

	it("remembers the event so a follow-up can read the venue", () => {
		const events = pageextract.collectEvents(jsonld(game()));
		const event = eventLookup.firstFutureEvent(
			events,
			"New Orleans Saints",
			Date.parse("2026-11-30T00:00:00Z")
		);
		eventLookup.remember(event, {
			prompt: "who do the Saints play next?",
			resolvedFacts: { reference: "New Orleans Saints" },
		}, "https://example.com/schedule", "New Orleans Saints");
		const fact = history.getEventFact();
		expect(fact.reference).toBe("New Orleans Saints");
		expect(fact.sourceKind).toBe("jsonld");
		expect(fact.results[0].description).toContain("Caesars Superdome");
		expect(fact.timestamp).toBe(event.when);
		const time = history.getTimeFact();
		expect(time.local).toBe(fact.local);
		expect(time.time).toMatch(/^\d{1,2}:\d{2} (AM|PM)$/);
		expect(time.zone).toMatch(/^[+-]\d{2}:\d{2}$/);
	});
});

describe("web search event mode", () => {
	it("answers from a structured schedule before the snippet controller", async () => {
		http.getJson = braveResponse([{
			title: "Saints schedule",
			url: "https://example.com/schedule",
			description: "Upcoming games.",
		}]);
		pageextract.extract = vi.fn(function(url, callback) {
			callback(null, {
				title: "Saints schedule",
				text: "",
				events: pageextract.collectEvents(jsonld(game())),
			});
		});

		const result = await new Promise(resolve => websearchModule.websearch.run(
			{ query: "who do the Saints play next?", subject: "Saints" },
			{ prompt: "who do the Saints play next?" },
			resolve
		));
		expect(result.ok).toBe(true);
		expect(result.data.source).toBe("event");
		expect(result.data.event.other).toBe("Green Bay Packers");
		expect(result.text).toContain("Next: Green Bay Packers");
		expect(result.text).toContain("at Caesars Superdome");
		expect(pageextract.extract).toHaveBeenCalledTimes(1);
	});

	it("falls back to snippets when no page has a future event", async () => {
		http.getJson = braveResponse([{
			title: "Saints schedule",
			url: "https://example.com/schedule",
			description: "Next game is December 13.",
		}]);
		pageextract.extract = vi.fn(function(url, callback) {
			callback(null, {
				title: "Saints schedule",
				text: "",
				events: [],
			});
		});

		const ctx = { prompt: "who do the Saints play next?" };
		const result = await new Promise(resolve => websearchModule.websearch.run(
			{ query: "who do the Saints play next?" },
			ctx,
			resolve
		));
		expect(result.ok).toBe(true);
		expect(result.data.source).toBe("brave");
		expect(ctx.eventMode).toBe(true);
	});
});

describe("tool registry", () => {
	it("offers event lookup through websearch, not a separate tool", () => {
		expect(tools.available().some(tool => tool.name === "websearch")).toBe(true);
		expect(tools.available().some(tool => tool.name === "events")).toBe(false);
		expect(tools.criteria().websearch).toContain("next scheduled game");
	});
});
