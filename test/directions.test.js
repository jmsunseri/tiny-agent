import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { require, setClaySettings } from "./helpers.mjs";
const directions = require("../src/pkjs/agent/tools/directions.js");
const places = require("../src/pkjs/agent/tools/places.js");
const route = require("../src/pkjs/agent/route.js");
const location = require("../src/pkjs/location.js");
const history = require("../src/pkjs/agent/history.js");
const templates = require("../src/pkjs/agent/templates.js");
const tools = require("../src/pkjs/agent/tools/index.js");

const HERE = { lat: 25.0478, lon: 121.517 };
const PLACE = {
	name: "Starbucks",
	address: "123 Main St",
	lat: 25.0480,
	lng: 121.5171,
};

const originalRoute = route.route;
const originalLocationTool = places.location.run;
const originalLocation = location.request;

afterEach(() => {
	route.route = originalRoute;
	places.location.run = originalLocationTool;
	location.request = originalLocation;
});

beforeEach(() => {
	localStorage.clear();
	location.request = callback => callback(null, HERE);
});

function stubNearby(place = PLACE) {
	let called = null;
	places.location.run = (args, ctx, callback) => {
		called = args;
		callback({ ok: true, data: { places: [place] } });
	};
	return () => called;
}

function stubRoute(distance = 131, duration = 120) {
	let seen = null;
	route.route = (profile, from, to, callback) => {
		seen = { profile, from, to };
		callback(null, { distance, duration, profile, provider: "OSRM/OpenStreetMap" });
	};
	return () => seen;
}

function run(args, ctx) {
	return new Promise(resolve => {
		directions.directions.run(args || {}, ctx || {}, resolve);
	});
}

describe("directions availability", () => {
	it("is hidden until the alpha toggle is on", () => {
		setClaySettings({});
		expect(tools.get("directions")).toBeNull();
		setClaySettings({ NEARBY_ALPHA: true });
		expect(tools.get("directions").name).toBe("directions");
	});
});

describe("directions request", () => {
	it("finds the requested place and defaults to walking", async () => {
		const nearby = stubNearby();
		const routed = stubRoute();
		const result = await run({ query: "Starbucks" });
		expect(result.ok).toBe(true);
		expect(nearby()).toMatchObject({ query: "Starbucks", mode: "nearby" });
		expect(routed()).toMatchObject({ profile: "walking", from: HERE, to: PLACE });
		expect(result.data).toMatchObject({
			travel_mode: "walking",
			distance: 131,
			duration: 120,
			distance_text: "131 m",
			duration_text: "2 min",
		});
	});

	it("uses the remembered place for a follow-up with no new query", async () => {
		history.setPlaceFact(PLACE);
		let nearbyCalled = false;
		places.location.run = () => {
			nearbyCalled = true;
		};
		const routed = stubRoute(131, 120);
		const result = await run({ travel_mode: "driving" });
		expect(nearbyCalled).toBe(false);
		expect(routed()).toMatchObject({ profile: "driving", to: PLACE });
		expect(result.data.travel_mode).toBe("driving");
	});

	it("refuses a named search area", async () => {
		const result = await run({ query: "coffee", scope: "named_place" });
		expect(result.ok).toBe(false);
		expect(result.error).toBe("I can only give directions to places near you.");
	});

	it("asks again when there is no remembered place", async () => {
		const result = await run({ travel_mode: "driving" });
		expect(result.ok).toBe(false);
		expect(result.error).toBe("I don't know which place you mean.");
	});

	it("reports a route failure as unavailable", async () => {
		stubNearby();
		route.route = (profile, from, to, callback) => {
			callback({ code: "route-network", message: "Directions are unavailable right now." });
		};
		const result = await run({ query: "Starbucks" });
		expect(result.ok).toBe(false);
		expect(result.error).toBe("Directions are unavailable right now.");
	});

	it("uses imperial distance when the preference says so", async () => {
		stubNearby();
		stubRoute(131, 120);
		const result = await run({ query: "Starbucks" }, { units: "imperial" });
		expect(result.data.distance_text).toBe("430 ft");
	});
});

describe("route cache", () => {
	it("serves a repeat route for the same endpoints without a second fetch", async () => {
		const http = require("../src/pkjs/agent/http.js");
		const originalGetJson = http.getJson;
		let fetches = 0;
		http.getJson = (url, headers, timeout, callback) => {
			fetches++;
			callback(null, 200, "{}", { code: "Ok", routes: [{ distance: 500, duration: 420 }] });
		};
		const ask = (profile, from) => new Promise(resolve =>
			route.route(profile, from, PLACE, (err, found) => resolve({ err, found })));
		try {
			const first = await ask("walking", HERE);
			const second = await ask("walking", { lat: HERE.lat + 0.0004, lon: HERE.lon });
			const driving = await ask("driving", HERE);
			expect(first.found).toMatchObject({ distance: 500, duration: 420, profile: "walking" });
			expect(second.found).toEqual(first.found);
			expect(driving.found.profile).toBe("driving");
			expect(fetches).toBe(2);
		} finally {
			http.getJson = originalGetJson;
		}
	});
});

describe("directions reply", () => {
	it("names the place, street, distance and walking time", () => {
		const reply = templates.forTool("directions", { query: "Starbucks" }, {
			ok: true,
			data: {
				place: { name: "Starbucks", address: "123 Main St", street: "123 Main St" },
				travel_mode: "walking",
				distance_text: "131 m",
				duration_text: "2 min",
				attribution: "courtesy Google Maps; © OpenStreetMap contributors",
			},
		});
		expect(reply.text).toBe("Starbucks is 131 m away @ 123 Main St, 2 min walk.");
		expect(reply.attribution).toBe("courtesy Google Maps; © OpenStreetMap contributors");
	});

	it("says drive for driving directions", () => {
		const reply = templates.forTool("directions", {}, {
			ok: true,
			data: {
				place: { name: "Starbucks", address: "123 Main St" },
				travel_mode: "driving",
				distance_text: "131 m",
				duration_text: "1 min",
				attribution: "courtesy Google Maps; © OpenStreetMap contributors",
			},
		});
		expect(reply.text).toContain(", 1 min drive.");
		expect(reply.attribution).toContain("OpenStreetMap contributors");
	});

	it("omits the @ section when there is no address", () => {
		const reply = templates.forTool("directions", {}, {
			ok: true,
			data: {
				place: { name: "Starbucks" },
				travel_mode: "walking",
				distance_text: "131 m",
				duration_text: "2 min",
			},
		}).text;
		expect(reply).toBe("Starbucks is 131 m away, 2 min walk.");
	});
});
