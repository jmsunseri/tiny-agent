import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { require } from "./helpers.mjs";
const route = require("../src/pkjs/agent/route.js");
const http = require("../src/pkjs/agent/http.js");

const originalGetJson = http.getJson;

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	http.getJson = originalGetJson;
});

function stub(body, status = 200) {
	let requested = "";
	http.getJson = (url, headers, timeout, callback) => {
		requested = url;
		callback(null, status, JSON.stringify(body), body);
	};
	return () => requested;
}

const FROM = { lat: 25.033, lon: 121.5654 };
const TO = { lat: 25.034, lng: 121.565 };

describe("route provider", () => {
	it("uses the foot server for walking and reads metres and seconds", async () => {
		const url = stub({
			code: "Ok",
			routes: [{ distance: 146.9, duration: 117.8 }],
		});
		const found = await new Promise(resolve => {
			route.route("walking", FROM, TO, (err, result) => resolve({ err, result }));
		});
		expect(found.err).toBeNull();
		expect(found.result).toMatchObject({
			distance: 146.9,
			duration: 117.8,
			profile: "walking",
			provider: "OSRM/OpenStreetMap",
		});
		expect(url()).toContain("routing.openstreetmap.de/routed-foot/");
		expect(url()).toContain("121.5654,25.033;121.565,25.034");
	});

	it("uses the car server for driving", async () => {
		const url = stub({
			code: "Ok",
			routes: [{ distance: 112.2, duration: 10.2 }],
		});
		await new Promise(resolve => {
			route.route("driving", FROM, TO, () => resolve());
		});
		expect(url()).toContain("routing.openstreetmap.de/routed-car/");
	});

	it("reports a non-200 response as unavailable", async () => {
		stub({}, 429);
		const found = await new Promise(resolve => {
			route.route("walking", FROM, TO, (err, result) => resolve({ err, result }));
		});
		expect(found.err.code).toBe("route-http");
		expect(found.err.message).toBe("Directions are unavailable right now.");
	});

	it("reports a non-Ok OSRM response as unavailable", async () => {
		stub({ code: "NoRoute", routes: [] });
		const found = await new Promise(resolve => {
			route.route("walking", FROM, TO, (err, result) => resolve({ err, result }));
		});
		expect(found.err.code).toBe("route-empty");
	});

	it("passes a network failure through as a route failure", async () => {
		http.getJson = (url, headers, timeout, callback) => {
			callback({ code: "network", message: "Network request failed." });
		};
		const found = await new Promise(resolve => {
			route.route("walking", FROM, TO, (err, result) => resolve({ err, result }));
		});
		expect(found.err.code).toBe("route-network");
	});
});
