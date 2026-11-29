import { beforeEach, describe, expect, it } from "vitest";
import settings from "../src/pkjs/agent/settings.js";

function setClays(values) {
	localStorage.setItem("clay-settings", JSON.stringify(values));
}

beforeEach(() => {
	localStorage.clear();
});

describe("settings", () => {
	it("returns the default watch settings", () => {
		const watch = settings.getWatchSettings();
		expect(watch).toEqual({
			background: "#FFFFFF",
			accent: "#FF0000",
			userText: "#0000AA",
			agentText: "#AA0000",
			font: -1,
			confirm: false,
			vibration: true,
			configured: false,
		});
	});

	it("maps Clay values onto the watch", () => {
		setClays({
			themeBackground: "#000000",
			themeAccent: "#aa0000",
			themeUserText: "#ffffff",
			themeAgentText: "#ff0000",
			FONT_OVERRIDE: "xlarge",
			CONFIRM_TRANSCRIPT: true,
			VIBRATION: false,
			CF_ACCOUNT_ID: "abc",
			CF_API_TOKEN: "def",
		});
		const watch = settings.getWatchSettings();
		expect(watch.background).toBe("#000000");
		expect(watch.accent).toBe("#AA0000");
		expect(watch.userText).toBe("#FFFFFF");
		expect(watch.agentText).toBe("#FF0000");
		expect(watch.font).toBe(3);
		expect(watch.confirm).toBe(true);
		expect(watch.vibration).toBe(false);
		expect(watch.configured).toBe(true);
	});

	it("defaults to the free plan and a free model", () => {
		expect(settings.hasPaidPlan()).toBe(false);
		const free = settings.MODELS.filter(item => !item.paid).map(item => item.id);
		expect(free).toContain(settings.FREE_DEFAULT);
	});

	it("picks the paid default for a paid account", () => {
		setClays({ CF_PAID_PLAN: true, CF_MODEL: "" });
		expect(settings.getModelId()).toBe("@cf/deepseek-ai/deepseek-v4.1-flash-1017");
	});

	it("falls back to Gemma on a free account", () => {
		setClays({ CF_PAID_PLAN: false, CF_MODEL: "@cf/deepseek-ai/deepseek-v4.1-flash-1017" });
		expect(settings.getModelId()).toBe("@cf/google/gemma-4-26b-a4b-it");
	});

	it("keeps the free model selectable on a paid plan", () => {
		setClays({ CF_PAID_PLAN: true, CF_MODEL: "@cf/google/gemma-4-26b-a4b-it" });
		expect(settings.getModelId()).toBe("@cf/google/gemma-4-26b-a4b-it");
	});

	it("ignores a stored reasoning level", () => {
		setClays({ CF_REASONING_EFFORT: "high" });
		expect(settings.getCloudflare()).not.toHaveProperty("effort");
	});

	it("normalises units", () => {
		setClays({ UNIT_PREFERENCE: "auto" });
		expect(settings.getUnits()).toBe("");
		setClays({ UNIT_PREFERENCE: "imperial" });
		expect(settings.getUnits()).toBe("imperial");
		setClays({ UNIT_PREFERENCE: "nonsense" });
		expect(settings.getUnits()).toBe("");
	});

});
