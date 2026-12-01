import { describe, expect, it } from "vitest";
import templates from "../src/pkjs/agent/templates.js";

describe("templates", () => {
	it("formats current weather", () => {
		const reply = templates.forTool("weather", {}, {
			ok: true,
			data: {
				location: "Paris",
				mode: "current",
				current: {
					temperature: 18,
					feelsLike: 17,
					summary: "clear",
					unit: "°C",
					windSpeed: 12,
					windUnit: "km/h",
				},
			},
		});
		expect(reply.text).toBe("In Paris it is 18°C and clear, feels like 17°C. Wind 12 km/h.");
	});

	it("states a zero chance when the question is about rain", () => {
		const reply = templates.forTool("weather", {}, {
			ok: true,
			data: {
				location: "Here",
				mode: "current",
				current: {
					temperature: 18,
					feelsLike: 17,
					summary: "overcast",
					unit: "°C",
					windSpeed: 12,
					windUnit: "km/h",
				},
				days: [{ label: "Today", code: 3, rainChance: 0, rainAmount: 0 }],
				index: 0,
			},
		}, { polar: true });
		expect(reply.text).toContain("0% chance of rain today.");
	});

	it("omits a zero chance from a plain forecast", () => {
		const reply = templates.forTool("weather", {}, {
			ok: true,
			data: {
				location: "Here",
				mode: "current",
				current: {
					temperature: 18,
					feelsLike: 17,
					summary: "overcast",
					unit: "°C",
					windSpeed: 12,
					windUnit: "km/h",
				},
				days: [{ label: "Today", code: 3, rainChance: 0, rainAmount: 0 }],
				index: 0,
			},
		}, { polar: false });
		expect(reply.text).not.toContain("% chance");
	});

	it("returns tool text unchanged", () => {
		expect(templates.forTool("set_timer", {}, { ok: true, text: "Timer set." }).text).toBe("Timer set.");
	});

	it("maps missing fields to the right question", () => {
		expect(templates.clarification({}, [{ field: "duration_seconds" }])).toBe("How long should the timer be?");
	});
});
