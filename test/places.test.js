import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { require, setClaySettings } from "./helpers.mjs";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const places = require("../src/pkjs/agent/tools/places.js");
const replies = require("../src/pkjs/agent/replies.js");
const http = require("../src/pkjs/agent/http.js");
const location = require("../src/pkjs/location.js");
const templates = require("../src/pkjs/agent/templates.js");
const tools = require("../src/pkjs/agent/tools/index.js");
const history = require("../src/pkjs/agent/history.js");
const settings = require("../src/pkjs/agent/settings.js");

const HERE = { lat: 25.0478, lon: 121.517 };
const UNAVAILABLE = "Locations are unavailable right now.";

// A real response captured from Google's place search, cut down to four places.
// The field offsets in it are the ones the parser depends on, so this fixture
// is the contract test for the payload layout.
const CAPTURED = readFileSync(
	join(dirname(fileURLToPath(import.meta.url)), "fixtures/places-search.json"),
	"utf8"
);
const PREFIXED = ")]}'\n" + CAPTURED;

const originalGetText = http.getText;
const originalLocation = location.request;

afterEach(() => {
	http.getText = originalGetText;
	location.request = originalLocation;
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

// test/setup.js gives every test file a shared memory localStorage, so the
// ten-minute cache and the Clay settings would otherwise leak between cases.
beforeEach(() => {
	localStorage.clear();
	setClaySettings({ NEARBY_ALPHA: true });
});

function stubResponse(body, status = 200) {
	let requested = "";
	let sent = null;
	http.getText = (url, headers, timeout, callback) => {
		requested = url;
		sent = headers;
		callback(null, status, body);
	};
	return () => ({ url: requested, headers: sent });
}

function businessItem(name, address, lat, lng, city, area, hours) {
	const item = [];
	item[10] = name;
	item[11] = name;
	item[39] = address;
	item[9] = [null, null, lat, lng];
	item[166] = area || city;
	item[183] = [null, [null, null, null, null, null, city, "TW"]];
	if (hours) {
		item[203] = hours;
	}
	return item;
}

// Field 203: [0] is seven day rows starting with today, each
// [dayName, weekday, date, [[text, [[openH, openM], [closeH, closeM]]], ...]];
// [1] is today's summary, whose [4] and [5] carry Maps' own status line.
function hoursBlock(ranges, status) {
	const row = () => ["Saturday", 6, [2026, 12, 12], ranges];
	const days = Array.from({ length: 7 }, row);
	return [
		days,
		[days[0], 1, 1, null,
			status ? [status, []] : null,
			status ? [status, []] : null,
			null, [24], ["Open", []]],
	];
}

function placesBody(items) {
	const groups = items.map(item => {
		const group = [];
		group[14] = item;
		return group;
	});
	return ")]}'\n" + JSON.stringify([[null, groups]]);
}

function runTool(args, ctx) {
	return new Promise(resolve => {
		places.location.run(args || {}, ctx || {}, resolve);
	});
}

describe("location availability", () => {
	it("stays visible when the alpha is off and reports the off message", async () => {
		expect(settings.DEFAULTS.NEARBY_ALPHA).toBe(false);
		setClaySettings({});
		expect(tools.get("location").name).toBe("location");
		expect(tools.criteria()).toHaveProperty("location");

		const result = await runTool({ query: "coffee" });
		expect(result.ok).toBe(false);
		expect(result.error).toBe("Location services are currently off. Turn on in settings.");

		setClaySettings({ NEARBY_ALPHA: true });
		expect(tools.get("location").name).toBe("location");
		expect(tools.criteria()).toHaveProperty("location");
	});

	it("searches near me only and classifies the request with an enum", () => {
		expect(places.location.fields.location).toBeUndefined();
		expect(places.location.fields.place).toBeUndefined();
		expect(places.location.fields.query.acceptGrounded).toBe(true);
		expect(places.location.fields.mode).toMatchObject({
			type: "enum",
			enum: ["current", "nearby", "named_place", "opening_hours", "address", "directions"],
		});
		expect(places.location.required).toEqual([]);
		expect(places.location.requiresSetting).toBeUndefined();
	});
});

describe("location place parsing", () => {
	it("reads the places out of the captured payload", () => {
		const parsed = places.parsePlaces(PREFIXED);
		expect(parsed).toHaveLength(4);
		expect(parsed[0].name).toContain("OROMO");
		expect(parsed[0].reviews).toBe(6579);
		expect(parsed[0].lat).toBe(25.044403);
		expect(parsed[0].lng).toBe(121.5159776);
		expect(parsed[0].address).toContain("南陽街26號");
		expect(parsed[0].placeId).toMatch(/^0x/);
	});

	it("reads the city and area fields used by the current-location reply", () => {
		const parsed = places.parsePlaces(placesBody([
			businessItem("Corner Cafe", "100臺北市中正區某路2號", 25.0479, 121.5171, "臺北市中正區", "臺北市中正區黎明里"),
		]));
		expect(parsed[0].city).toBe("臺北市中正區");
		expect(parsed[0].area).toBe("臺北市中正區黎明里");
	});

	it("fails rather than inventing places when the body is a captcha page", () => {
		expect(places.parsePlaces("<html><body>unusual traffic</body></html>")).toBeNull();
		expect(places.parsePlaces("")).toBeNull();
	});

	it("reads the hours block, and treats a missing block as unknown", () => {
		expect(places.parseHours(hoursBlock([["11 AM–2 AM", [[11], [2]]]], "Open · Closes 2 AM")))
			.toEqual({ today: "11 AM–2 AM", status: "Open · Closes 2 AM" });
		expect(places.parseHours(hoursBlock([["Open 24 hours", [[], []]]], "Open 24 hours")))
			.toEqual({ today: "Open 24 hours", status: "Open 24 hours" });
		expect(places.parseHours(undefined)).toBeNull();
		expect(places.parseHours([])).toBeNull();
		expect(places.parsePlaces(placesBody([
			businessItem("Corner Cafe", "某路2號", 25.0479, 121.5171, "臺北市中正區", "臺北市中正區"),
		]))[0].hours).toBeNull();
	});

	it("cleans HTML entities and strips tags from display text", () => {
		const place = [];
		place[11] = "Cafe &amp; <b>Bakery</b>";
		place[13] = ["Cafe"];
		place[39] = "A &amp; B";
		place[82] = [null, "123 Main St"];
		const group = [];
		group[14] = place;
		const body = JSON.stringify([[null, [group]]]);
		const parsed = places.parsePlaces(")]}'\n" + body);
		expect(parsed[0].name).toBe("Cafe & Bakery");
		expect(parsed[0].address).toBe("A & B");
		expect(parsed[0].street).toBe("123 Main St");
	});
});

describe("location request", () => {
	it("sends the centre and window size in the viewport blob", () => {
		const url = places.searchUrl("coffee", HERE.lat, HERE.lon, { language: "en-US" });
		expect(url).toContain("tbm=map");
		expect(url).toContain("q=coffee");
		expect(decodeURIComponent(url)).toContain("!2d" + HERE.lon + "!3d" + HERE.lat);
		expect(url).toContain("hl=en-US");
		expect(url).toContain("gl=US");
	});

	it("does not spoof a browser User-Agent", async () => {
		location.request = callback => callback(null, HERE);
		const request = stubResponse(PREFIXED);
		await runTool({ query: "coffee" });
		expect(request().headers).not.toHaveProperty("User-Agent");
		expect(request().headers.Accept).toBe("application/json");
	});

	it("asks for names in the user's language", () => {
		expect(places.localeFor({ language: "zh-TW" })).toEqual({ hl: "zh-TW", gl: "TW" });
		expect(places.localeFor({ language: "en" })).toEqual({ hl: "en", gl: "" });
	});

	it("falls back to the phone language when no explicit locale is set", () => {
		vi.stubGlobal("navigator", { language: "en-US" });
		expect(places.localeFor({})).toEqual({ hl: "en-US", gl: "US" });
	});

	it("falls back to the watch language when the phone language is unavailable", () => {
		vi.stubGlobal("navigator", undefined);
		const original = globalThis.Pebble.getActiveWatchInfo;
		globalThis.Pebble.getActiveWatchInfo = () => ({ language: "ja-JP" });
		try {
			expect(places.localeFor({})).toEqual({ hl: "ja-JP", gl: "JP" });
		}
		finally {
			globalThis.Pebble.getActiveWatchInfo = original;
		}
	});

	it("returns no locale when no language is available", () => {
		vi.stubGlobal("navigator", undefined);
		const original = globalThis.Pebble.getActiveWatchInfo;
		delete globalThis.Pebble.getActiveWatchInfo;
		try {
			expect(places.localeFor({})).toBeNull();
		}
		finally {
			globalThis.Pebble.getActiveWatchInfo = original;
		}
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
		expect(places.distanceText(999.6)).toBe("1 km");
		expect(places.distanceText(1234)).toBe("1.2 km");
		expect(places.distanceText(null)).toBe("");
	});

	it("uses feet and miles for imperial users", () => {
		expect(places.distanceText(240.4, "imperial")).toBe("789 ft");
		expect(places.distanceText(1234, "imperial")).toBe("0.8 mi");
	});

	it("returns the closest places around the phone's location", async () => {
		location.request = callback => callback(null, HERE);
		const url = stubResponse(PREFIXED);
		const result = await runTool({ query: "coffee" }, { language: "en-US" });
		expect(result.ok).toBe(true);
		expect(result.data.query).toBe("coffee");
		expect(result.data.location).toBe("your location");
		expect(result.data.count).toBe(4);
		expect(result.data.attribution).toBe("courtesy Google Maps");
		expect(result.data.places.length).toBeLessThanOrEqual(5);
		expect(url().url).toContain("tbm=map");
		const distances = result.data.places.map(p => p.meters);
		expect(distances).toEqual([...distances].sort((a, b) => a - b));
		expect(history.getPlaceFact()).toMatchObject({
			query: "coffee",
			name: result.data.places[0].name,
			address: result.data.places[0].address,
			lat: result.data.places[0].lat,
			lng: result.data.places[0].lng,
		});
	});

	it("ignores an old location argument and searches near the user", async () => {
		location.request = callback => callback(null, HERE);
		stubResponse(PREFIXED);
		const result = await runTool({ query: "ramen", location: "Taipei 101" });
		expect(result.ok).toBe(true);
		expect(result.data.location).toBe("your location");
	});

	it("asks for a search term when none was extracted", async () => {
		const result = await runTool({}, {});
		expect(result.ok).toBe(false);
		expect(result.error).toBe("What should I look for nearby?");
	});

	it("finds the nearest business for a current-location request", async () => {
		location.request = callback => callback(null, HERE);
		const body = placesBody([
			businessItem("Far Cafe", "106臺北市大安區某路1號", 25.06, 121.53, "臺北市大安區", "臺北市大安區"),
			businessItem("Corner Cafe", "100臺北市中正區某路2號", 25.0479, 121.5171, "臺北市中正區", "臺北市中正區"),
		]);
		const request = stubResponse(body);
		const result = await runTool({ mode: "current" });
		expect(result.ok).toBe(true);
		expect(result.data.mode).toBe("current");
		expect(result.data.place.name).toBe("Corner Cafe");
		expect(result.data.place.meters).toBeLessThan(100);
		expect(request().url).toContain("q=places");
		expect(result.data.coords).toBe("25.0478, 121.5170");
	});

	it("serves a repeat current-location request from cache, re-measured", async () => {
		location.request = callback => callback(null, HERE);
		const body = placesBody([
			businessItem("Corner Cafe", "100臺北市中正區某路2號", 25.0479, 121.5171, "臺北市中正區", "臺北市中正區"),
		]);
		const getText = vi.fn((url, headers, timeout, callback) => callback(null, 200, body));
		http.getText = getText;
		const first = await runTool({ mode: "current" });
		location.request = callback => callback(null, { lat: 25.0485, lon: 121.5175 });
		const second = await runTool({ mode: "current" });
		expect(first.ok).toBe(true);
		expect(second.ok).toBe(true);
		expect(second.data.place.name).toBe("Corner Cafe");
		expect(second.data.place.meters).toBeLessThan(first.data.place.meters + 200);
		expect(getText).toHaveBeenCalledTimes(1);
	});

	it("uses the containing city when the nearest business is more than 100 m away", async () => {
		location.request = callback => callback(null, HERE);
		stubResponse(placesBody([
			businessItem("Far Cafe", "106臺北市大安區某路1號", 25.06, 121.53, "臺北市大安區", "臺北市大安區"),
		]));
		const result = await runTool({ mode: "current" });
		expect(result.ok).toBe(true);
		expect(result.data.place.meters).toBeGreaterThan(100);
		expect(result.data.place.city).toBe("臺北市大安區");
	});

	it("falls back to coordinates when no nearby business answers", async () => {
		location.request = callback => callback(null, HERE);
		stubResponse(placesBody([]));
		const result = await runTool({ mode: "current" });
		expect(result.ok).toBe(true);
		expect(result.data.place).toBeNull();
		expect(result.data.coords).toBe("25.0478, 121.5170");
	});

	it("refuses a named place instead of silently searching near the user", async () => {
		let asked = false;
		location.request = () => {
			asked = true;
			throw new Error("location should not be requested for a named place");
		};
		const result = await runTool({ query: "coffee", mode: "named_place" });
		expect(result.ok).toBe(false);
		expect(result.error).toBe("I can only look near you right now.");
		expect(asked).toBe(false);
	});

	it("answers opening hours from the closest matching business", async () => {
		location.request = callback => callback(null, HERE);
		stubResponse(placesBody([
			businessItem("Far Ramen", "某路1號", 25.06, 121.53, "臺北市大安區", "臺北市大安區",
				hoursBlock([["11 AM–9 PM", [[11], [21]]]], "Open · Closes 9 PM")),
			businessItem("Corner Ramen", "某路2號", 25.0479, 121.5171, "臺北市中正區", "臺北市中正區",
				hoursBlock([["11 AM–2 AM", [[11], [2]]]], "Open · Closes 2 AM")),
		]));
		const result = await runTool({ query: "ramen", mode: "opening_hours" });
		expect(result.ok).toBe(true);
		expect(result.data.mode).toBe("hours");
		expect(result.data.place.name).toBe("Corner Ramen");
		expect(result.data.place.hours).toEqual({ today: "11 AM–2 AM", status: "Open · Closes 2 AM" });
		expect(history.getPlaceFact().name).toBe("Corner Ramen");
		const reply = templates.forTool(tools.get("location"),
			{ query: "ramen", mode: "opening_hours" }, result, {});
		expect(reply.text).toContain("Corner Ramen");
		expect(reply.text).toContain("Open · Closes 2 AM");
		expect(reply.text).toContain("Today 11 AM–2 AM");
		expect(reply.attribution).toBe("courtesy Google Maps");
	});

	it("keeps today's range when the status line only names the closing time", async () => {
		location.request = callback => callback(null, HERE);
		stubResponse(placesBody([
			businessItem("Corner Ramen", "某路2號", 25.0479, 121.5171, "臺北市中正區", "臺北市中正區",
				hoursBlock([["7 AM–9 PM", [[7], [21]]]], "Open · Closes 9 PM")),
		]));
		const result = await runTool({ query: "ramen", mode: "opening_hours" });
		expect(result.ok).toBe(true);
		const reply = templates.forTool(tools.get("location"),
			{ query: "ramen", mode: "opening_hours" }, result, {});
		expect(reply.text).toBe("Corner Ramen, 15 m. Open · Closes 9 PM. Today 7 AM–9 PM.");
	});

	it("falls back to today's ranges when Maps gives no status line", async () => {
		location.request = callback => callback(null, HERE);
		stubResponse(placesBody([
			businessItem("Corner Ramen", "某路2號", 25.0479, 121.5171, "臺北市中正區", "臺北市中正區",
				hoursBlock([
					["11:30 AM–2:30 PM", [[11, 30], [14, 30]]],
					["5–9 PM", [[17], [21]]],
				])),
		]));
		const result = await runTool({ query: "ramen", mode: "opening_hours" });
		expect(result.ok).toBe(true);
		expect(result.data.place.hours).toEqual({
			today: "11:30 AM–2:30 PM, 5–9 PM",
			status: null,
		});
		const reply = templates.forTool(tools.get("location"),
			{ query: "ramen", mode: "opening_hours" }, result, {});
		expect(reply.text).toContain("Today 11:30 AM–2:30 PM, 5–9 PM");
	});

	it("says it has no hours rather than guessing", async () => {
		location.request = callback => callback(null, HERE);
		stubResponse(placesBody([
			businessItem("Corner Ramen", "某路2號", 25.0479, 121.5171, "臺北市中正區", "臺北市中正區"),
		]));
		const result = await runTool({ query: "ramen", mode: "opening_hours" });
		expect(result.ok).toBe(true);
		expect(result.data.place.hours).toBeNull();
		const reply = templates.forTool(tools.get("location"),
			{ query: "ramen", mode: "opening_hours" }, result, {});
		expect(reply.text).toBe("I don't have opening hours for Corner Ramen.");
		// The name still came from Maps, so the attribution stays.
		expect(reply.attribution).toBe("courtesy Google Maps");
	});

	it("asks which place when opening hours arrive with no name", async () => {
		let asked = false;
		location.request = () => {
			asked = true;
			throw new Error("location should not be requested without a name");
		};
		const result = await runTool({ mode: "opening_hours" });
		expect(result.ok).toBe(false);
		expect(result.error).toBe("Which place should I check?");
		expect(asked).toBe(false);
	});

	it("drops the distance when the matching business is outside the search box", async () => {
		location.request = callback => callback(null, HERE);
		stubResponse(placesBody([
			businessItem("ICHIRAN Shibuya Spain-zaka", "Japan, Tokyo", 35.66, 139.7,
				"東京", "渋谷", hoursBlock([["Open 24 hours", [[], []]]], "Open 24 hours")),
		]));
		const result = await runTool({ query: "Ichiran Shibuya", mode: "opening_hours" });
		expect(result.ok).toBe(true);
		expect(result.data.place.distance).toBe("");
		expect(result.data.place.meters).toBeNull();
		const reply = templates.forTool(tools.get("location"),
			{ query: "Ichiran Shibuya", mode: "opening_hours" }, result, {});
		expect(reply.text).toBe("ICHIRAN Shibuya Spain-zaka. Open 24 hours.");
	});

	it("answers the address of the place just shown without searching again", async () => {
		const getText = vi.fn();
		http.getText = getText;
		history.setPlaceFact({
			name: "Ramen Chikumo Xinyi Branch",
			street: "No. 16號, Section 5, Xinyi Rd",
			address: "No. 16號, Section 5, Xinyi Rd, Xinyi District, Taipei City",
			lat: 25.0335,
			lng: 121.571,
			query: "ramen",
		});
		const result = await runTool({ mode: "address" }, {});
		expect(result.ok).toBe(true);
		expect(result.data.mode).toBe("address");
		expect(result.data.place.name).toBe("Ramen Chikumo Xinyi Branch");
		const reply = templates.forTool(tools.get("location"), { mode: "address" }, result, {});
		expect(reply.text).toBe("Ramen Chikumo Xinyi Branch @ No. 16號, Section 5, Xinyi Rd.");
		expect(reply.attribution).toBe("courtesy Google Maps");
		expect(getText).not.toHaveBeenCalled();
	});

	it("answers an opening-hours follow-up from the place just shown without searching again", async () => {
		const getText = vi.fn();
		http.getText = getText;
		history.setPlaceFact({
			name: "Ramen Chikumo Xinyi Branch",
			street: "No. 16號, Section 5, Xinyi Rd",
			address: "No. 16號, Section 5, Xinyi Rd, Xinyi District, Taipei City",
			distance: "242 m",
			meters: 242,
			hours: { today: "11 AM–2 AM", status: "Open · Closes 2 AM" },
			lat: 25.0335,
			lng: 121.571,
			query: "ramen",
		});
		const result = await runTool({ mode: "opening_hours" }, {});
		expect(result.ok).toBe(true);
		expect(result.data.mode).toBe("hours");
		expect(result.data.place.name).toBe("Ramen Chikumo Xinyi Branch");
		expect(result.data.place.hours).toEqual({ today: "11 AM–2 AM", status: "Open · Closes 2 AM" });
		const reply = templates.forTool(tools.get("location"), { mode: "opening_hours" }, result, {});
		expect(reply.text).toBe("Ramen Chikumo Xinyi Branch, 242 m. Open · Closes 2 AM. Today 11 AM–2 AM.");
		expect(reply.attribution).toBe("courtesy Google Maps");
		expect(getText).not.toHaveBeenCalled();
	});

	it("reuses the place fact when an opening-hours follow-up repeats the search term", async () => {
		const getText = vi.fn();
		http.getText = getText;
		history.setPlaceFact({
			name: "Ramen Chikumo Xinyi Branch",
			address: "No. 16號, Section 5, Xinyi Rd",
			hours: { today: "11 AM–2 AM", status: "Open · Closes 2 AM" },
			query: "ramen",
		});
		const result = await runTool({ query: "ramen", mode: "opening_hours" }, {});
		expect(result.ok).toBe(true);
		expect(result.data.place.name).toBe("Ramen Chikumo Xinyi Branch");
		expect(getText).not.toHaveBeenCalled();
	});

	it("looks up a resolved reference for opening hours when no place was shown", async () => {
		history.clearPlaceFact();
		location.request = callback => callback(null, HERE);
		stubResponse(placesBody([
			businessItem("Corner Ramen", "某路2號", 25.0479, 121.5171, "臺北市中正區", "臺北市中正區",
				hoursBlock([["11 AM–2 AM", [[11], [2]]]], "Open · Closes 2 AM")),
		]));
		const result = await runTool({ mode: "opening_hours" }, {
			resolvedFacts: { reference: "Corner Ramen" },
		});
		expect(result.ok).toBe(true);
		expect(result.data.place.name).toBe("Corner Ramen");
		const reply = templates.forTool(tools.get("location"), { mode: "opening_hours" }, result, {});
		expect(reply.text).toBe("Corner Ramen, 15 m. Open · Closes 2 AM. Today 11 AM–2 AM.");
	});

	it("asks which place when the address request names nothing and nothing was shown", async () => {
		history.clearPlaceFact();
		const result = await runTool({ mode: "address" }, {});
		expect(result.ok).toBe(false);
		expect(result.error).toBe("Which place should I get the address for?");
	});

	it("looks up a resolved reference when no place was shown", async () => {
		history.clearPlaceFact();
		location.request = callback => callback(null, HERE);
		stubResponse(placesBody([
			businessItem("Corner Ramen", "某路2號", 25.0479, 121.5171, "臺北市中正區", "臺北市中正區"),
		]));
		const result = await runTool({ mode: "address" }, {
			resolvedFacts: { reference: "Corner Ramen" },
		});
		expect(result.ok).toBe(true);
		expect(result.data.place.name).toBe("Corner Ramen");
		const reply = templates.forTool(tools.get("location"), { mode: "address" }, result, {});
		expect(reply.text).toBe("Corner Ramen @ 某路2號.");
	});

	it("still refuses directions", async () => {
		const result = await runTool({ query: "pharmacy", mode: "directions" });
		expect(result.ok).toBe(false);
		expect(result.error).toBe("I can only find nearby places, not directions.");
	});

	it("defaults to a nearby search when no mode was extracted", async () => {
		location.request = callback => callback(null, HERE);
		stubResponse(PREFIXED);
		const result = await runTool({ query: "coffee" });
		expect(result.ok).toBe(true);
	});

	it("reports unreadable results as unavailable", async () => {
		location.request = callback => callback(null, HERE);
		stubResponse("<html>sorry</html>");
		const result = await runTool({ query: "coffee" });
		expect(result.ok).toBe(false);
		expect(result.error).toBe(UNAVAILABLE);
	});

	it("reports a non-200 answer as unavailable", async () => {
		location.request = callback => callback(null, HERE);
		stubResponse("", 429);
		const result = await runTool({ query: "coffee" });
		expect(result.ok).toBe(false);
		expect(result.error).toBe(UNAVAILABLE);
	});

	it("reports a network failure as unavailable", async () => {
		location.request = callback => callback(null, HERE);
		http.getText = (url, headers, timeout, callback) => {
			callback({ code: "network", message: "Network request failed." });
		};
		const result = await runTool({ query: "coffee" });
		expect(result.ok).toBe(false);
		expect(result.error).toBe(UNAVAILABLE);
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

	it("does not remember a cached place when the turn is cancelled", async () => {
		location.request = callback => callback(null, HERE);
		http.getText = (url, headers, timeout, callback) => {
			callback(null, 200, PREFIXED);
		};
		const first = await runTool({ query: "coffee" });
		expect(first.ok).toBe(true);
		history.clearPlaceFact();

		const second = await runTool({ query: "coffee" }, { cancelled: () => true });
		expect(second.ok).toBe(true);
		expect(history.getPlaceFact()).toBe(null);
	});

	it("expires cached results after ten minutes", async () => {
		location.request = callback => callback(null, HERE);
		let now = 1000000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		let calls = 0;
		http.getText = (url, headers, timeout, callback) => {
			calls++;
			callback(null, 200, PREFIXED);
		};
		await runTool({ query: "coffee" });
		now += 9 * 60 * 1000;
		await runTool({ query: "coffee" });
		expect(calls).toBe(1);
		now += 2 * 60 * 1000;
		await runTool({ query: "coffee" });
		expect(calls).toBe(2);
	});

	it("caps the cache at eight queries", async () => {
		location.request = callback => callback(null, HERE);
		http.getText = (url, headers, timeout, callback) => callback(null, 200, PREFIXED);
		for (let i = 0; i < places.MAX_CACHE_ENTRIES + 1; i++) {
			await runTool({ query: "query " + i });
		}
		const cached = JSON.parse(localStorage.getItem("ta.places"));
		expect(Object.keys(cached)).toHaveLength(places.MAX_CACHE_ENTRIES);
	});

	it("coalesces identical in-flight requests", async () => {
		location.request = callback => callback(null, HERE);
		let calls = 0;
		http.getText = (url, headers, timeout, callback) => {
			calls++;
			setTimeout(() => callback(null, 200, PREFIXED), 0);
		};
		const [first, second] = await Promise.all([
			runTool({ query: "coffee" }),
			runTool({ query: "coffee" }),
		]);
		expect(calls).toBe(1);
		expect(first.ok).toBe(true);
		expect(second.ok).toBe(true);
	});
});

describe("location reply", () => {
	it("names the nearest business and address when it is within 100 m", () => {
		const reply = templates.forTool("location", { mode: "current" }, {
			ok: true,
			data: {
				mode: "current",
				attribution: "courtesy Google Maps",
				place: {
					name: "Corner Cafe",
					address: "100臺北市中正區某路2號",
					meters: 42,
					city: "臺北市中正區",
				},
			},
		});
		expect(reply.text).toBe("You're near Corner Cafe, 100臺北市中正區某路2號.");
		expect(reply.attribution).toBe("courtesy Google Maps");
	});

	it("uses the city when the nearest business is farther than 100 m", () => {
		const reply = templates.forTool("location", { mode: "current" }, {
			ok: true,
			data: {
				mode: "current",
				place: {
					name: "Far Cafe",
					address: "106臺北市大安區某路1號",
					meters: 150,
					city: "臺北市大安區",
				},
			},
		});
		expect(reply.text).toBe("You're in 臺北市大安區.");
	});

	it("uses coordinates when Google returned no nearby place", () => {
		const reply = templates.forTool("location", { mode: "current" }, {
			ok: true,
			data: { mode: "current", place: null, coords: "25.0478, 121.5170" },
		});
		expect(reply.text).toBe("You're at 25.0478, 121.5170.");
	});

	it("names the closest places with distance, street and attribution", () => {
		const reply = templates.forTool("location", { query: "coffee" }, {
			ok: true,
			data: {
				query: "coffee",
				location: "your location",
				attribution: "courtesy Google Maps",
				places: [
					{ name: "Twin Brothers Coffee", distance: "240 m", street: "No. 77, Huayin St" },
					{ name: "SOALSO.Cafe", distance: "237 m", street: "No. 12, Lane 8" },
					{ name: "NOTCH Coffee", distance: "310 m", street: "No. 35, Section 1" },
					{ name: "Fourth Place", distance: "400 m", street: "4th St" },
				],
			},
		});
		expect(reply.text).toBe("Twin Brothers Coffee, 240 m @ No. 77, Huayin St • SOALSO.Cafe, 237 m @ No. 12, Lane 8 • NOTCH Coffee, 310 m @ No. 35, Section 1.");
		expect(reply.attribution).toBe("courtesy Google Maps");
		expect(reply.text).not.toContain("Fourth Place");
	});

	it("sanitizes names before they reach the watch", () => {
		const reply = templates.forTool("location", { query: "coffee" }, {
			ok: true,
			data: {
				query: "coffee",
				location: "your location",
				attribution: "courtesy Google Maps",
				places: [{ name: "Cafe &amp; <b>Bakery</b>", distance: "20 m" }],
			},
		}).text;
		expect(reply).toContain("Cafe & Bakery");
		expect(reply).not.toContain("<b>");
	});

	it("says so when nothing was found", () => {
		const reply = templates.forTool("location", {}, {
			ok: true,
			data: { query: "pharmacy", location: "your location", places: [] },
		}).text;
		const filled = replies.lists.noPlaces.map(line => line.replace("{what}", "pharmacy"));
		expect(filled).toContain(reply);
	});

});
