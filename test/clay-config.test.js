import { describe, expect, it } from "vitest";
import clayConfig from "../src/pkjs/lib/clay-config.js";
import { notesListComponent } from "../src/pkjs/lib/notes-list.js";
import models from "../src/pkjs/agent/models.js";

const settings = {
	CF_ACCOUNT_ID: "abc",
	CF_API_TOKEN: "def",
	CF_MODEL: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
	UNIT_PREFERENCE: "auto",
	VIBRATION: true,
	CONFIRM_TRANSCRIPT: false,
	FONT_OVERRIDE: "system",
	themeBackground: "#FFFFFF",
	themeAccent: "#FF0000",
	themeUserText: "#0000AA",
	themeAgentText: "#AA0000",
	VERSION: "0.5.2",
};

describe("Clay config", () => {
	it("builds four tabs, leading with Options once setup is saved", () => {
		const config = clayConfig.buildConfig(settings, []);
		const tabs = config.find(item => item.id === "page-tabs");
		expect(tabs.options.map(option => option.value)).toEqual(["options", "notes", "setup", "about"]);
		expect(tabs.defaultValue).toBe("options");
	});

	it("leads with Setup while it still needs doing", () => {
		const config = clayConfig.buildConfig({ ...settings, CF_ACCOUNT_ID: "", CF_API_TOKEN: "" }, []);
		const tabs = config.find(item => item.id === "page-tabs");
		expect(tabs.options.map(option => option.value)).toEqual(["setup", "options", "notes", "about"]);
		expect(tabs.defaultValue).toBe("setup");
	});

	it("leads with Notes with a single note, even before setup", () => {
		const config = clayConfig.buildConfig({ ...settings, CF_ACCOUNT_ID: "", CF_API_TOKEN: "" }, [
			{ id: "a", text: "milk", createdAt: 1, updatedAt: 1 },
		]);
		const tabs = config.find(item => item.id === "page-tabs");
		expect(tabs.options.map(option => option.value)).toEqual(["notes", "options", "setup", "about"]);
		expect(tabs.defaultValue).toBe("notes");
	});

	it("leads with Notes with several notes too", () => {
		const config = clayConfig.buildConfig(settings, [
			{ id: "a", text: "milk", createdAt: 1, updatedAt: 1 },
			{ id: "b", text: "eggs", createdAt: 2, updatedAt: 2 },
		]);
		const tabs = config.find(item => item.id === "page-tabs");
		expect(tabs.options.map(option => option.value)).toEqual(["notes", "options", "setup", "about"]);
	});

	it("puts every visible item in a tab group", () => {
		const config = clayConfig.buildConfig(settings, []);
		const groups = new Set(config.filter(item => item.group).map(item => item.group));
		expect(groups.has("setup")).toBe(true);
		expect(groups.has("options")).toBe(true);
		expect(groups.has("notes")).toBe(true);
		expect(groups.has("about")).toBe(true);
		expect(groups.has("hidden")).toBe(true);
	});

	it("renders notes newest first without exposing the raw capture", () => {
		const config = clayConfig.buildConfig(settings, [
			{ id: "old", title: "Milk", content: "raw milk", createdAt: 1, updatedAt: 1 },
			{ id: "new", title: "Eggs", items: ["a"], createdAt: 2, updatedAt: 2 },
		]);
		const list = config.find(item => item.type === "notes-list");
		expect(list.messageKey).toBe("NOTE_CHANGES");
		expect(list.notes.map(note => note.title)).toEqual(["Eggs", "Milk"]);
		expect(list.notes[0]).toEqual({
			id: "new",
			title: "Eggs",
			content: "",
			items: ["a"],
			createdAt: 2,
			updatedAt: 2,
		});
		expect(list.notes[0]).not.toHaveProperty("raw");
	});

	it("renders a note title, prose, and list items", () => {
		const config = clayConfig.buildConfig(settings, [
			{ id: "a", title: "Groceries", content: "For dinner", items: ["milk", "eggs"], createdAt: 1, updatedAt: 1 },
		]);
		const list = config.find(item => item.type === "notes-list");
		expect(list.notes[0]).toMatchObject({
			title: "Groceries",
			content: "For dinner",
			items: ["milk", "eggs"],
		});
	});

	it("orders notes by the last edit, not just creation", () => {
		const config = clayConfig.buildConfig(settings, [
			{ id: "old-but-edited", text: "milk", createdAt: 1, updatedAt: 5 },
			{ id: "new-untouched", text: "eggs", createdAt: 4, updatedAt: 4 },
		]);
		const list = config.find(item => item.type === "notes-list");
		expect(list.notes.map(note => note.id)).toEqual(["old-but-edited", "new-untouched"]);
	});

	it("turns the AI cleanup toggle on by default", () => {
		const config = clayConfig.buildConfig(settings, []);
		const toggle = config.find(item => item.messageKey === "NOTE_AI_CLEAN");
		expect(toggle.defaultValue).toBe(true);
		expect(toggle.group).toBe("notes");
	});

	it("uses orange headers instead of boxed sections", () => {
		const config = clayConfig.buildConfig(settings, []);
		const header = name => config.find(item =>
			item.type === "text" && item.defaultValue.includes("<strong>" + name + "</strong>"));
		const index = header("Index Integration");
		expect(index.defaultValue).toContain("Settings → General");
		expect(index.defaultValue).toContain("Enable Index Feed");
		expect(index.defaultValue).toContain("Notes, timers, alarms, and reminders sent to the phone");
		expect(index.defaultValue).toContain("cannot be altered or deleted after being sent");
		expect(index.defaultValue).toContain('class="description"');
		expect(header("Theme").defaultValue).toContain('class="description"');
		expect(header("Misc settings")).toBeTruthy();
		expect(config.some(item => item.type === "section")).toBe(false);
	});

	it("lists all four Index options under the Index header", () => {
		const config = clayConfig.buildConfig(settings, []);
		const index = config.findIndex(item =>
			item.defaultValue && item.defaultValue.includes("<strong>Index Integration</strong>"));
		const theme = config.findIndex(item =>
			item.defaultValue && item.defaultValue.includes("<strong>Theme</strong>"));
		expect(index).toBeGreaterThan(-1);
		const toggles = config.slice(index + 1, theme).filter(item => item.type === "toggle");
		expect(toggles.map(toggle => toggle.messageKey)).toEqual([
			"SEND_INDEX_NOTES",
			"SEND_INDEX_REMINDERS",
			"TIMER_ON_PHONE",
			"ALARM_ON_PHONE",
		]);
		expect(toggles.filter(toggle => !toggle.description).map(toggle => toggle.messageKey))
			.toEqual(["SEND_INDEX_NOTES", "SEND_INDEX_REMINDERS"]);
		expect(toggles.every(toggle => toggle.group === "options")).toBe(true);
	});

	it("puts the Index header above the theme header and colour choices", () => {
		const config = clayConfig.buildConfig(settings, []);
		const index = config.findIndex(item =>
			item.defaultValue && item.defaultValue.includes("<strong>Index Integration</strong>"));
		const theme = config.findIndex(item =>
			item.defaultValue && item.defaultValue.includes("<strong>Theme</strong>"));
		const colour = config.findIndex(item => item.type === "color");
		expect(theme).toBeGreaterThan(index);
		expect(colour).toBeGreaterThan(theme);
	});

	it("puts the Misc settings header after the theme colours and before Units", () => {
		const config = clayConfig.buildConfig(settings, []);
		const misc = config.findIndex(item =>
			item.defaultValue && item.defaultValue.includes("<strong>Misc settings</strong>"));
		const units = config.findIndex(item => item.messageKey === "UNIT_PREFERENCE");
		const colour = config.findIndex(item => item.type === "color");
		expect(misc).toBeGreaterThan(colour);
		expect(units).toBeGreaterThan(misc);
	});

	it("offers the notes app copy off by default", () => {
		const config = clayConfig.buildConfig(settings, []);
		const toggle = config.find(item => item.messageKey === "SEND_INDEX_NOTES");
		expect(toggle.defaultValue).toBe(false);
		expect(toggle.group).toBe("options");
	});

	it("keeps the notes app copy on when stored", () => {
		const config = clayConfig.buildConfig({ ...settings, SEND_INDEX_NOTES: true }, []);
		const toggle = config.find(item => item.messageKey === "SEND_INDEX_NOTES");
		expect(toggle.defaultValue).toBe(true);
	});

	it("offers the reminder app copy off by default", () => {
		const config = clayConfig.buildConfig(settings, []);
		const toggle = config.find(item => item.messageKey === "SEND_INDEX_REMINDERS");
		expect(toggle.defaultValue).toBe(false);
		expect(toggle.group).toBe("options");
	});

	it("keeps the reminder app copy on when stored", () => {
		const config = clayConfig.buildConfig({ ...settings, SEND_INDEX_REMINDERS: true }, []);
		const toggle = config.find(item => item.messageKey === "SEND_INDEX_REMINDERS");
		expect(toggle.defaultValue).toBe(true);
	});

	it("offers independent watch-or-phone choices for timers and alarms", () => {
		const config = clayConfig.buildConfig(settings, []);
		const timer = config.find(item => item.messageKey === "TIMER_ON_PHONE");
		const alarm = config.find(item => item.messageKey === "ALARM_ON_PHONE");
		expect(timer.defaultValue).toBe(false);
		expect(alarm.defaultValue).toBe(false);
		expect(timer.group).toBe("options");
		expect(alarm.group).toBe("options");
		expect(timer.label).toContain("Default");
		expect(alarm.label).toContain("Default");
		expect(timer.label).toContain("instead of the watch");
		expect(alarm.label).toContain("instead of the watch");
		expect(timer.description).toContain("default");
		expect(alarm.description).toContain("default");
		expect(timer.description).toContain("on my watch");
		expect(alarm.description).toContain("on my phone");
	});

	it("keeps independent timer and alarm phone choices when stored", () => {
		const config = clayConfig.buildConfig({ ...settings, TIMER_ON_PHONE: true }, []);
		expect(config.find(item => item.messageKey === "TIMER_ON_PHONE").defaultValue).toBe(true);
		expect(config.find(item => item.messageKey === "ALARM_ON_PHONE").defaultValue).toBe(false);
		const second = clayConfig.buildConfig({ ...settings, ALARM_ON_PHONE: true }, []);
		expect(second.find(item => item.messageKey === "TIMER_ON_PHONE").defaultValue).toBe(false);
		expect(second.find(item => item.messageKey === "ALARM_ON_PHONE").defaultValue).toBe(true);
	});

	it("caps the data embedded in the Clay page", () => {
		const many = [];
		for (let i = 0; i < 80; i++)
			many.push({ id: "n" + i, title: "n" + i, content: "x".repeat(1990), createdAt: i, updatedAt: i });
		const page = clayConfig.notesPage(many);
		expect(page).toHaveLength(30);
		const chars = page.reduce((total, note) =>
			total + note.title.length + note.content.length +
			note.items.reduce((sum, item) => sum + item.length, 0), 0);
		expect(chars).toBeLessThanOrEqual(clayConfig.NOTES_PAGE_CHARS);
		expect(page[0].id).toBe("n79");
	});

	it("lists the count and hides the overflow from the page", () => {
		const many = [];
		for (let i = 0; i < 60; i++)
			many.push({ id: "n" + i, title: "note", createdAt: i, updatedAt: i });
		const config = clayConfig.buildConfig(settings, many, {
			count: 60,
			maxNotes: 200,
			maxNoteChars: 2000,
		});
		const list = config.find(item => item.type === "notes-list");
		expect(list.stats.shown).toBe(50);
		expect(list.stats.hidden).toBe(10);
	});

	it("does not expose a total character budget", () => {
		const config = clayConfig.buildConfig(settings, []);
		const list = config.find(item => item.type === "notes-list");
		expect(list.stats).not.toHaveProperty("chars");
		expect(list.stats).not.toHaveProperty("maxChars");
		const pruning = config.find(item => item.group === "notes" && typeof item.defaultValue === "string" && item.defaultValue.includes("least recently"));
		expect(pruning.defaultValue).not.toContain("character");
	});

	it("drops the page description and the newest-first line", () => {
		const config = clayConfig.buildConfig(settings, []);
		expect(config.some(item => item.defaultValue === "Setup, appearance, notes, and legal information.")).toBe(false);
		const intro = config.find(item => item.group === "notes" && typeof item.defaultValue === "string" && item.defaultValue.includes("Notes are stored"));
		expect(intro.defaultValue).not.toContain("newest");
		expect(intro.defaultValue).toContain("tap Edit");
	});

	it("tucks clear conversation away in About", () => {
		const config = clayConfig.buildConfig(settings, []);
		const clear = config.find(item => item.id === "clear-history");
		expect(clear.group).toBe("about");
		expect(config.some(item => item.group === "history")).toBe(false);
	});

	it("does not explain the missing history tab", () => {
		const config = clayConfig.buildConfig(settings, []);
		expect(config.some(item =>
			typeof item.defaultValue === "string" &&
			item.defaultValue.includes("no longer shown in a tab"))).toBe(false);
	});

	it("offers the Brave key on Setup and explains the Wikipedia fallback", () => {
		const config = clayConfig.buildConfig(settings, []);
		const brave = config.find(item => item.messageKey === "BRAVE_API_KEY");
		expect(brave.group).toBe("setup");
		expect(brave.label).toContain("optional");
		expect(brave.description).toContain("Wikipedia");
		expect(config.some(item =>
			item.group === "setup" &&
			item.type === "text" &&
			typeof item.defaultValue === "string" &&
			item.defaultValue.includes("Wikipedia"))).toBe(false);
	});

	it("offers the alpha nearby toggle on Setup, off by default, with the Google disclosure", () => {
		const config = clayConfig.buildConfig(settings, []);
		const toggle = config.find(item => item.messageKey === "NEARBY_ALPHA");
		expect(toggle).toMatchObject({ type: "toggle", group: "setup" });
		expect(toggle.defaultValue).toBe(false);
		expect(toggle.label).toContain("Alpha");
		expect(toggle.description).toContain("Google");
		expect(toggle.description).toContain("unavailable");
		expect(toggle.description).toContain("location");
		expect(toggle.description).toContain("OSRM");

		const enabled = clayConfig.buildConfig({ ...settings, NEARBY_ALPHA: true }, []);
		expect(enabled.find(item => item.messageKey === "NEARBY_ALPHA").defaultValue).toBe(true);
	});

	it("does not show the Cloudflare setup paragraph", () => {
		const config = clayConfig.buildConfig(settings, []);
		expect(config.some(item =>
			typeof item.defaultValue === "string" &&
			item.defaultValue.includes("Tiny Agent talks to Cloudflare"))).toBe(false);
	});

	it("gives the notes component the Clay tab helper's hide and show methods", () => {
		// Clay's tab helper calls hide()/show() on every grouped item. These are
		// manipulator methods, not automatic ClayItem methods; without them the
		// first tab change throws and the whole page stops responding.
		expect(typeof notesListComponent.manipulator.get).toBe("function");
		expect(typeof notesListComponent.manipulator.set).toBe("function");
		expect(typeof notesListComponent.manipulator.hide).toBe("function");
		expect(typeof notesListComponent.manipulator.show).toBe("function");
	});

	it("does not offer clear all notes", () => {
		const config = clayConfig.buildConfig(settings, []);
		expect(config.some(item => item.id === "clear-notes")).toBe(false);
		expect(config.some(item => item.messageKey === "CLEAR_NOTES")).toBe(false);
	});

	it("offers all seven models in Options and notes their data policy", () => {
		const config = clayConfig.buildConfig(settings, []);
		const select = config.find(item => item.messageKey === "CF_MODEL");
		expect(select.group).toBe("options");
		expect(select.options).toHaveLength(7);
		expect(select.options.map(option => option.value)).toContain(models.FREE_DEFAULT);
		expect(select.description).toContain("zero data retention");
	});

	it("has no paid plan toggle", () => {
		const config = clayConfig.buildConfig(settings, []);
		expect(config.some(item => item.id === "plan-toggle")).toBe(false);
		expect(config.some(item => item.messageKey === "CF_PAID_PLAN")).toBe(false);
	});

	it("defaults to Gemma when no model is stored", () => {
		const config = clayConfig.buildConfig({ ...settings, CF_MODEL: "" }, []);
		const select = config.find(item => item.messageKey === "CF_MODEL");
		expect(select.defaultValue).toBe(models.FREE_DEFAULT);
	});

	it("keeps a stored paid model selected", () => {
		const config = clayConfig.buildConfig({ ...settings, CF_MODEL: "@cf/zai-org/glm-5.3" }, []);
		const select = config.find(item => item.messageKey === "CF_MODEL");
		expect(select.defaultValue).toBe("@cf/zai-org/glm-5.3");
	});

	it("labels only the paid models as Paid Tier", () => {
		const config = clayConfig.buildConfig(settings, []);
		const select = config.find(item => item.messageKey === "CF_MODEL");
		for (const option of select.options) {
			const model = models.find(option.value);
			expect(option.label).toBe(model.paid ? model.label + " (Paid Tier)" : model.label);
		}
		const labels = select.options.map(option => option.label);
		expect(labels.filter(label => label.endsWith("(Paid Tier)"))).toHaveLength(4);
	});

	it("does not render a reasoning control", () => {
		const config = clayConfig.buildConfig(settings, []);
		expect(config.some(item => item.messageKey === "CF_REASONING_EFFORT")).toBe(false);
	});

	it("offers an inactivity dropdown from never to an hour", () => {
		const config = clayConfig.buildConfig(settings, []);
		const select = config.find(item => item.messageKey === "AUTO_CLOSE_MINUTES");
		expect(select.group).toBe("options");
		expect(select.type).toBe("select");
		expect(select.options.map(option => option.label)).toEqual(["Never", "1 min", "5 min", "15 min", "60 min"]);
		expect(select.options.map(option => option.value)).toEqual(["0", "1", "5", "15", "60"]);
		expect(select.defaultValue).toBe("5");
		expect(select.description).toContain("Never");
	});

	it("shows the Never choice when auto-close is off", () => {
		const config = clayConfig.buildConfig({ ...settings, AUTO_CLOSE_MINUTES: 0 }, []);
		const select = config.find(item => item.messageKey === "AUTO_CLOSE_MINUTES");
		expect(select.defaultValue).toBe("0");
	});

	it("keeps a stored auto-close choice selected", () => {
		const config = clayConfig.buildConfig({ ...settings, AUTO_CLOSE_MINUTES: "15" }, []);
		const select = config.find(item => item.messageKey === "AUTO_CLOSE_MINUTES");
		expect(select.defaultValue).toBe("15");
	});

});
