import { afterEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const geocode = require("../src/pkjs/agent/geocode.js");
const http = require("../src/pkjs/agent/http.js");

const originalGetJson = http.getJson;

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

	it("does not return a place without coordinates", async () => {
		stubJson({ results: [{ name: "Nowhere" }] });
		const result = await resolve("Nowhere", "en");
		expect(result.err.code).toBe("no-place");
	});
});
