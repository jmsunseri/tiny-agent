import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { require, setClaySettings } from "./helpers.mjs";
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
	setClaySettings({ BRAVE_API_KEY: "key" });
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

describe("schedule table text", () => {
	it("reads an ESPN row and uses Eastern time when the page prints none", () => {
		const events = eventLookup.scheduleEvents(
			"Thu, Dec 10 @ Brooklyn 7:30 PM Tickets as low as $11 Sun, Dec 13 @ Sacramento 9:00 PM",
			"https://www.espn.com/nba/team/schedule/_/name/no/new-orleans-pelicans",
			"New Orleans Pelicans",
			Date.parse("2026-12-09T00:00:00Z")
		);
		expect(events).toHaveLength(2);
		expect(events[0].other).toBe("Brooklyn");
		expect(events[0].sourceKind).toBe("text");
		expect(events[0].when).toBe(Date.parse("2026-12-11T00:30:00Z"));
		expect(events[1].other).toBe("Sacramento");
	});

	it("keeps the printed CBS zone and picks the other team", () => {
		const events = eventLookup.scheduleEvents(
			"Mon. Dec 7, 7:00 PM CST Mon. Dec 7 Final Warriors 120 Pelicans 119 " +
			"Thu. Dec 10, 6:30 PM CST Away Pelicans ( 7 - 17 ) Nets ( 7 - 15 )",
			"https://www.cbssports.com/nba/teams/no/new-orleans-pelicans/schedule/",
			"New Orleans Pelicans",
			Date.parse("2026-12-09T00:00:00Z")
		);
		expect(events).toHaveLength(1);
		expect(events[0].other).toBe("Nets");
		expect(events[0].when).toBe(Date.parse("2026-12-11T00:30:00Z"));
	});

	it("reads the NBA.com row without record parentheses", () => {
		const events = eventLookup.scheduleEvents(
			"Mon , Dec 7 7:00 PM Home Warriors Smoothie King Center " +
			"Thu , Dec 10 7:30 PM Away Brooklyn Nets Barclays Center",
			"https://www.nba.com/pelicans/schedule",
			"New Orleans Pelicans",
			Date.parse("2026-12-09T00:00:00Z")
		);
		expect(events).toHaveLength(1);
		expect(events[0].other).toBe("Brooklyn Nets");
		expect(events[0].when).toBe(Date.parse("2026-12-11T00:30:00Z"));
	});

	it("reads a later row when it is the only future game", () => {
		const events = eventLookup.scheduleEvents(
			"Sun. Dec 13, 8:00 PM CST Away Pelicans ( 7 - 17 ) Kings ( 2 - 20 )",
			"https://www.cbssports.com/nba/teams/no/new-orleans-pelicans/schedule/",
			"New Orleans Pelicans",
			Date.parse("2026-12-09T00:00:00Z")
		);
		expect(events).toHaveLength(1);
		expect(events[0].other).toBe("Kings");
		expect(events[0].when).toBe(Date.parse("2026-12-14T02:00:00Z"));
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

	it("reads both candidate pages in parallel and picks the earliest event", async () => {
		const started = [];
		const pendingCallbacks = {};
		pageextract.extract = vi.fn(function(url, callback) {
			started.push(url);
			pendingCallbacks[url] = callback;
		});

		const foundPromise = new Promise(resolve => eventLookup.lookup(
			[{ url: "https://a.example" }, { url: "https://b.example" }],
			"New Orleans Saints",
			(err, value) => resolve(value)
		));
		// Both fetches are in flight before either page completes.
		expect(started).toEqual(["https://a.example", "https://b.example"]);

		pendingCallbacks["https://b.example"](null, {
			title: "B schedule",
			text: "",
			events: pageextract.collectEvents(jsonld(game({ startDate: "2026-12-08T18:00:00" }))),
		});
		pendingCallbacks["https://a.example"](null, {
			title: "A schedule",
			text: "",
			events: pageextract.collectEvents(jsonld(game({ startDate: "2026-12-20T18:00:00" }))),
		});

		const found = await foundPromise;
		expect(found.sourceUrl).toBe("https://b.example");
		expect(found.event.when).toBeLessThan(Date.parse("2026-12-20T18:00:00"));
	});

	it("reads a schedule table when the page has no Event JSON-LD", async () => {
		pageextract.extract = vi.fn(function(url, callback) {
			callback(null, {
				title: "Pelicans schedule",
				text: "Thu, Dec 10 @ Brooklyn 7:30 PM Sun, Dec 13 @ Sacramento 9:00 PM",
				events: [],
			});
		});

		const found = await new Promise(resolve => eventLookup.lookup(
			[{ url: "https://www.espn.com/nba/team/schedule/_/name/no/new-orleans-pelicans" }],
			"New Orleans Pelicans",
			(err, value) => resolve(value)
		));
		expect(found.event.other).toBe("Brooklyn");
		expect(found.event.sourceKind).toBe("text");
		expect(found.event.when).toBe(Date.parse("2026-12-11T00:30:00Z"));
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
		// Event mode travels on the result, not on the shared turn ctx.
		expect(result.data.eventMode).toBe(true);
		expect(ctx.eventMode).toBeUndefined();
	});
});

describe("tool registry", () => {
	it("offers event lookup through websearch, not a separate tool", () => {
		expect(tools.available().some(tool => tool.name === "websearch")).toBe(true);
		expect(tools.available().some(tool => tool.name === "events")).toBe(false);
		expect(tools.criteria().websearch).toContain("next scheduled game");
	});
});
