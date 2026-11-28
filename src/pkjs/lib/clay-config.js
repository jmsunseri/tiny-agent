/*
 * Builds the Clay configuration page: setup, options, history, and about.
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

function tagGroup(items, group) {
	for (const item of items) {
		if (item.type === "section")
			tagGroup(item.items, group);
		else
			item.group = group;
	}
	return items;
}

function historyHtml(turns) {
	if (!turns || !turns.length)
		return "No conversation yet.";
	const lines = turns.slice(-100).reverse().map(turn => {
		const who = turn.role === "user" ? "Me" : "Tiny";
		const at = turn.at ? new Date(turn.at).toLocaleString() : "";
		return "<strong>" + who + ":</strong> " + esc(turn.text) +
			(at ? "<br><small>" + esc(at) + "</small>" : "");
	});
	return lines.join("<hr>");
}

function buildConfig(settings, turns) {
	const paid = isOn(settings.CF_PAID_PLAN, false);
	const paidModels = settingsLib.MODELS.filter(item => item.paid);
	const model = paidModels.some(item => item.id === settings.CF_MODEL) ? settings.CF_MODEL : settingsLib.PAID_DEFAULT;
	const effort = settings.CF_REASONING_EFFORT || "low";
	const units = settings.UNIT_PREFERENCE || "";
	const font = settings.FONT_OVERRIDE || "system";
	const background = settings.themeBackground || DEFAULT_THEME.background;
	const accent = settings.themeAccent || DEFAULT_THEME.accent;
	const userText = settings.themeUserText || DEFAULT_THEME.userText;
	const agentText = settings.themeAgentText || DEFAULT_THEME.agentText;

	const setup = tagGroup([
		{
			type: "text",
			defaultValue: "Tiny Agent talks to Cloudflare Workers AI directly from this phone. " +
				"Your API token stays in this phone's local storage and is never sent to the watch.",
		},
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
			type: "toggle",
			id: "plan-toggle",
			messageKey: "CF_PAID_PLAN",
			label: "Workers Paid plan",
			defaultValue: paid,
		},
		{
			type: "select",
			id: "model-select",
			messageKey: "CF_MODEL",
			label: "Language model",
			defaultValue: model,
			options: paidModels.map(item => ({ label: item.label, value: item.id })),
		},
		{
			type: "text",
			defaultValue: "Free plan uses Gemma 4 26B. Paid plans can choose DeepSeek, Inkling, or GLM.",
		},
		{
			type: "select",
			messageKey: "CF_REASONING_EFFORT",
			label: "Reasoning effort",
			defaultValue: effort,
			options: [
				{ label: "None", value: "none" },
				{ label: "Low", value: "low" },
				{ label: "High", value: "high" },
			],
		},
		{
			type: "input",
			messageKey: "BRAVE_API_KEY",
			label: "Brave Search API key (optional)",
			defaultValue: settings.BRAVE_API_KEY || "",
			attributes: { type: "password", placeholder: "Optional Brave Search key", autocapitalize: "off", autocorrect: "off", spellcheck: "false" },
		},
	], "setup");

	const options = tagGroup([
		{
			type: "text",
			defaultValue: "Theme colours apply to the watch. The bar uses the accent colour; the mic stays white.",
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
			type: "toggle",
			messageKey: "LOCATION_ENABLED",
			label: "Share phone location for weather",
			defaultValue: isOn(settings.LOCATION_ENABLED, false),
			description: "After enabling this, allow location access for the Pebble app on your phone. Weather for named cities works without it.",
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
	], "options");

	const historyTab = tagGroup([
		{
			type: "text",
			defaultValue: "This is the full conversation stored on this phone. The watch keeps only the last five exchanges on screen.",
		},
		{
			type: "text",
			defaultValue: historyHtml(turns),
		},
		{
			type: "submit",
			id: "clear-history",
			defaultValue: "Clear conversation history",
		},
	], "history");

	const about = tagGroup([
		{
			type: "text",
			defaultValue: "<strong>Tiny Agent " + esc(settings.VERSION || "0.1.0") + "</strong><br>" +
				"A voice-first AI assistant for Pebble, built with Alloy and Poco.",
		},
		{
			type: "text",
			defaultValue: "<strong>How it works</strong><br>" +
				"Your speech is transcribed by the system dictation UI. The transcript goes to this phone, " +
				"which calls Cloudflare Workers AI with the account and token you configured. " +
				"Only the last two exchanges are sent as conversation context.",
		},
		{
			type: "text",
			defaultValue: "<strong>Privacy</strong><br>" +
				"Cloudflare credentials and the full transcript stay in this phone's local storage. " +
				"The watch keeps the last five exchanges in memory, plus your theme and pending timers. " +
				"Reminders are stored on this phone and inserted into the Pebble timeline through the Rebble timeline service. " +
				"Location is used only when you enable it, and only to answer weather questions.",
		},
		{
			type: "text",
			defaultValue: "<strong>Legal</strong><br>" +
				"AI processing is provided by Cloudflare Workers AI and is subject to Cloudflare's terms: " +
				"https://www.cloudflare.com/website-terms/ and " +
				"https://developers.cloudflare.com/workers-ai/platform/terms/.<br>" +
				"Weather data is provided by Open-Meteo. Web results are provided by Brave Search. " +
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
	], "about");

	return [
		{ type: "heading", defaultValue: "Tiny Agent", size: 1 },
		{ type: "text", defaultValue: "Setup, appearance, history, and legal information." },
		{
			type: "tabs",
			id: "page-tabs",
			defaultValue: "setup",
			options: [
				{ label: "Setup", value: "setup" },
				{ label: "Options", value: "options" },
				{ label: "History", value: "history" },
				{ label: "About", value: "about" },
			],
		},
		...setup,
		...options,
		...historyTab,
		...about,
		// Hidden submit flag for the history tab.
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

module.exports = { buildConfig, DEFAULT_THEME };
