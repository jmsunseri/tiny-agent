import { describe, expect, it } from "vitest";
import clayConfig from "../src/pkjs/lib/clay-config.js";

const settings = {
	CF_ACCOUNT_ID: "abc",
	CF_API_TOKEN: "def",
	CF_PAID_PLAN: true,
	CF_MODEL: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
	UNIT_PREFERENCE: "auto",
	VIBRATION: true,
	CONFIRM_TRANSCRIPT: false,
	FONT_OVERRIDE: "system",
	themeBackground: "#FFFFFF",
	themeAccent: "#FF0000",
	themeUserText: "#0000AA",
	themeAgentText: "#AA0000",
	VERSION: "0.1.0",
};

describe("Clay config", () => {
	it("builds four tabs", () => {
		const config = clayConfig.buildConfig(settings, []);
		const tabs = config.find(item => item.id === "page-tabs");
		expect(tabs.options.map(option => option.value)).toEqual(["setup", "options", "history", "about"]);
	});

	it("puts every visible item in a tab group", () => {
		const config = clayConfig.buildConfig(settings, []);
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
		]);
		const historyItem = config.find(item => item.group === "history" && typeof item.defaultValue === "string" && item.defaultValue.includes("<strong>Me"));
		expect(historyItem.defaultValue).toContain("<strong>Me:</strong> hello");
		expect(historyItem.defaultValue).toContain("<strong>Tiny:</strong> hi");
	});

	it("offers every model to a paid account, including the free one", () => {
		const config = clayConfig.buildConfig(settings, []);
		const select = config.find(item => item.messageKey === "CF_MODEL");
		expect(select.options).toHaveLength(4);
		expect(select.options.map(option => option.value)).toContain("@cf/google/gemma-4-26b-a4b-it");
	});

	it("keeps Gemma selected when a paid account chose it", () => {
		const config = clayConfig.buildConfig({ ...settings, CF_MODEL: "@cf/google/gemma-4-26b-a4b-it" }, []);
		const select = config.find(item => item.messageKey === "CF_MODEL");
		expect(select.defaultValue).toBe("@cf/google/gemma-4-26b-a4b-it");
	});

	it("only offers the free model on a free account", () => {
		const config = clayConfig.buildConfig({ ...settings, CF_PAID_PLAN: false }, []);
		const select = config.find(item => item.messageKey === "CF_MODEL");
		expect(select.options.map(option => option.value)).toEqual(["@cf/google/gemma-4-26b-a4b-it"]);
		expect(select.defaultValue).toBe("@cf/google/gemma-4-26b-a4b-it");
	});

	it("does not render a reasoning control", () => {
		const config = clayConfig.buildConfig(settings, []);
		expect(config.some(item => item.messageKey === "CF_REASONING_EFFORT")).toBe(false);
	});

});
