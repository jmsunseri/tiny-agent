import { describe, expect, it } from "vitest";
import { require } from "./helpers.mjs";
const weather = require("../src/pkjs/agent/tools/weather.js");
const http = require("../src/pkjs/agent/http.js");
const location = require("../src/pkjs/location.js");
const templates = require("../src/pkjs/agent/templates.js");

const DAYS = [
	{ label: "Today", rainChance: 0, rainAmount: 0 },
	{ label: "Tomorrow", rainChance: 60, rainAmount: 3.2 },
	{ label: "Wednesday", rainChance: 20, rainAmount: 0.4 },
	{ label: "Thursday", rainChance: 0, rainAmount: 0 },
];

describe("weather window", () => {
	it("does not turn an accidental three-letter extract into Tomorrow", () => {
		expect(weather.findDay(DAYS, "tom")).toEqual({ mode: "current", index: 0 });
	});

	it("still understands the relative window words", () => {
		expect(weather.findDay(DAYS, "now")).toEqual({ mode: "current", index: 0 });
		expect(weather.findDay(DAYS, "today")).toEqual({ mode: "current", index: 0 });
		expect(weather.findDay(DAYS, "tomorrow")).toEqual({ mode: "single", index: 1 });
		expect(weather.findDay(DAYS, "week")).toEqual({ mode: "multi", index: 0 });
	});

	it("matches named weekdays and their abbreviations", () => {
		expect(weather.findDay(DAYS, "Wednesday")).toEqual({ mode: "single", index: 2 });
		expect(weather.findDay(DAYS, "wed")).toEqual({ mode: "single", index: 2 });
		expect(weather.findDay(DAYS, "thursday")).toEqual({ mode: "single", index: 3 });
	});

	it("matches the weekday behind the Today/Tomorrow labels", () => {
		const dated = [
			{ date: "2026-12-01", label: "Today" }, // Tuesday
			{ date: "2026-12-02", label: "Tomorrow" }, // Wednesday
			{ date: "2026-12-03", label: "Thursday" },
			{ date: "2026-12-04", label: "Friday" },
		];
		expect(weather.findDay(dated, "Wednesday")).toEqual({ mode: "single", index: 1 });
		expect(weather.findDay(dated, "Thursday")).toEqual({ mode: "single", index: 2 });
		expect(weather.findDay(dated, "Friday")).toEqual({ mode: "single", index: 3 });
		// Today's weekday is current conditions, not a forecast row.
		expect(weather.findDay(dated, "Tuesday")).toEqual({ mode: "current", index: 0 });
		expect(weather.findDay(dated, "tom")).toEqual({ mode: "current", index: 0 });
	});

	it("derives the window from the user's words, not the ambient state", () => {
		expect(weather.whenFor({ prompt: "how is it outside" })).toBe("now");
		expect(weather.whenFor({ prompt: "what's the weather right now" })).toBe("today");
		expect(weather.whenFor({ prompt: "what's the weather like" })).toBe("now");
		expect(weather.whenFor({ prompt: "weather in Paris tomorrow" })).toBe("tomorrow");
		expect(weather.whenFor({ prompt: "should I bring an umbrella" })).toBe("now");
		expect(weather.whenFor({ prompt: "weather this week" })).toBe("week");
		expect(weather.whenFor({ prompt: "the forecast for tomorrow" })).toBe("tomorrow");
		expect(weather.whenFor({ prompt: "weather on Friday" })).toBe("Friday");
	});

	it("uses the extracted fallback only when there is no request text", () => {
		expect(weather.whenFor({}, "tomorrow")).toBe("tomorrow");
	});
});

describe("weather synthesis payload", () => {
	it("does not include tomorrow for a current-weather question", () => {
		const payload = weather.weather.synthesisData({
			data: {
				location: "Here",
				mode: "current",
				current: { unit: "°C", temperature: 10 },
				days: DAYS,
			},
		});
		expect(JSON.stringify(payload)).not.toContain("Tomorrow");
		expect(payload.today.label).toBe("Today");
		expect(payload.today.rainChance).toBe(0);
	});

	it("includes only the chosen day for a single-day question", () => {
		const payload = weather.weather.synthesisData({
			data: {
				location: "Paris",
				mode: "single",
				index: 1,
				current: { unit: "°C" },
				days: DAYS,
			},
		});
		expect(JSON.stringify(payload)).toContain("Tomorrow");
		expect(JSON.stringify(payload)).not.toContain("Wednesday");
		expect(payload.day.rainChance).toBe(60);
		expect(payload.day.rainAmount).toBe(3.2);
	});
});

describe("weather resolveArgs", () => {
	it("reuses the resolved place without another extraction", () => {
		expect(weather.weather.resolveArgs({
			prompt: "weather in Paris tomorrow",
			resolvedFacts: { place: "Paris", needsContext: false },
		})).toEqual({ args: { location: "Paris" } });
	});

	it("does not shortcut an empty resolved place; the extractor decides", () => {
		expect(weather.weather.resolveArgs({
			prompt: "will it rain tomorrow",
			resolvedFacts: { place: "", needsContext: false },
		})).toBe(null);
	});

	it("treats a coordinates place as here instead of geocoding it", () => {
		expect(weather.weather.resolveArgs({
			prompt: "what is it like here tomorrow",
			resolvedFacts: { place: "25.0330, 121.5654", needsContext: false },
		})).toEqual({ args: { location: "" } });
	});

	it("falls back to extraction when the place could have been missed", () => {
		expect(weather.weather.resolveArgs({
			prompt: "weather in Paris today",
			resolvedFacts: { place: "", needsContext: false },
		})).toBe(null);
		expect(weather.weather.resolveArgs({
			prompt: "and tomorrow",
			resolvedFacts: { place: "", needsContext: true },
		})).toBe(null);
		expect(weather.weather.resolveArgs({ prompt: "how is it outside" })).toBe(null);
	});
});

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function pad(value) {
	return value < 10 ? "0" + value : "" + value;
}

function iso(date) {
	return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate());
}

function forecastFixture() {
	const start = new Date();
	start.setHours(12, 0, 0, 0);
	const dates = [];
	for (let i = 0; i < 4; i++) {
		const day = new Date(start);
		day.setDate(day.getDate() + i);
		dates.push(iso(day));
	}
	return {
		tomorrowWeekday: DAY_NAMES[new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1).getDay()],
		weekday: DAY_NAMES[new Date(start.getFullYear(), start.getMonth(), start.getDate() + 2).getDay()],
		json: {
			current: {
				temperature_2m: 18,
				apparent_temperature: 17,
				weather_code: 0,
				wind_speed_10m: 12,
			},
			daily: {
				time: dates,
				weather_code: [0, 1, 2, 3],
				temperature_2m_max: [20, 19, 18, 17],
				temperature_2m_min: [10, 9, 8, 7],
				precipitation_probability_max: [0, 60, 20, 0],
				precipitation_sum: [0, 3.2, 0.4, 0],
			},
		},
	};
}

function runWeather(promptFor) {
	localStorage.clear();
	const fixture = forecastFixture();
	const prompt = typeof promptFor === "function" ? promptFor(fixture) : promptFor;
	const originalGetJson = http.getJson;
	const originalRequest = location.request;
	let requestedUrl = "";
	http.getJson = (url, headers, timeout, callback) => {
		requestedUrl = url;
		callback(null, 200, "", fixture.json);
	};
	location.request = callback => callback(null, { lat: 1, lon: 2 });
	return new Promise(resolve => {
		weather.weather.run({}, { prompt, units: "metric" }, result => {
			http.getJson = originalGetJson;
			location.request = originalRequest;
			resolve({
				fixture,
				url: requestedUrl,
				result,
				reply: templates.forTool("weather", {}, result).text,
			});
		});
	});
}

describe("weather tool reply", () => {
	it("answers a plain current-weather request without mentioning tomorrow", async () => {
		const { result, reply } = await runWeather("how is it outside");
		expect(result.data.mode).toBe("current");
		expect(reply).toBe("In your location it is 18°C and clear, feels like 17°C. Wind 12 km/h.");
		expect(reply).not.toContain("Tomorrow");
	});

	it("serves a repeat forecast from cache without a second fetch", async () => {
		localStorage.clear();
		const fixture = forecastFixture();
		let fetches = 0;
		const originalGetJson = http.getJson;
		const originalRequest = location.request;
		http.getJson = (url, headers, timeout, callback) => {
			fetches++;
			callback(null, 200, "", fixture.json);
		};
		location.request = callback => callback(null, { lat: 1.001, lon: 2.004 });
		const run = () => new Promise(resolve =>
			weather.weather.run({}, { prompt: "how is it outside", units: "metric" }, resolve));
		try {
			const first = await run();
			const second = await run();
			expect(first.ok).toBe(true);
			expect(second.ok).toBe(true);
			expect(fetches).toBe(1);
		} finally {
			http.getJson = originalGetJson;
			location.request = originalRequest;
		}
	});

	it("waits for the turn position instead of starting its own fix", async () => {
		localStorage.clear();
		const fixture = forecastFixture();
		let fetches = 0;
		const originalGetJson = http.getJson;
		http.getJson = (url, headers, timeout, callback) => {
			fetches++;
			callback(null, 200, "", fixture.json);
		};
		const waiters = [];
		const ctx = {
			prompt: "how is it outside",
			units: "metric",
			whenPosition: callback => waiters.push(callback),
		};
		try {
			const pending = new Promise(resolve => weather.weather.run({}, ctx, resolve));
			// The forecast is not fetched until the turn's fix lands.
			expect(waiters).toHaveLength(1);
			expect(fetches).toBe(0);
			waiters[0](null, { lat: 1, lon: 2 });
			const result = await pending;
			expect(result.ok).toBe(true);
			expect(fetches).toBe(1);
		} finally {
			http.getJson = originalGetJson;
		}
	});

	it("uses the turn position snapshot without requesting a fix", async () => {
		localStorage.clear();
		const fixture = forecastFixture();
		const originalGetJson = http.getJson;
		const originalRequest = location.request;
		http.getJson = (url, headers, timeout, callback) => {
			callback(null, 200, "", fixture.json);
		};
		location.request = () => {
			throw new Error("geolocation must not be requested with a snapshot");
		};
		try {
			const result = await new Promise(resolve => weather.weather.run({}, {
				prompt: "how is it outside",
				units: "metric",
				position: { lat: 1, lon: 2 },
			}, resolve));
			expect(result.ok).toBe(true);
		} finally {
			http.getJson = originalGetJson;
			location.request = originalRequest;
		}
	});

	it("requests the precipitation fields it needs for rain advice", async () => {
		const { url } = await runWeather("how is it outside");
		expect(url).toContain("precipitation_probability_max");
		expect(url).toContain("precipitation_sum");
	});

	it("answers a tomorrow request with Tomorrow and its rain chance", async () => {
		const { result, reply } = await runWeather("what's the weather tomorrow");
		expect(result.data.mode).toBe("single");
		expect(result.data.index).toBe(1);
		expect(reply).toBe("Tomorrow in your location: mostly clear, high 19°C, low 9°C, 60% chance of rain.");
	});

	it("answers a named weekday request with that day", async () => {
		const { fixture, result, reply } = await runWeather(f => "weather on " + f.weekday);
		expect(result.data.mode).toBe("single");
		expect(result.data.index).toBe(2);
		expect(reply.startsWith(fixture.weekday + " in your location:")).toBe(true);
		expect(reply).toContain("20% chance of rain");
	});

	it("finds a named weekday even when it is tomorrow", async () => {
		const { result, reply } = await runWeather(f => "weather on " + f.tomorrowWeekday);
		expect(result.data.mode).toBe("single");
		expect(result.data.index).toBe(1);
		expect(reply.startsWith("Tomorrow in your location:")).toBe(true);
		expect(reply).toContain("60% chance of rain");
	});

	it("answers a week request with the multi-day forecast", async () => {
		const { result, reply } = await runWeather("weather this week");
		expect(result.data.mode).toBe("multi");
		expect(reply).toContain("Today");
		expect(reply).toContain("Tomorrow");
		expect(reply).toContain("60% chance of rain");
		expect(reply).toContain("20% chance of rain");
	});
});
