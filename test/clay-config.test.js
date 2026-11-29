import { describe, expect, it } from "vitest";
import clayConfig from "../src/pkjs/lib/clay-config.js";
import { notesListComponent } from "../src/pkjs/lib/notes-list.js";
import models from "../src/pkjs/agent/models.js";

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
		expect(tabs.options.map(option => option.value)).toEqual(["setup", "options", "notes", "about"]);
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
			{ id: "old", text: "milk", raw: "raw milk", createdAt: 1, updatedAt: 1 },
			{ id: "new", text: "eggs", raw: "raw eggs", createdAt: 2, updatedAt: 2 },
		]);
		const list = config.find(item => item.type === "notes-list");
		expect(list.notes.map(note => note.text)).toEqual(["eggs", "milk"]);
		expect(list.notes[0]).toEqual({ id: "new", text: "eggs", createdAt: 2, updatedAt: 2 });
		expect(list.notes[0]).not.toHaveProperty("raw");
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

	it("caps the data embedded in the Clay page", () => {
		const many = [];
		for (let i = 0; i < 80; i++)
			many.push({ id: "n" + i, text: "x".repeat(2000), createdAt: i, updatedAt: i });
		const page = clayConfig.notesPage(many);
		expect(page).toHaveLength(30);
		const chars = page.reduce((total, note) => total + note.text.length, 0);
		expect(chars).toBeLessThanOrEqual(clayConfig.NOTES_PAGE_CHARS);
		expect(page[0].id).toBe("n79");
	});

	it("lists the count and hides the overflow from the page", () => {
		const many = [];
		for (let i = 0; i < 60; i++)
			many.push({ id: "n" + i, text: "note", createdAt: i, updatedAt: i });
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
	});

	it("moves clear conversation into Options", () => {
		const config = clayConfig.buildConfig(settings, []);
		const clear = config.find(item => item.id === "clear-history");
		expect(clear.group).toBe("options");
		expect(config.some(item => item.group === "history")).toBe(false);
	});

	it("offers the Brave key on Setup and explains the Wikipedia fallback", () => {
		const config = clayConfig.buildConfig(settings, []);
		const brave = config.find(item => item.messageKey === "BRAVE_API_KEY");
		expect(brave.group).toBe("setup");
		expect(brave.label).toContain("optional");
		expect(config.some(item =>
			item.group === "setup" &&
			item.type === "text" &&
			item.defaultValue.includes("Wikipedia"))).toBe(true);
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

	it("offers every model to a paid account, including the free ones", () => {
		const config = clayConfig.buildConfig(settings, []);
		const select = config.find(item => item.messageKey === "CF_MODEL");
		expect(select.options).toHaveLength(models.MODELS.length);
		expect(select.options.map(option => option.value)).toContain(models.FREE_DEFAULT);
	});

	it("keeps the free default selected when a paid account chose it", () => {
		const config = clayConfig.buildConfig({ ...settings, CF_MODEL: models.FREE_DEFAULT }, []);
		const select = config.find(item => item.messageKey === "CF_MODEL");
		expect(select.defaultValue).toBe(models.FREE_DEFAULT);
	});

	it("only offers free models on a free account", () => {
		const config = clayConfig.buildConfig({ ...settings, CF_PAID_PLAN: false }, []);
		const select = config.find(item => item.messageKey === "CF_MODEL");
		const free = models.MODELS.filter(model => !model.paid).map(model => model.id);
		expect(select.options.map(option => option.value)).toEqual(free);
		expect(select.defaultValue).toBe(models.FREE_DEFAULT);
	});

	it("labels free-tier models in the dropdown", () => {
		const config = clayConfig.buildConfig(settings, []);
		const select = config.find(item => item.messageKey === "CF_MODEL");
		for (const option of select.options) {
			const model = models.find(option.value);
			expect(option.label).toBe(model.paid ? model.label : model.label + " (Free Tier)");
		}
	});

	it("does not render a reasoning control", () => {
		const config = clayConfig.buildConfig(settings, []);
		expect(config.some(item => item.messageKey === "CF_REASONING_EFFORT")).toBe(false);
	});

});
