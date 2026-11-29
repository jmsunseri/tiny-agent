import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const http = require("../src/pkjs/agent/http.js");
const sports = require("../src/pkjs/agent/tools/sports.js");
const history = require("../src/pkjs/agent/history.js");

const originalGet = http.getJson;

const pelicans = {
	type: "team",
	id: "3",
	sport: "basketball",
	league: "nba",
	name: "Pelicans",
	displayName: "New Orleans Pelicans",
};

function schedule(events) {
	return { events };
}

function event(date, opponent, status) {
	return {
		date,
		name: "New Orleans Pelicans at " + opponent,
		competitions: [{
			status: { type: { description: status || "Scheduled" } },
			competitors: [
				{ team: { id: "3", displayName: "New Orleans Pelicans" } },
				{ team: { id: "99", displayName: opponent } },
			],
		}],
	};
}

function reply(status, body) {
	return function(url, headers, timeout, callback) {
		callback(null, status, JSON.stringify(body), body);
	};
}

beforeEach(() => {
	localStorage.clear();
	history.clear();
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-11-30T04:03:53+08:00"));
});

afterEach(() => {
	http.getJson = originalGet;
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("sports schedule", () => {
	it("answers whether the team plays today and stores the local time", async () => {
		http.getJson = vi.fn(function(url, headers, timeout, callback) {
			if (url.indexOf("/search") !== -1) {
				callback(null, 200, "", { items: [{ type: "athlete", id: "1" }, pelicans] });
				return;
			}
			callback(null, 200, "", schedule([
				event("2026-11-29T23:00:00Z", "Portland Trail Blazers"),
				event("2026-12-01T03:00:00Z", "Sacramento Kings"),
			]));
		});

		const result = await new Promise(resolve => sports.sports.run({ team: "Pelicans" }, {}, resolve));

		expect(result.ok).toBe(true);
		expect(result.text).toBe("The Pelicans play the Portland Trail Blazers today at 7:00 AM.");
		expect(history.getTimeFact()).toEqual({
			time: "7:00 AM",
			zone: "+08:00",
			local: "Monday, November 30 at 7:00 AM (+08:00)",
		});
	});

	it("answers the next game when there is nothing today", async () => {
		http.getJson = vi.fn(function(url, headers, timeout, callback) {
			if (url.indexOf("/search") !== -1) {
				callback(null, 200, "", { items: [pelicans] });
				return;
			}
			callback(null, 200, "", schedule([
				event("2026-12-01T03:00:00Z", "Sacramento Kings"),
			]));
		});

		const result = await new Promise(resolve => sports.sports.run({ team: "Pelicans" }, {}, resolve));

		expect(result.ok).toBe(true);
		expect(result.text).toBe("The Pelicans next play the Sacramento Kings on Tuesday, December 1 at 11:00 AM.");
	});

	it("skips a finished game when picking the next one", () => {
		const picked = sports.pickEvents([
			event("2026-11-29T23:00:00Z", "Denver Nuggets", "Final"),
			event("2026-12-01T03:00:00Z", "Sacramento Kings"),
		], "3", new Date("2026-11-30T04:03:53+08:00").getTime(), 480);
		expect(picked.next.opponent).toBe("Sacramento Kings");
		expect(picked.today.opponent).toBe("Denver Nuggets");
	});

	it("asks which team when the extractor gives none", async () => {
		const result = await new Promise(resolve => sports.sports.run({}, {}, resolve));
		expect(result).toEqual({ ok: false, error: "Which team?" });
	});

	it("reports a search failure instead of guessing", async () => {
		http.getJson = reply(500, null);
		const result = await new Promise(resolve => sports.sports.run({ team: "Pelicans" }, {}, resolve));
		expect(result.ok).toBe(false);
		expect(result.error).toContain("could not");
	});
});
