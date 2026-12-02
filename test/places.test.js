import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const places = require("../src/pkjs/agent/tools/places.js");
const http = require("../src/pkjs/agent/http.js");
const geocode = require("../src/pkjs/agent/geocode.js");
const location = require("../src/pkjs/location.js");
const templates = require("../src/pkjs/agent/templates.js");

const HERE = { lat: 25.0478, lon: 121.517 };

// A real response captured from Google's place search, cut down to four places.
// The field offsets in it are the ones the parser depends on, so this fixture
// is the contract test for the payload layout.
const CAPTURED = readFileSync(
	join(dirname(fileURLToPath(import.meta.url)), "fixtures/places-search.json"),
	"utf8"
);
const PREFIXED = ")]}'\n" + CAPTURED;

const originalGetText = http.getText;
const originalGeocode = geocode.resolve;
const originalLocation = location.request;

afterEach(() => {
	http.getText = originalGetText;
	geocode.resolve = originalGeocode;
	location.request = originalLocation;
});

// test/setup.js gives every test file a shared memory localStorage, so the
// ten-minute cache would otherwise leak results from one case into the next.
beforeEach(() => {
	localStorage.clear();
});

// Node has no localStorage, so the cache is inert here: every run fetches.
function stubResponse(body, status = 200) {
	let requested = "";
	http.getText = (url, headers, timeout, callback) => {
		requested = url;
		callback(null, status, body);
	};
	return () => requested;
}

function runTool(args, ctx) {
	return new Promise(resolve => {
		places.nearby.run(args || {}, ctx || {}, resolve);
	});
}

describe("nearby place parsing", () => {
	it("reads the places out of the captured payload", () => {
		const parsed = places.parsePlaces(PREFIXED);
		expect(parsed).toHaveLength(4);
		expect(parsed[0].name).toContain("OROMO");
		expect(parsed[0].rating).toBe(4.3);
		expect(parsed[0].reviews).toBe(6579);
		expect(parsed[0].lat).toBe(25.044403);
		expect(parsed[0].lng).toBe(121.5159776);
		expect(parsed[0].address).toContain("南陽街26號");
		expect(parsed[0].placeId).toMatch(/^0x/);
	});

	it("fails rather than inventing places when the body is a captcha page", () => {
		expect(places.parsePlaces("<html><body>unusual traffic</body></html>")).toBeNull();
		expect(places.parsePlaces("")).toBeNull();
	});
});

describe("nearby request", () => {
	it("sends the centre and window size in the viewport blob", () => {
		const url = places.searchUrl("coffee", HERE.lat, HERE.lon, { language: "en-US" });
		expect(url).toContain("tbm=map");
		expect(url).toContain("q=coffee");
		expect(decodeURIComponent(url)).toContain("!2d" + HERE.lon + "!3d" + HERE.lat);
		expect(url).toContain("hl=en-US");
		expect(url).toContain("gl=US");
	});

	it("asks for names in the user's language", () => {
		expect(places.localeFor({ language: "zh-TW" })).toEqual({ hl: "zh-TW", gl: "TW" });
		expect(places.localeFor({ language: "en" })).toEqual({ hl: "en", gl: "" });
		expect(places.localeFor({})).toBeNull();
	});

	it("orders places by distance and labels the distance", () => {
		const measured = places.measure([
			{ name: "far", lat: 25.06, lng: 121.53 },
			{ name: "near", lat: 25.0480, lng: 121.5171 },
			{ name: "nowhere", lat: null, lng: null },
		], HERE.lat, HERE.lon);
		expect(measured.map(p => p.name)).toEqual(["near", "far", "nowhere"]);
		expect(measured[0].distance).toMatch(/^[0-9]+ m$/);
		expect(measured[2].meters).toBeNull();
	});

	it("writes metres under a kilometre and kilometres above", () => {
		expect(places.distanceText(240.4)).toBe("240 m");
		expect(places.distanceText(1234)).toBe("1.2 km");
		expect(places.distanceText(null)).toBe("");
	});

	it("returns the closest places around the phone's location", async () => {
		location.request = callback => callback(null, HERE);
		const url = stubResponse(PREFIXED);
		const result = await runTool({ query: "coffee" }, { language: "en-US" });
		expect(result.ok).toBe(true);
		expect(result.data.query).toBe("coffee");
		expect(result.data.location).toBe("your location");
		expect(result.data.count).toBe(4);
		expect(result.data.places.length).toBeLessThanOrEqual(5);
		expect(url()).toContain("tbm=map");
		const distances = result.data.places.map(p => p.meters);
		expect(distances).toEqual([...distances].sort((a, b) => a - b));
	});

	it("resolves a named area instead of the phone's location", async () => {
		let asked = "";
		geocode.resolve = (query, callback) => {
			asked = query;
			callback(null, { lat: 25.0330, lon: 121.5654, label: "Taipei 101" });
		};
		location.request = () => {
			throw new Error("geolocation should not be used for a named area");
		};
		stubResponse(PREFIXED);
		const result = await runTool({ query: "ramen", location: "Taipei 101" });
		expect(asked).toBe("Taipei 101");
		expect(result.data.location).toBe("Taipei 101");
	});

	it("asks for a search term when none was extracted", async () => {
		const result = await runTool({}, {});
		expect(result.ok).toBe(false);
		expect(result.error).toBe("What should I look for nearby?");
	});

	it("reports an unreadable answer instead of an empty list", async () => {
		location.request = callback => callback(null, HERE);
		stubResponse("<html>sorry</html>");
		const result = await runTool({ query: "coffee" });
		expect(result.ok).toBe(false);
		expect(result.error).toContain("couldn't read");
	});

	it("reports a non-200 answer", async () => {
		location.request = callback => callback(null, HERE);
		stubResponse("", 429);
		const result = await runTool({ query: "coffee" });
		expect(result.ok).toBe(false);
		expect(result.error).toContain("answered with an error");
	});

	it("surfaces a denied location instead of searching somewhere random", async () => {
		location.request = callback => callback({ code: 1, message: "Location permission was denied." });
		const result = await runTool({ query: "coffee" });
		expect(result.ok).toBe(false);
		expect(result.error).toBe("Location permission was denied.");
	});

	it("serves a repeat lookup from the cache instead of asking again", async () => {
		location.request = callback => callback(null, HERE);
		let calls = 0;
		http.getText = (url, headers, timeout, callback) => {
			calls++;
			callback(null, 200, PREFIXED);
		};
		const first = await runTool({ query: "coffee" });
		const second = await runTool({ query: "coffee" });
		expect(calls).toBe(1);
		expect(second.ok).toBe(true);
		expect(second.data.places).toHaveLength(first.data.places.length);
	});
});

describe("nearby reply", () => {
	it("names the closest places with rating and distance", () => {
		const reply = templates.forTool("nearby", { query: "coffee" }, {
			ok: true,
			data: {
				query: "coffee",
				location: "your location",
				places: [
					{ name: "Twin Brothers Coffee", rating: 4.6, distance: "240 m" },
					{ name: "SOALSO.Cafe", rating: 4.8, distance: "237 m" },
					{ name: "NOTCH Coffee", rating: 4.3, distance: "310 m" },
					{ name: "Fourth Place", rating: 4.9, distance: "400 m" },
				],
			},
		}).text;
		expect(reply).toBe("Closest coffee near your location: Twin Brothers Coffee 4.6 stars, 240 m; SOALSO.Cafe 4.8 stars, 237 m; NOTCH Coffee 4.3 stars, 310 m.");
		expect(reply).not.toContain("Fourth Place");
	});

	it("says so when nothing was found", () => {
		const reply = templates.forTool("nearby", {}, {
			ok: true,
			data: { query: "pharmacy", location: "your location", places: [] },
		}).text;
		expect(reply).toBe("I couldn't find pharmacy near your location.");
	});

	it("hands the model the query, area and closest places only", () => {
		const payload = places.nearby.synthesisData({
			data: {
				query: "coffee",
				location: "Taipei 101",
				count: 20,
				places: [1, 2, 3, 4, 5].map(n => ({ name: "place " + n })),
			},
		});
		expect(payload.query).toBe("coffee");
		expect(payload.places).toHaveLength(4);
	});
});
