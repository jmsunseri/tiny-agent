import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { require, setClaySettings } from "./helpers.mjs";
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
	vi.useRealTimers();
	vi.restoreAllMocks();
});

beforeEach(() => {
	localStorage.clear();
	websearchModule.resetBraveCooldown();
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

	it("decodes entities and strips tags from snippets", () => {
		const payload = websearch.synthesisData({
			data: {
				results: [{ title: "Network", description: "Gulf Coast Sports &amp; Entertainment <b>Network</b>" }],
			},
		});
		expect(payload.results[0].description).toBe("Gulf Coast Sports & Entertainment Network");
	});

	it("carries the structured evidence list into synthesis", () => {
		const payload = websearch.synthesisData({
			data: {
				results: [{ title: "Osaka vs Tokyo", description: "Tokyo: 13.18 million; Osaka: 2.6 million." }],
				evidence: [
					{ subject: "Osaka", property: "population", value: "2.6 million" },
					{ subject: "Tokyo", property: "population", value: "13.18 million" },
				],
			},
		});
		expect(payload.evidence).toHaveLength(2);
		expect(payload.evidence[0].value).toBe("2.6 million");
		const note = websearch.synthesisNote({
			data: { evidence: payload.evidence },
		});
		expect(note).toContain("evidence list");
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

describe("web search flow hooks", () => {
	it("reuses a usable resolved query without another extraction", () => {
		const ctx = { searchQueries: ["Saints game December 6 2026"], resolvedFacts: { reference: "Saints" } };
		expect(websearch.resolveArgs(ctx)).toEqual({
			args: { query: "Saints game December 6 2026" },
		});
		// The search cursor is web-result flow state now, not a ctx field:
		// resolveArgs must not write onto the shared turn context.
		expect(ctx.searchIndex).toBeUndefined();
	});

	it("asks for chat when no resolved query is usable", () => {
		expect(websearch.resolveArgs({
			searchQueries: ["Saints"],
			resolvedFacts: { reference: "Saints" },
		})).toEqual({ chat: true });
	});

	it("does not intercept a turn with no resolved queries", () => {
		expect(websearch.resolveArgs({ searchQueries: [], resolvedFacts: {} })).toBe(null);
	});

	it("upgrades the fact plan from extracted subject and property", () => {
		localStorage.clear();
		const ctx = { prompt: "Tokyo population?", resolvedFacts: null };
		expect(typeof websearch.onArgsResolved).toBe("function");
		websearch.onArgsResolved({ subject: "Tokyo", property: "population" }, ctx);
		expect(ctx.factPlan.needs[0]).toMatchObject({ subject: "Tokyo" });
	});

	it("recovers a missing query from the prompt", () => {
		expect(websearch.onExtractIssue([{ field: "query" }], { prompt: "who won?" }))
			.toEqual({ args: { query: "who won?" } });
		expect(websearch.onExtractIssue([{ field: "other" }], { prompt: "who won?" })).toBe(null);
	});
});

describe("web search query", () => {
	it("leaves a complete extracted query unchanged", () => {
		const query = "New Orleans Saints game today";
		expect(websearchModule.queryFor({ query }, { prompt: query })).toBe(query);
	});

	it("falls back to the prompt for a short query", () => {
		expect(websearchModule.queryFor(
			{ query: "Pelicans" },
			{ prompt: "Are the New Orleans Pelicans playing today?" },
		)).toBe("Are the New Orleans Pelicans playing today?");
	});
});

describe("Wikipedia query", () => {
	it("builds keywords from the plan instead of the dictated sentence", () => {
		expect(websearchModule.wikipediaQuery({
			subject: "Trey Murphy",
			property: "taller",
			against: "Zion Williamson",
		}, {})).toBe("Trey Murphy taller Zion Williamson");
		expect(websearchModule.wikipediaQuery({
			subject: "Trey Murphy",
			property: "taller",
			against: "Trey Murphy",
		}, {})).toBe("Trey Murphy taller");
		expect(websearchModule.wikipediaQuery({
			query: "capital of France",
		}, {})).toBe("capital of France");
	});

	it("searches each side of a comparison separately", () => {
		expect(websearchModule.wikipediaQueries({
			subject: "Trey Murphy",
			property: "taller",
			against: "Zion Williamson",
		}, {})).toEqual(["Trey Murphy", "Zion Williamson"]);
		expect(websearchModule.wikipediaQueries({
			subject: "Trey Murphy",
			property: "taller",
			against: "Trey Murphy",
		}, {})).toEqual(["Trey Murphy taller"]);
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

	it("resolves and reads both sides of a comparison on Wikipedia", async () => {
		const calls = [];
		http.getJson = vi.fn(function(url, headers, timeout, callback) {
			calls.push(url);
			if (url.indexOf("action=opensearch") !== -1) {
				const query = decodeURIComponent((url.match(/search=([^&]+)/) || [])[1] || "");
				const title = query.indexOf("Trey") !== -1 ? "Trey Murphy III" : "Zion Williamson";
				const json = [query, [title], [""], [""]];
				callback(null, 200, JSON.stringify(json), json);
				return;
			}
			if (url.indexOf("titles=Trey") !== -1) {
				callback(null, 200, "{}", wikiResponse({
					1: { index: 1, title: "Trey Murphy III", extract: "Trey Murphy III is 6-8 (203 cm) tall." },
				}));
				return;
			}
			callback(null, 200, "{}", wikiResponse({
				1: { index: 1, title: "Zion Williamson", extract: "Zion Williamson is 6-6 (198 cm) tall." },
			}));
		});

		const found = await new Promise(resolve => websearch.run({
			query: "Who is taller Trey Murphy or Zion Williamson",
			subject: "Trey Murphy",
			property: "taller",
			against: "Zion Williamson",
		}, { prompt: "Who is taller Trey Murphy or Zion Williamson" }, resolve));

		expect(found.ok).toBe(true);
		expect(found.data.source).toBe("wikipedia");
		expect(found.data.results.map(item => item.title)).toEqual([
			"Trey Murphy III",
			"Zion Williamson",
		]);
		expect(calls).toHaveLength(4);
		expect(calls[0]).toContain("action=opensearch");
		expect(calls[1]).toContain("titles=Trey%20Murphy%20III");
		expect(calls[2]).toContain("action=opensearch");
		expect(calls[3]).toContain("titles=Zion%20Williamson");
	});

	it("fetches both comparison subjects in parallel", async () => {
		const events = [];
		http.getJson = vi.fn(function(url, headers, timeout, callback) {
			events.push(url);
			setTimeout(() => {
				if (url.indexOf("action=opensearch") !== -1) {
					const query = decodeURIComponent((url.match(/search=([^&]+)/) || [])[1] || "");
					const title = query.indexOf("Trey") !== -1 ? "Trey Murphy III" : "Zion Williamson";
					const json = [query, [title], [""], [""]];
					callback(null, 200, JSON.stringify(json), json);
					return;
				}
				if (url.indexOf("titles=Trey") !== -1) {
					callback(null, 200, "{}", wikiResponse({
						1: { index: 1, title: "Trey Murphy III", extract: "Trey Murphy III is 6-8 (203 cm) tall." },
					}));
					return;
				}
				callback(null, 200, "{}", wikiResponse({
					1: { index: 1, title: "Zion Williamson", extract: "Zion Williamson is 6-6 (198 cm) tall." },
				}));
			}, 0);
		});

		const found = await new Promise(resolve => websearch.run({
			query: "Who is taller Trey Murphy or Zion Williamson",
			subject: "Trey Murphy",
			property: "taller",
			against: "Zion Williamson",
		}, { prompt: "Who is taller Trey Murphy or Zion Williamson" }, resolve));

		expect(found.ok).toBe(true);
		expect(found.data.results.map(item => item.title)).toEqual([
			"Trey Murphy III",
			"Zion Williamson",
		]);
		const firstTitle = events.findIndex(url => url.indexOf("titles=") !== -1);
		const searchesBefore = events.slice(0, firstTitle)
			.filter(url => url.indexOf("action=opensearch") !== -1);
		expect(searchesBefore).toHaveLength(2);
	});

	it("serves a repeat Wikipedia lookup from cache", async () => {
		const getJson = reply(200, wikiResponse({
			1: { index: 1, title: "Paris", extract: "Paris is the capital of France." },
		}));
		http.getJson = getJson;
		const first = await runSearch("capital of France");
		const second = await runSearch("capital of France");
		expect(first.ok).toBe(true);
		expect(second.data.results[0].title).toBe("Paris");
		expect(getJson).toHaveBeenCalledTimes(1);
	});

	it("serves a repeat Brave lookup from cache", async () => {
		setClaySettings({ BRAVE_API_KEY: "key" });
		const getJson = vi.fn(function(url, headers, timeout, callback) {
			callback(null, 200, "{}", {
				web: { results: [{ title: "Brave result", url: "https://example.com", description: "Current answer." }] },
			});
		});
		http.getJson = getJson;
		const first = await runSearch("current news");
		const second = await runSearch("current news");
		expect(first.ok).toBe(true);
		expect(second.data.results[0].title).toBe("Brave result");
		expect(getJson).toHaveBeenCalledTimes(1);
	});

	it("prefers Brave when a key is configured", async () => {
		setClaySettings({ BRAVE_API_KEY: "key" });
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
		setClaySettings({ BRAVE_API_KEY: "key" });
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

		const found = await runSearch("Saints game time");
		expect(requested).toContain("extra_snippets=true");
		expect(found.data.results[0].extra_snippets).toEqual([
			"Kickoff is at 1:00 PM ET.",
			"The game is in Cincinnati.",
		]);
		const payload = websearch.synthesisData(found);
		expect(payload.results[0].description).toContain("Week 12 matchup.");
		expect(payload.results[0].description).toContain("Kickoff is at 1:00 PM ET.");
	});

	it("does not use Wikipedia when Brave returns nothing", async () => {
		setClaySettings({ BRAVE_API_KEY: "key" });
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
		setClaySettings({ BRAVE_API_KEY: "key" });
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

	it("falls back to Wikipedia when Brave is rate limited", async () => {
		setClaySettings({ BRAVE_API_KEY: "key" });
		const calls = [];
		http.getJson = vi.fn(function(url, headers, timeout, callback) {
			calls.push(url);
			if (url.indexOf("api.search.brave.com") !== -1) {
				callback(null, 429, "{}", { error: { status: 429, meta: { quota_limit: 2000, quota_current: 2001 } } });
				return;
			}
			callback(null, 200, "{}", wikiResponse({
				1: { index: 1, title: "Paris", extract: "Paris is the capital of France." },
			}));
		});

		const found = await runSearch("capital of France");
		expect(found.ok).toBe(true);
		expect(found.data.source).toBe("wikipedia");
		expect(found.text).toContain("Wikipedia: Paris");
		expect(calls.some(url => url.indexOf("en.wikipedia.org") !== -1)).toBe(true);

		const second = await runSearch("another question");
		expect(second.ok).toBe(true);
		expect(calls.filter(url => url.indexOf("api.search.brave.com") !== -1)).toHaveLength(1);
	});

	it("tells the user Wikipedia was searched when it has nothing", async () => {
		http.getJson = reply(200, { batchcomplete: "" });
		const found = await runSearch("some impossible topic");
		expect(found.ok).toBe(false);
		expect(found.error).toContain("I searched Wikipedia but nothing came up");
		expect(found.error).toContain("Brave Search API key");
	});
});
