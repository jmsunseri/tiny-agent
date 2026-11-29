import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const http = require("../src/pkjs/agent/http.js");
const websearchModule = require("../src/pkjs/agent/tools/websearch.js");
const websearch = websearchModule.websearch;
const wikipedia = require("../src/pkjs/agent/tools/wikipedia.js");
const tools = require("../src/pkjs/agent/tools/index.js");
const engine = require("../src/pkjs/agent/engine.js");

const originalGet = http.getJson;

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

function wikiResponse(pages) {
	return { query: { pages: pages } };
}

function reply(status, json) {
	return vi.fn(function(url, headers, timeout, callback) {
		callback(null, status, JSON.stringify(json), json);
	});
}

function runSearch(query, prompt) {
	return new Promise(resolve => websearch.run({ query: query }, { prompt: prompt || query }, resolve));
}

afterEach(() => {
	http.getJson = originalGet;
	vi.restoreAllMocks();
});

beforeEach(() => {
	localStorage.clear();
});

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

	it("tells synthesis not to guess when Wikipedia lacks an answer", () => {
		const wikiResult = {
			ok: true,
			data: { source: "wikipedia", results: [{ title: "Paris", description: "Paris is in France." }] },
		};
		const messages = engine.synthesisMessages("what is the capital of France?", websearch, wikiResult);
		expect(messages[0].content).toContain("I searched Wikipedia but nothing came up");
	});
});

describe("web search query anchoring", () => {
	function dateLabel(offset) {
		const date = new Date();
		date.setDate(date.getDate() + offset);
		const months = ["January", "February", "March", "April", "May", "June",
			"July", "August", "September", "October", "November", "December"];
		return `${months[date.getMonth()]} ${date.getDate()} ${date.getFullYear()}`;
	}

	it("anchors 'today' to the user's local date", () => {
		const query = websearchModule.queryFor(
			{ query: "What time is the Saints game today?" },
			{ prompt: "What time is the Saints game today?" },
		);
		expect(query).toBe("What time is the Saints game today? " + dateLabel(0));
	});

	it("anchors 'tomorrow' to tomorrow's local date", () => {
		const query = websearchModule.queryFor(
			{ query: "Saints game tomorrow" },
			{ prompt: "Saints game tomorrow" },
		);
		expect(query).toBe("Saints game tomorrow " + dateLabel(1));
	});

	it("does not add a second date to an explicit query", () => {
		const query = "Saints game today November 29 2026";
		expect(websearchModule.queryFor({ query }, { prompt: query })).toBe(query);
	});

	it("leaves non-time queries alone", () => {
		const query = "official Moddable SDK website";
		expect(websearchModule.queryFor({ query }, { prompt: query })).toBe(query);
	});
});

describe("Wikipedia search", () => {
	it("turns a dictated question into a keyword query", () => {
		expect(wikipedia.searchText("what is the capital of France?")).toBe("capital of France");
		expect(wikipedia.searchText("who is the CEO of Cloudflare")).toBe("CEO of Cloudflare");
		expect(wikipedia.searchText("tell me about the Eiffel Tower")).toBe("Eiffel Tower");
	});

	it("orders the extracts by search rank", () => {
		http.getJson = reply(200, wikiResponse({
			22: { index: 2, title: "Second", extract: "Second extract." },
			11: { index: 1, title: "First", extract: "First extract." },
		}));

		return new Promise(resolve => wikipedia.search("capital of France", (err, data) => {
			expect(err).toBe(null);
			expect(data.results).toEqual([
				{ title: "First", description: "First extract." },
				{ title: "Second", description: "Second extract." },
			]);
			resolve();
		}));
	});

	it("requests CORS-enabled plain-text extracts", async () => {
		let requested = "";
		http.getJson = vi.fn(function(url, headers, timeout, callback) {
			requested = url;
			callback(null, 200, "{}", wikiResponse({ 1: { index: 1, title: "Paris", extract: "Paris is the capital." } }));
		});

		await new Promise(resolve => wikipedia.search("capital of France", resolve));
		expect(requested).toContain("en.wikipedia.org/w/api.php");
		expect(requested).toContain("origin=*");
		expect(requested).toContain("explaintext=1");
		expect(requested).toContain("gsrsearch=capital%20of%20France");
	});

	it("treats a response with no pages as empty", async () => {
		http.getJson = reply(200, { batchcomplete: "" });
		const err = await new Promise(resolve => wikipedia.search("nothing here", error => resolve(error)));
		expect(err.code).toBe("wikipedia-empty");
	});
});

describe("web search provider fallback", () => {
	it("keeps web search available without a Brave key", () => {
		expect(tools.available().some(tool => tool.name === "websearch")).toBe(true);
	});

	it("uses free Wikipedia when no Brave key is configured", async () => {
		http.getJson = reply(200, wikiResponse({
			1: { index: 1, title: "Paris", extract: "Paris is the capital of France." },
		}));

		const found = await runSearch("capital of France");
		expect(found.ok).toBe(true);
		expect(found.data.source).toBe("wikipedia");
		expect(found.data.results[0].title).toBe("Paris");
		expect(found.text).toContain("Wikipedia: Paris");
	});

	it("prefers Brave when a key is configured", async () => {
		localStorage.setItem("clay-settings", JSON.stringify({ BRAVE_API_KEY: "key" }));
		const calls = [];
		http.getJson = vi.fn(function(url, headers, timeout, callback) {
			calls.push(url);
			if (url.indexOf("api.search.brave.com") !== -1) {
				callback(null, 200, "{}", {
					web: { results: [{ title: "Brave result", url: "https://example.com", description: "Current answer." }] },
				});
				return;
			}
			callback(null, 500, "", null);
		});

		const found = await runSearch("current news");
		expect(found.ok).toBe(true);
		expect(found.data.source).toBe("brave");
		expect(calls).toHaveLength(1);
	});

	it("requests and keeps Brave extra snippets for synthesis", async () => {
		localStorage.setItem("clay-settings", JSON.stringify({ BRAVE_API_KEY: "key" }));
		let requested = "";
		http.getJson = vi.fn(function(url, headers, timeout, callback) {
			requested = url;
			callback(null, 200, "{}", {
				web: {
					results: [{
						title: "Saints vs. Bengals",
						url: "https://example.com/game",
						description: "Week 12 matchup.",
						extra_snippets: ["Kickoff is at 1:00 PM ET.", "The game is in Cincinnati."],
					}],
				},
			});
		});

		const found = await runSearch("Saints matchup preview");
		expect(requested).toContain("extra_snippets=true");
		expect(found.data.results[0].extra_snippets).toEqual([
			"Kickoff is at 1:00 PM ET.",
			"The game is in Cincinnati.",
		]);
		const payload = websearch.synthesisData(found);
		expect(payload.results[0].description).toContain("Week 12 matchup.");
		expect(payload.results[0].description).toContain("Kickoff is at 1:00 PM ET.");
	});

	it("adds the ESPN kickoff time when Brave only returns generic schedule pages", async () => {
		localStorage.setItem("clay-settings", JSON.stringify({ BRAVE_API_KEY: "key" }));
		const calls = [];
		const event = {
			id: "401873087",
			name: "New Orleans Saints at Cincinnati Bengals",
			shortName: "NO @ CIN",
			date: "2026-11-29T18:00Z",
			competitions: [{
				competitors: [
					{ team: { displayName: "Cincinnati Bengals", name: "Bengals", shortDisplayName: "Bengals", abbreviation: "CIN" } },
					{ team: { displayName: "New Orleans Saints", name: "Saints", shortDisplayName: "Saints", abbreviation: "NO" } },
				],
				status: { type: { detail: "Sun, November 29th at 1:00 PM EST" } },
			}],
		};
		http.getJson = vi.fn(function(url, headers, timeout, callback) {
			calls.push(url);
			if (url.indexOf("api.search.brave.com") !== -1) {
				callback(null, 200, "{}", {
					web: {
						results: [{
							title: "New Orleans Saints TV Schedule",
							url: "https://example.com/saints",
							description: "Every New Orleans Saints game with the exact channel and kickoff time.",
						}],
					},
				});
				return;
			}
			if (url.indexOf("site.api.espn.com") !== -1) {
				callback(null, 200, "{}", { events: [event] });
				return;
			}
			callback(null, 500, "", null);
		});

		const found = await runSearch("What time is today's New Orleans Saints game?");
		expect(found.ok).toBe(true);
		expect(found.data.results[0].title).toBe("New Orleans Saints at Cincinnati Bengals");
		expect(found.data.results[0].description).toContain("Sun, November 29th at 1:00 PM EST");
		expect(found.data.results[0].description).toContain("your time");
		expect(calls.filter(url => url.indexOf("site.api.espn.com") !== -1).length).toBeGreaterThan(0);
	});

	it("does not call ESPN for a non-time query", async () => {
		localStorage.setItem("clay-settings", JSON.stringify({ BRAVE_API_KEY: "key" }));
		const calls = [];
		http.getJson = vi.fn(function(url, headers, timeout, callback) {
			calls.push(url);
			callback(null, 200, "{}", {
				web: {
					results: [{
						title: "Moddable",
						url: "https://example.com/moddable",
						description: "The Moddable SDK.",
					}],
				},
			});
		});

		const found = await runSearch("official Moddable SDK website");
		expect(found.ok).toBe(true);
		expect(calls.filter(url => url.indexOf("site.api.espn.com") !== -1)).toHaveLength(0);
	});

	it("does not use Wikipedia when Brave returns nothing", async () => {
		localStorage.setItem("clay-settings", JSON.stringify({ BRAVE_API_KEY: "key" }));
		const calls = [];
		http.getJson = vi.fn(function(url, headers, timeout, callback) {
			calls.push(url);
			callback(null, 200, "{}", { web: { results: [] } });
		});

		const found = await runSearch("some impossible topic");
		expect(found.ok).toBe(false);
		expect(found.error).toContain("Brave found no web results");
		expect(calls).toHaveLength(1);
		expect(calls[0]).toContain("api.search.brave.com");
	});

	it("reports a rejected Brave key without using Wikipedia", async () => {
		localStorage.setItem("clay-settings", JSON.stringify({ BRAVE_API_KEY: "key" }));
		const calls = [];
		http.getJson = vi.fn(function(url, headers, timeout, callback) {
			calls.push(url);
			callback(null, 401, "", null);
		});

		const found = await runSearch("current news");
		expect(found.ok).toBe(false);
		expect(found.error).toBe("Brave rejected the API key.");
		expect(calls).toHaveLength(1);
	});

	it("tells the user Wikipedia was searched when it has nothing", async () => {
		http.getJson = reply(200, { batchcomplete: "" });
		const found = await runSearch("some impossible topic");
		expect(found.ok).toBe(false);
		expect(found.error).toContain("I searched Wikipedia but nothing came up");
		expect(found.error).toContain("Brave Search API key");
	});
});
