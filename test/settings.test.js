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

	it("defaults to Gemma with no stored model", () => {
		expect(settings.getModelId()).toBe(settings.FREE_DEFAULT);
		expect(settings.FREE_DEFAULT).toBe("@cf/google/gemma-4-26b-a4b-it");
	});

	it("honours a stored paid model regardless of the old plan flag", () => {
		setClays({ CF_PAID_PLAN: false, CF_MODEL: "@cf/deepseek-ai/deepseek-v4.1-flash-1017" });
		expect(settings.getModelId()).toBe("@cf/deepseek-ai/deepseek-v4.1-flash-1017");
	});

	it("falls back to Gemma for an unknown model id", () => {
		setClays({ CF_MODEL: "@cf/retired/model" });
		expect(settings.getModelId()).toBe(settings.FREE_DEFAULT);
	});

	it("keeps the free model selectable", () => {
		setClays({ CF_MODEL: "@cf/google/gemma-4-26b-a4b-it" });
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

	it("defaults Index feed copying off and honours the toggle", () => {
		expect(settings.getIndexNotes()).toBe(false);
		setClays({ SEND_INDEX_NOTES: true });
		expect(settings.getIndexNotes()).toBe(true);
		setClays({ SEND_INDEX_NOTES: false });
		expect(settings.getIndexNotes()).toBe(false);
	});

});
