import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { require } from "./helpers.mjs";
const geocode = require("../src/pkjs/agent/geocode.js");
const http = require("../src/pkjs/agent/http.js");

const originalGetJson = http.getJson;

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	http.getJson = originalGetJson;
});

function stubJson(body, status = 200) {
	let requested = "";
	http.getJson = (url, headers, timeout, callback) => {
		requested = url;
		callback(null, status, JSON.stringify(body), body);
	};
	return () => requested;
}

function resolve(query, language) {
	return new Promise(done => {
		geocode.resolve(query, language, (err, place) => done({ err, place }));
	});
}

describe("geocode", () => {
	it("returns the first matching place and asks in the requested language", async () => {
		const url = stubJson({
			results: [{ name: "Taipei", latitude: 25.033, longitude: 121.5654 }],
		});
		const result = await resolve("Taipei", "zh_TW");
		expect(result.err).toBeNull();
		expect(result.place).toEqual({ lat: 25.033, lon: 121.5654, label: "Taipei" });
		expect(url()).toContain("name=Taipei");
		expect(url()).toContain("language=zh-TW");
	});

	it("keeps the old two-argument form working for weather callers", async () => {
		stubJson({ results: [{ name: "Paris", latitude: 48.85, longitude: 2.35 }] });
		const err = await new Promise(done => {
			geocode.resolve("Paris", error => done(error));
		});
		expect(err).toBeNull();
	});

	it("falls back to English when no language is given", async () => {
		const url = stubJson({ results: [{ name: "Paris", latitude: 48.85, longitude: 2.35 }] });
		await resolve("Paris", "");
		expect(url()).toContain("language=en");
	});

	it("reports no result as no-place", async () => {
		stubJson({ results: [] });
		const result = await resolve("Atlantis", "en");
		expect(result.err.code).toBe("no-place");
		expect(result.err.message).toContain("couldn't find");
	});

	it("reports a non-200 answer separately from a missing place", async () => {
		stubJson({}, 503);
		const result = await resolve("Paris", "en");
		expect(result.err.code).toBe("geocode-http");
		expect(result.err.status).toBe(503);
	});

	it("passes a network error through unchanged", async () => {
		http.getJson = (url, headers, timeout, callback) => {
			callback({ code: "network", message: "Network request failed." });
		};
		const result = await resolve("Paris", "en");
		expect(result.err.code).toBe("network");
	});

	it("serves a repeat lookup from cache without a second request", async () => {
		const getJson = vi.fn((url, headers, timeout, callback) => {
			callback(null, 200, "{}", { results: [{ name: "Paris", latitude: 48.85, longitude: 2.35 }] });
		});
		http.getJson = getJson;
		const first = await resolve("Paris", "en");
		const second = await resolve("  paris ", "en");
		expect(first.place).toEqual({ lat: 48.85, lon: 2.35, label: "Paris" });
		expect(second.place).toEqual(first.place);
		expect(getJson).toHaveBeenCalledTimes(1);
	});

	it("does not cache a failed lookup", async () => {
		const getJson = vi.fn((url, headers, timeout, callback) => {
			callback(null, 200, "{}", { results: [] });
		});
		http.getJson = getJson;
		await resolve("Atlantis", "en");
		await resolve("Atlantis", "en");
		expect(getJson).toHaveBeenCalledTimes(2);
	});

	it("does not return a place without coordinates", async () => {
		stubJson({ results: [{ name: "Nowhere" }] });
		const result = await resolve("Nowhere", "en");
		expect(result.err.code).toBe("no-place");
	});
});
