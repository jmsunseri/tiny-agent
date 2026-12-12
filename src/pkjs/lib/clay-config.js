/*
 * Builds the Clay configuration page: setup, options, notes, and about.
 */

const settingsLib = require("../agent/settings");

const DEFAULT_THEME = {
	background: "#FFFFFF",
	accent: "#FF0000",
	userText: "#0000AA",
	agentText: "#AA0000",
};

function esc(value) {
	return String(value == null ? "" : value).replace(/[&<>"']/g, character => ({
		"&": "&amp;",
		"<": "&lt;",
		">": "&gt;",
		'"': "&quot;",
		"'": "&#39;",
	}[character]));
}

function isOn(value, fallback) {
	if (value === undefined || value === null)
		return !!fallback;
	if (value === false || value === 0 || value === "0" || value === "false")
		return false;
	return true;
}

// Keep the dropdown on one of the supported choices, including a stored
// "Never" (0) or a value from an older build.
function autoCloseSelectValue(settings) {
	return String(settingsLib.normalizeAutoClose(settings.AUTO_CLOSE_MINUTES));
}

function tagGroup(items, group) {
	for (const item of items) {
		if (item.type === "section")
			tagGroup(item.items, group);
		else
			item.group = group;
	}
	return items;
}

const NOTES_PAGE_LIMIT = 50;
const NOTES_PAGE_CHARS = 60000;

const TAB_LABELS = {
	setup: "Setup",
	options: "Options",
	notes: "Notes",
	about: "About",
};

// Lead with what this person most likely needs next: notes once there are any,
// Options once setup is done, and Setup while it still needs doing.
function tabOrder(settings, noteCount) {
	const hasCredentials = !!String(settings.CF_ACCOUNT_ID || "").trim() &&
		!!String(settings.CF_API_TOKEN || "").trim();
	if (noteCount > 0)
		return ["notes", "options", "setup", "about"];
	if (hasCredentials)
		return ["options", "notes", "setup", "about"];
	return ["setup", "options", "notes", "about"];
}

// Clay embeds the whole config in a data: URI, so the tab can only carry a
// bounded window. The store keeps everything; this is just what the page sees.
function noteSize(note) {
	const title = String(note.title || "");
	const content = String(note.content || note.text || "");
	const items = Array.isArray(note.items) ? note.items : [];
	let size = title.length + content.length;
	for (const item of items)
		size += String(item).length;
	return size;
}

function notesPage(allNotes) {
	const out = [];
	let chars = 0;
	const ordered = (allNotes || []).slice().sort((a, b) =>
		((b.updatedAt || 0) - (a.updatedAt || 0)) ||
		((b.createdAt || 0) - (a.createdAt || 0)));
	for (const note of ordered) {
		const size = noteSize(note);
		if (out.length >= NOTES_PAGE_LIMIT)
			break;
		if (out.length && chars + size > NOTES_PAGE_CHARS)
			break;
		out.push({
			id: note.id,
			title: String(note.title || ""),
			content: String(note.content || note.text || ""),
			items: (Array.isArray(note.items) ? note.items : []).map(item => String(item)),
			createdAt: note.createdAt || 0,
			updatedAt: note.updatedAt || 0,
		});
		chars += size;
	}
	return out;
}

function buildConfig(settings, allNotes, noteStats) {
	const availableModels = settingsLib.MODELS;
	const fallbackModel = settingsLib.FREE_DEFAULT;
	const model = availableModels.some(item => item.id === settings.CF_MODEL)
		? settings.CF_MODEL
		: fallbackModel;
	const units = settings.UNIT_PREFERENCE || "";
	const font = settings.FONT_OVERRIDE || "system";
	const background = settings.themeBackground || DEFAULT_THEME.background;
	const accent = settings.themeAccent || DEFAULT_THEME.accent;
	const userText = settings.themeUserText || DEFAULT_THEME.userText;
	const agentText = settings.themeAgentText || DEFAULT_THEME.agentText;

	const setup = tagGroup([
		{
			type: "input",
			messageKey: "CF_ACCOUNT_ID",
			label: "Cloudflare account ID",
			defaultValue: settings.CF_ACCOUNT_ID || "",
			attributes: { placeholder: "e.g. 0123456789abcdef0123456789abcdef", autocapitalize: "off", autocorrect: "off", spellcheck: "false" },
		},
		{
			type: "input",
			messageKey: "CF_API_TOKEN",
			label: "Cloudflare API token",
			defaultValue: settings.CF_API_TOKEN || "",
			attributes: { type: "password", placeholder: "Workers AI API token", autocapitalize: "off", autocorrect: "off", spellcheck: "false" },
		},
		{
			type: "input",
			messageKey: "BRAVE_API_KEY",
			label: "Brave Search API key (optional, better results)",
			description: "Without a Brave key, web search uses free English Wikipedia. " +
				"Add a Brave Search API key for current news and better results. It is optional and stays on this phone.",
			defaultValue: settings.BRAVE_API_KEY || "",
			attributes: { type: "password", placeholder: "Optional Brave Search key", autocapitalize: "off", autocorrect: "off", spellcheck: "false" },
		},
		{
			type: "toggle",
			messageKey: "NEARBY_ALPHA",
			label: "Location services (Alpha)",
			description: "Tell you where you are and find businesses near you, with walk or drive times. Current location only. " +
				"Places and addresses use Google; routes use OSRM/OpenStreetMap. May break or become unavailable at any time.",
			defaultValue: isOn(settings.NEARBY_ALPHA, false),
		},
	], "setup");

	const options = tagGroup([
		{
			type: "select",
			id: "model-select",
			messageKey: "CF_MODEL",
			label: "Language model",
			defaultValue: model,
			description: "All models are Cloudflare-hosted with zero data retention.",
			options: availableModels.map(item => ({
				label: item.paid ? item.label + " (Paid Tier)" : item.label,
				value: item.id,
			})),
		},
		{
			type: "text",
			defaultValue: "<strong>Index Integration</strong>" +
				"<span class=\"description\" style=\"display:block;padding:0 0.75rem;\">" +
				"Go to Settings → General → Enable Index Feed. Notes, timers, alarms, and reminders sent " +
				"to the phone cannot be altered or deleted after being sent.</span>",
		},
		{
			type: "toggle",
			messageKey: "SEND_INDEX_NOTES",
			label: "Also save a copy to my notes app",
			defaultValue: isOn(settings.SEND_INDEX_NOTES, false),
		},
		{
			type: "toggle",
			messageKey: "SEND_INDEX_REMINDERS",
			label: "Also save reminders to my Pebble reminder app",
			defaultValue: isOn(settings.SEND_INDEX_REMINDERS, false),
		},
		{
			type: "toggle",
			messageKey: "TIMER_ON_PHONE",
			label: "Default: set timers on my phone instead of the watch",
			description: "This is the default when you do not say watch or phone. " +
				"Say \"on my watch\" or \"on my phone\" to choose for one timer.",
			defaultValue: isOn(settings.TIMER_ON_PHONE, false),
		},
		{
			type: "toggle",
			messageKey: "ALARM_ON_PHONE",
			label: "Default: set alarms on my phone instead of the watch",
			description: "This is the default when you do not say watch or phone. " +
				"Say \"on my watch\" or \"on my phone\" to choose for one alarm.",
			defaultValue: isOn(settings.ALARM_ON_PHONE, false),
		},
		{
			type: "text",
			defaultValue: "<strong>Theme</strong>" +
				"<span class=\"description\" style=\"display:block;padding:0 0.75rem;\">" +
				"Theme colours apply to the watch. The bar uses the accent colour; the mic stays white.</span>",
		},
		{
			type: "select",
			messageKey: "FONT_OVERRIDE",
			label: "Conversation text size",
			defaultValue: font,
			options: [
				{ label: "System setting", value: "system" },
				{ label: "Small (14)", value: "small" },
				{ label: "Medium (18)", value: "medium" },
				{ label: "Large (24)", value: "large" },
				{ label: "Extra large (28)", value: "xlarge" },
			],
		},
		{ type: "color", messageKey: "themeBackground", label: "Background", defaultValue: background, sunlight: false },
		{ type: "color", messageKey: "themeAccent", label: "Bar and accent", defaultValue: accent, sunlight: false },
		{ type: "color", messageKey: "themeUserText", label: "Your text", defaultValue: userText, sunlight: false },
		{ type: "color", messageKey: "themeAgentText", label: "Tiny's text", defaultValue: agentText, sunlight: false },
		{
			type: "text",
			defaultValue: "<strong>Misc settings</strong>",
		},
		{
			type: "select",
			messageKey: "UNIT_PREFERENCE",
			label: "Units",
			defaultValue: units,
			options: [
				{ label: "Automatic", value: "auto" },
				{ label: "Metric", value: "metric" },
				{ label: "Imperial", value: "imperial" },
			],
		},
		{
			type: "toggle",
			messageKey: "VIBRATION",
			label: "Vibrate on replies and timers",
			defaultValue: isOn(settings.VIBRATION, true),
		},
		{
			type: "toggle",
			messageKey: "CONFIRM_TRANSCRIPT",
			label: "Confirm each transcript before sending",
			defaultValue: isOn(settings.CONFIRM_TRANSCRIPT, false),
		},
		{
			type: "select",
			messageKey: "AUTO_CLOSE_MINUTES",
			label: "Close Tiny after inactivity",
			defaultValue: autoCloseSelectValue(settings),
			description: "Tiny closes itself when you stop interacting. Never keeps it open until you press back.",
			options: [
				{ label: "Never", value: "0" },
				{ label: "1 min", value: "1" },
				{ label: "5 min", value: "5" },
				{ label: "15 min", value: "15" },
				{ label: "60 min", value: "60" },
			],
		},
	], "options");

	const page = notesPage(allNotes);
	const base = noteStats || {
		count: (allNotes || []).length,
		maxNotes: 200,
		maxNoteChars: 2000,
	};
	const stats = Object.assign({}, base, {
		shown: page.length,
		hidden: Math.max(0, (base.count || 0) - page.length),
	});

	const notesTab = tagGroup([
		{
			type: "text",
			defaultValue: "Notes are stored only on this phone. Each note has a title, optional prose, and a list of items. " +
				"Expand a note to read it, or tap Edit to change its title, text, and items — deletions are made in edit mode too. " +
				"On the watch, press select and say \"make a note...\" or \"remember that...\".",
		},
		{
			type: "toggle",
			messageKey: "NOTE_AI_CLEAN",
			label: "Use AI to clean up note text",
			defaultValue: isOn(settings.NOTE_AI_CLEAN, true),
		},
		{
			type: "notes-list",
			id: "notes-list",
			messageKey: "NOTE_CHANGES",
			defaultValue: "",
			notes: page,
			stats: stats,
		},
		{
			type: "text",
			defaultValue: "The least recently changed notes are removed automatically when the note limit is reached.",
		},
	], "notes");

	const about = tagGroup([
		{
			type: "text",
			defaultValue: "<strong>Tiny Agent " + esc(settings.VERSION || "0.5.1") + "</strong><br>" +
				"A voice-first AI assistant for Pebble, built with Alloy and Poco.",
		},
		{
			type: "text",
			defaultValue: "<strong>How it works</strong><br>" +
				"Your speech is transcribed by the system dictation UI. The transcript goes to this phone, " +
				"which calls Cloudflare Workers AI with the account and token you configured.",
		},
		{
			type: "text",
			defaultValue: "<strong>Privacy</strong><br>" +
				"Cloudflare credentials and the full transcript stay in this phone's local storage. " +
				"Notes are stored on this phone. When note cleanup or a note update is enabled, the note text is sent to " +
				"Cloudflare Workers AI for that request; the original dictation is kept locally as a fallback. " +
				"If \"Also save a copy to my notes app\" is on, a copy of each new or updated note is passed to the " +
				"Pebble app, which saves it to the note destination you chose in the Index Agent settings. " +
				"If \"Also save reminders to my Pebble reminder app\" is on, each new reminder is passed to the " +
				"Pebble app and saved to the reminder destination you chose there. " +
				"If a timer or alarm is set to use your phone, the Pebble app opens your phone's clock app to create it. " +
				"Smart-home commands are sent to the Hue, Google Home, or Home Assistant Bridge plugin you installed; " +
				"that plugin keeps its own credentials and connection. " +
				"The watch keeps the last five exchanges in memory, plus your theme and pending timers. " +
				"Reminders are stored on this phone and inserted into the Pebble timeline through the Rebble timeline service. " +
				"Location uses the Pebble app's location permission and is used to answer weather questions. " +
				"If \"Location services (Alpha)\" is on, your location is sent to Google to describe where you are " +
				"and to find nearby businesses; a directions request also sends your location and destination to the public " +
				"OSRM/OpenStreetMap routing service. The feature is experimental and " +
				"may be broken or throttled at any time.",
		},
		{
			type: "text",
			defaultValue: "<strong>Legal</strong><br>" +
				"AI processing is provided by Cloudflare Workers AI and is subject to Cloudflare's terms: " +
				"https://www.cloudflare.com/website-terms/ and " +
				"https://developers.cloudflare.com/workers-ai/platform/terms/.<br>" +
				"Weather data is provided by Open-Meteo. Web results are provided by Brave Search when a key is configured " +
				"and by Wikipedia otherwise. Wikipedia content is available under the Creative Commons Attribution-ShareAlike licence. " +
				"If \"Location services (Alpha)\" is on, current-location and nearby results are provided courtesy of Google " +
				"Maps and walking/driving times are routed by the public FOSSGIS OSRM service using " +
				"OpenStreetMap data. OpenStreetMap data is © OpenStreetMap contributors and is available " +
				"under the Open Database License: https://www.openstreetmap.org/copyright. " +
				"Both services are experimental and may be throttled or changed at any time. " +
				"Reminders use the Rebble timeline service at timeline-api.rebble.io.<br><br>" +
				"Tiny Agent includes experimental technology and may sometimes provide inaccurate or offensive content. " +
				"Do not rely on it for medical, legal, financial, or other professional advice. " +
				"Content is provided for informational purposes only and is not a substitute for advice from a qualified professional.",
		},
		{
			type: "text",
			defaultValue: "<strong>Credits</strong><br>" +
				"The agent engine is adapted from Bobby, the Rebble AI Assistant, " +
				"Copyright 2025 Google LLC, licensed under the Apache License 2.0. " +
				"Bobby is not an official Google project. " +
				"See the LICENSE and NOTICE files in the source for details.",
		},
		{
			type: "submit",
			id: "clear-history",
			defaultValue: "Clear conversation history",
			attributes: { class: "secondary-submit" },
		},
	], "about");

	const order = tabOrder(settings, base.count || 0);

	return [
		{ type: "heading", defaultValue: "Tiny Agent", size: 1 },
		{
			type: "tabs",
			id: "page-tabs",
			defaultValue: order[0],
			options: order.map(value => ({ label: TAB_LABELS[value], value })),
		},
		...setup,
		...options,
		...notesTab,
		...about,
		// Hidden flags for the destructive actions, which only apply on Save.
		{
			type: "toggle",
			id: "clear-flag",
			messageKey: "CLEAR_HISTORY",
			defaultValue: false,
			group: "hidden",
		},
		{ type: "submit", id: "save", defaultValue: "Save" },
	];
}

module.exports = { buildConfig, DEFAULT_THEME, notesPage, NOTES_PAGE_LIMIT, NOTES_PAGE_CHARS };
