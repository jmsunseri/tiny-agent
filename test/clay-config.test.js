import { describe, expect, it } from "vitest";
import clayConfig from "../src/pkjs/lib/clay-config.js";

const settings = {
	CF_ACCOUNT_ID: "abc",
	CF_API_TOKEN: "def",
	CF_PAID_PLAN: true,
	CF_MODEL: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
	CF_REASONING_EFFORT: "low",
	LOCATION_ENABLED: false,
	UNIT_PREFERENCE: "auto",
	VIBRATION: true,
	CONFIRM_TRANSCRIPT: false,
	FONT_OVERRIDE: "system",
	themeBackground: "#FFFFFF",
	themeAccent: "#FF0000",
	themeUserText: "#0000AA",
	themeAgentText: "#AA0000",
	VERSION: "0.1.0",
	lastTest: "",
};

describe("Clay config", () => {
	it("builds four tabs", () => {
		const config = clayConfig.buildConfig(settings, [], "");
		const tabs = config.find(item => item.id === "page-tabs");
		expect(tabs.options.map(option => option.value)).toEqual(["setup", "options", "history", "about"]);
	});

	it("puts every visible item in a tab group", () => {
		const config = clayConfig.buildConfig(settings, [], "");
		const groups = new Set(config.filter(item => item.group).map(item => item.group));
		expect(groups.has("setup")).toBe(true);
		expect(groups.has("options")).toBe(true);
		expect(groups.has("history")).toBe(true);
		expect(groups.has("about")).toBe(true);
		expect(groups.has("hidden")).toBe(true);
	});

	it("renders the full transcript in the history tab", () => {
		const config = clayConfig.buildConfig(settings, [
			{ role: "user", text: "hello", at: 1 },
			{ role: "assistant", text: "hi", at: 2 },
		], "");
		const historyItem = config.find(item => item.group === "history" && typeof item.defaultValue === "string" && item.defaultValue.includes("<strong>Me"));
		expect(historyItem.defaultValue).toContain("<strong>Me:</strong> hello");
		expect(historyItem.defaultValue).toContain("<strong>Tiny:</strong> hi");
	});

	it("shows the last connection test result", () => {
		const config = clayConfig.buildConfig(Object.assign({}, settings, { lastTest: "OK" }), [], "OK");
		expect(config.some(item => typeof item.defaultValue === "string" && item.defaultValue.includes("Last test"))).toBe(true);
	});
});
