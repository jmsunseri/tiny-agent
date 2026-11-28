/**
 * PebbleKit JS: the phone-side agent, Clay configuration, and watch bridge.
 */

const Clay = require("@rebble/clay");
const moddableProxy = require("@moddable/pebbleproxy");
const engine = require("./agent/engine");
const history = require("./agent/history");
const settingsLib = require("./agent/settings");
const location = require("./location");
const watch = require("./lib/watch");
const { buildConfig } = require("./lib/clay-config");
const { tabsComponent, clayTabsCustomFn } = require("./lib/clay-tabs");

const SETTINGS_KEY = "clay-settings";
const VERSION = "0.1.0";

const REGISTRATION_CONFIG = [
	{ type: "heading", defaultValue: "" },
	{ type: "text", defaultValue: "" },
	{ type: "tabs", id: "page-tabs", defaultValue: "setup", options: [] },
	{ type: "input" },
	{ type: "toggle" },
	{ type: "select", options: [] },
	{ type: "color" },
	{ type: "submit", defaultValue: "" },
];

const clay = new Clay(REGISTRATION_CONFIG, clayTabsCustomFn, { autoHandleEvents: false });
clay.registerComponent(tabsComponent);

function readSettings() {
	try {
		const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {};
		return Object.assign({}, settingsLib.DEFAULTS, raw, { VERSION: VERSION });
	}
	catch (error) {
		return Object.assign({}, settingsLib.DEFAULTS, { VERSION: VERSION });
	}
}

function saveSettings(settings) {
	try {
		localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
	}
	catch (error) {
		console.log("tiny-agent: settings save failed: " + error);
	}
}

function send(payload, callback) {
	Pebble.sendAppMessage(
		payload,
		function() {
			if (callback)
				callback(null);
		},
		function(error) {
			if (callback)
				callback(error || true);
		}
	);
}

function sendReply(text) {
	send({ Reply: String(text || "").slice(0, 700) });
}

function sendSettings() {
	send({ Settings: JSON.stringify(settingsLib.getWatchSettings()) });
}

function handlePrompt(text) {
	const prompt = String(text || "").trim();
	if (!prompt)
		return;
	try {
		engine.runTurn({
			prompt: prompt,
			done: function(error, reply) {
				if (error) {
					sendReply(error.message || "The assistant failed.");
					return;
				}
				sendReply(reply);
			}
		});
	}
	catch (error) {
		console.log("tiny-agent: agent failed: " + error);
		sendReply("Something went wrong. Try again.");
	}
}

function handleHistoryRequest() {
	const all = history.load().turns || [];
	const turns = all.slice(-10);
	if (!turns.length) {
		send({ HistoryReset: 1 });
		send({ HistoryDone: 1 });
		return;
	}
	let index = 0;
	function next() {
		if (index >= turns.length) {
			send({ HistoryDone: 1 });
			return;
		}
		const turn = turns[index];
		send({
			HistoryItem: JSON.stringify({
				i: index,
				n: turns.length,
				role: turn.role,
				text: turn.text,
				at: turn.at || 0
			})
		}, function(error) {
			if (error) {
				console.log("tiny-agent: history send failed: " + error);
				return;
			}
			index++;
			setTimeout(next, 40);
		});
	}
	next();
}

function handleEvent(raw) {
	let event;
	try {
		event = JSON.parse(raw);
	}
	catch (error) {
		return;
	}
	if (!event || event.type !== "completed")
		return;
	const line = (event.kind === "alarm" ? "Alarm — " : "Timer done — ") + event.text + ".";
	history.append("assistant", line);
}

Pebble.addEventListener("ready", function(event) {
	console.log("tiny-agent pkjs: ready");
	moddableProxy.readyReceived(event);
	history.begin();
	if (settingsLib.isLocationEnabled())
		location.update();
});

Pebble.addEventListener("appmessage", function(event) {
	if (moddableProxy.appMessageReceived(event))
		return;
	const payload = event.payload || {};
	if (typeof payload.Prompt === "string")
		handlePrompt(payload.Prompt);
	if (payload.HistoryRequest)
		handleHistoryRequest();
	if (payload.SettingsRequest)
		sendSettings();
	if (typeof payload.Event === "string")
		handleEvent(payload.Event);
});

Pebble.addEventListener("showConfiguration", function() {
	const current = readSettings();
	const turns = history.load().turns || [];
	clay.config = buildConfig(current, turns);
	clay.setSettings(current);
	try {
		if (typeof Pebble.getActiveWatchInfo === "function") {
			const info = Pebble.getActiveWatchInfo();
			if (info)
				clay.meta.activeWatchInfo = info;
		}
	}
	catch (error) {}
	if (!clay.meta.activeWatchInfo)
		clay.meta.activeWatchInfo = { platform: "emery", firmware: { major: 3, minor: 0 } };
	Pebble.openURL(clay.generateUrl());
});

Pebble.addEventListener("webviewclosed", function(event) {
	if (!event || !event.response)
		return;
	let raw;
	try {
		raw = clay.getSettings(event.response, false);
	}
	catch (error) {
		console.log("tiny-agent: bad config response: " + error);
		return;
	}
	const values = {};
	for (const key of Object.keys(raw)) {
		const value = raw[key];
		values[key] = value && typeof value === "object" && "value" in value ? value.value : value;
	}
	const clearRequested = !!values.CLEAR_HISTORY && values.CLEAR_HISTORY !== "false" && values.CLEAR_HISTORY !== 0;
	delete values.CLEAR_HISTORY;

	const current = readSettings();
	const next = Object.assign(current, values, { VERSION: VERSION });
	saveSettings(next);

	if (clearRequested) {
		history.clear();
		send({ HistoryReset: 1 });
	}

	sendSettings();
	if (settingsLib.isLocationEnabled())
		location.update();

});
