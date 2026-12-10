import { beforeEach, describe, expect, it } from "vitest";
import { setClaySettings } from "./helpers.mjs";
import settings from "../src/pkjs/agent/settings.js";

function setClaySettings(values) {
	setClaySettings(values);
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
			autoClose: 5,
			configOpen: false,
			configured: false,
		});
	});

	it("maps Clay values onto the watch", () => {
		setClaySettings({
			themeBackground: "#000000",
			themeAccent: "#aa0000",
			themeUserText: "#ffffff",
			themeAgentText: "#ff0000",
			FONT_OVERRIDE: "xlarge",
			CONFIRM_TRANSCRIPT: true,
			VIBRATION: false,
			AUTO_CLOSE_MINUTES: "15",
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
		expect(watch.autoClose).toBe(15);
		expect(watch.configured).toBe(true);
	});

	it("maps the dropdown's Never choice to 0 minutes", () => {
		setClaySettings({ AUTO_CLOSE_MINUTES: "0" });
		expect(settings.getAutoCloseMinutes()).toBe(0);
		setClaySettings({ AUTO_CLOSE_MINUTES: 0 });
		expect(settings.getAutoCloseMinutes()).toBe(0);
	});

	it("snaps auto-close minutes to the dropdown choices", () => {
		setClaySettings({ AUTO_CLOSE_MINUTES: 1 });
		expect(settings.getAutoCloseMinutes()).toBe(1);
		setClaySettings({ AUTO_CLOSE_MINUTES: 61 });
		expect(settings.getAutoCloseMinutes()).toBe(60);
		setClaySettings({ AUTO_CLOSE_MINUTES: 12.6 });
		expect(settings.getAutoCloseMinutes()).toBe(15);
		setClaySettings({ AUTO_CLOSE_MINUTES: 30 });
		expect(settings.getAutoCloseMinutes()).toBe(15);
		setClaySettings({ AUTO_CLOSE_MINUTES: "nonsense" });
		expect(settings.getAutoCloseMinutes()).toBe(5);
	});

	it("reports the settings page as open until it is closed again", () => {
		expect(settings.getWatchSettings().configOpen).toBe(false);
		settings.setConfigOpen(true);
		expect(settings.getWatchSettings().configOpen).toBe(true);
		settings.setConfigOpen(false);
		expect(settings.getWatchSettings().configOpen).toBe(false);
	});

	it("calls the page gone once it stops pinging", () => {
		// A page that has never pinged is not gone: it may simply be an older
		// build, and the watch's own cap still ends that hold.
		expect(settings.isConfigPageGone()).toBe(false);
		const now = Date.now;
		let clock = 1_700_000_000_000;
		Date.now = () => clock;
		try {
			settings.noteConfigPageAlive();
			clock += 10_000;
			expect(settings.isConfigPageGone()).toBe(false);
			clock += 20_000;
			expect(settings.isConfigPageGone()).toBe(true);
			settings.noteConfigPageAlive();
			expect(settings.isConfigPageGone()).toBe(false);
		} finally {
			Date.now = now;
		}
	});

	it("defaults to Gemma with no stored model", () => {
		expect(settings.getModelId()).toBe(settings.FREE_DEFAULT);
		expect(settings.FREE_DEFAULT).toBe("@cf/google/gemma-4-26b-a4b-it");
	});

	it("honours a stored paid model regardless of the old plan flag", () => {
		setClaySettings({ CF_PAID_PLAN: false, CF_MODEL: "@cf/deepseek-ai/deepseek-v4.1-flash-1017" });
		expect(settings.getModelId()).toBe("@cf/deepseek-ai/deepseek-v4.1-flash-1017");
	});

	it("falls back to Gemma for an unknown model id", () => {
		setClaySettings({ CF_MODEL: "@cf/retired/model" });
		expect(settings.getModelId()).toBe(settings.FREE_DEFAULT);
	});

	it("keeps the free model selectable", () => {
		setClaySettings({ CF_MODEL: "@cf/google/gemma-4-26b-a4b-it" });
		expect(settings.getModelId()).toBe("@cf/google/gemma-4-26b-a4b-it");
	});

	it("ignores a stored reasoning level", () => {
		setClaySettings({ CF_REASONING_EFFORT: "high" });
		expect(settings.getCloudflare()).not.toHaveProperty("effort");
	});

	it("normalises units", () => {
		setClaySettings({ UNIT_PREFERENCE: "auto" });
		expect(settings.getUnits()).toBe("");
		setClaySettings({ UNIT_PREFERENCE: "imperial" });
		expect(settings.getUnits()).toBe("imperial");
		setClaySettings({ UNIT_PREFERENCE: "nonsense" });
		expect(settings.getUnits()).toBe("");
	});

	it("defaults notes app copying off and honours the toggle", () => {
		expect(settings.getIndexNotes()).toBe(false);
		setClaySettings({ SEND_INDEX_NOTES: true });
		expect(settings.getIndexNotes()).toBe(true);
		setClaySettings({ SEND_INDEX_NOTES: false });
		expect(settings.getIndexNotes()).toBe(false);
	});

	it("defaults reminder app copying off and honours the toggle", () => {
		expect(settings.getIndexReminders()).toBe(false);
		setClaySettings({ SEND_INDEX_REMINDERS: true });
		expect(settings.getIndexReminders()).toBe(true);
		setClaySettings({ SEND_INDEX_REMINDERS: false });
		expect(settings.getIndexReminders()).toBe(false);
	});

	it("defaults timers and alarms to the watch and toggles independently", () => {
		expect(settings.getTimerOnPhone()).toBe(false);
		expect(settings.getAlarmOnPhone()).toBe(false);
		setClaySettings({ TIMER_ON_PHONE: true, ALARM_ON_PHONE: false });
		expect(settings.getTimerOnPhone()).toBe(true);
		expect(settings.getAlarmOnPhone()).toBe(false);
		setClaySettings({ TIMER_ON_PHONE: true, ALARM_ON_PHONE: true });
		expect(settings.getTimerOnPhone()).toBe(true);
		expect(settings.getAlarmOnPhone()).toBe(true);
		setClaySettings({ TIMER_ON_PHONE: false, ALARM_ON_PHONE: true });
		expect(settings.getTimerOnPhone()).toBe(false);
		expect(settings.getAlarmOnPhone()).toBe(true);
	});

});
