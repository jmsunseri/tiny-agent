/**
 * PebbleKit JS: the phone-side agent, Clay configuration, and watch bridge.
 */

const Clay = require("@rebble/clay");
const moddableProxy = require("@moddable/pebbleproxy");
const engine = require("./agent/engine");
const replies = require("./agent/replies");
const history = require("./agent/history");
const log = require("./agent/log");
const settingsLib = require("./agent/settings");
const notes = require("./lib/notes");
const location = require("./location");
const watch = require("./lib/watch");
const { buildConfig } = require("./lib/clay-config");
const { tabsComponent, clayTabsCustomFn } = require("./lib/clay-tabs");
const { notesListComponent } = require("./lib/notes-list");
const { parse: parseNoteChanges } = require("./lib/note-changes");
const indexFeed = require("./agent/index-feed");
const actionDialog = require("./lib/action-dialog");

const SETTINGS_KEY = "clay-settings";
const VERSION = "0.5.1";

// A config page cannot outlive this JS session: the phone app closes it when the
// watchapp's JS session ends. So a page flag left over from an earlier session
// describes a page that is already gone, and holding the watch open for it would
// be holding it open for nothing.
settingsLib.setConfigOpen(false);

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
clay.registerComponent(notesListComponent);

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
		log.error("settings.save", error);
	}
}

function flag(value) {
	if (value === undefined || value === null)
		return false;
	return !(value === false || value === 0 || value === "0" || value === "false");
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

function sendReply(text, attribution) {
	const payload = { Reply: String(text || "").slice(0, 700) };
	if (attribution)
		payload.Attribution = String(attribution).slice(0, 200);
	send(payload);
}

/*
 * An asynchronous note update can fail after the turn already said "Noted".
 * Post the failure into the conversation: the watch appends it if it is open,
 * and the transcript keeps it so the next history sync shows it if it was not.
 */
function notify(text) {
	const message = String(text || "").trim();
	if (!message)
		return;
	try {
		history.append("assistant", message);
	}
	catch (error) {}
	send({ Error: message.slice(0, 700) });
}

function sendSettings() {
	send({ Settings: JSON.stringify(settingsLib.getWatchSettings()) });
}

/*
 * Apply what the Notes tab staged. Edits land first so item removals can
 * target the edited list, and whole-note deletions run last; a deleted note
 * skips both. A manual edit forwards a copy exactly like a voice edit when
 * the notes-app copy option is on; copy() itself checks the toggle and
 * dedupes unchanged text, and format comparison keeps a re-saved note from
 * forwarding at all.
 */
function deletedSet(ids) {
	const set = {};
	for (let i = 0; i < ids.length; i++)
		set[ids[i]] = true;
	return set;
}

function applyNoteEdit(edit, deleted) {
	if (deleted[edit.id])
		return;
	const note = notes.get(edit.id);
	if (!note)
		return;
	const before = notes.format(note);
	const updated = notes.applyManualEdit(edit.id, edit);
	if (updated && notes.format(updated) !== before)
		indexFeed.copy(updated);
}

function applyNoteEdits(edits, deleted) {
	for (let i = 0; i < edits.length; i++)
		applyNoteEdit(edits[i], deleted);
}

function applyItemRemovals(groups, deleted) {
	for (let i = 0; i < groups.length; i++) {
		if (deleted[groups[i].id])
			continue;
		const note = notes.get(groups[i].id);
		if (note)
			notes.removeItems(groups[i].id, groups[i].items, note.cleaned);
	}
}

function applyNoteChanges(changes) {
	const deleted = deletedSet(changes.notes);
	applyNoteEdits(changes.edits, deleted);
	applyItemRemovals(changes.items, deleted);
	for (let i = 0; i < changes.notes.length; i++)
		notes.remove(changes.notes[i]);
}

// The watch shows an X while a turn is running and sends Cancel instead of a
// new Prompt. Keeping the handle here lets an interrupted turn stop before it
// runs another stage or appends a late answer.
let activeTurn = null;

function cancelTurn() {
	const turn = activeTurn;
	if (!turn)
		return;
	activeTurn = null;
	try {
		if (turn.handle)
			turn.handle.cancel();
	}
	catch (error) {
		log.error("agent.cancel", error);
	}
}

function handlePrompt(text) {
	const prompt = String(text || "").trim();
	if (!prompt)
		return;
	// The watch serialises turns, so an old one can only be here if a Cancel
	// was lost. Drop it so the new prompt starts from a clean transcript.
	cancelTurn();
	const token = { handle: null };
	activeTurn = token;
	try {
		token.handle = engine.runTurn({
			prompt: prompt,
			notify: notify,
			ask: actionDialog.ask,
			done: function(error, reply, attribution) {
				if (activeTurn !== token)
					return;
				activeTurn = null;
				if (error) {
					sendReply(error.message || "The assistant failed.");
					return;
				}
				sendReply(reply, attribution);
			}
		});
	}
	catch (turnError) {
		if (activeTurn === token)
			activeTurn = null;
		log.error("agent.turn", turnError);
		sendReply(replies.error());
	}
}

function handleHistoryRequest() {
	const all = history.load().turns || [];
	// The watch caches the last turn and only requests history when that cache
	// is missing or partial. Send that turn only; the full transcript stays on
	// the phone.
	const turns = all.slice(-2);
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
				attribution: turn.attribution || "",
				at: turn.at || 0
			})
		}, function(error) {
			if (error) {
				log.error("history.send", error);
				return;
			}
			index++;
			setTimeout(next, 40);
		});
	}
	setTimeout(next, 300);
}

Pebble.addEventListener("ready", function(event) {
	log.info("pkjs.ready");
	moddableProxy.readyReceived(event);
	history.begin();
	location.update();
});

Pebble.addEventListener("appmessage", function(event) {
	if (moddableProxy.appMessageReceived(event))
		return;
	const payload = event.payload || {};
	if (payload.Cancel)
		cancelTurn();
	if (typeof payload.Prompt === "string")
		handlePrompt(payload.Prompt);
	if (payload.HistoryRequest)
		handleHistoryRequest();
	if (payload.SettingsRequest)
		sendSettings();
});

// The page pings while it is on screen. Silence is the only sign it is gone: a
// page left with the back button never reports itself closed, so once the pings
// stop the phone tells the watch it may idle out again.
Pebble.addEventListener("configmessage", function(event) {
	settingsLib.noteConfigPageAlive();
	if (event && typeof event.respond === "function")
		event.respond({ ok: true });
});

var configWatchdog = null;
function stopConfigWatchdog() {
	if (configWatchdog)
		clearInterval(configWatchdog);
	configWatchdog = null;
}

function watchConfigPage() {
	if (configWatchdog)
		return;
	configWatchdog = setInterval(function() {
		if (!settingsLib.isConfigOpen() || !settingsLib.isConfigPageGone())
			return;
		stopConfigWatchdog();
		log.info("config page went quiet, releasing the watch");
		settingsLib.setConfigOpen(false);
		sendSettings();
	}, 5000);
}

Pebble.addEventListener("showConfiguration", function() {
	const current = readSettings();
	// Destructive actions are one-shot: never let a stale flag from an older
	// save clear history or notes again. Replace the stored settings too, since
	// clay.setSettings() merges and would otherwise keep the old keys.
	delete current.CLEAR_HISTORY;
	delete current.DELETED_NOTES;
	delete current.NOTE_CHANGES;
	saveSettings(current);
	// Opening this page puts the watch app on screen and the phone app closes
	// the page when that app exits, so tell the watch to hold its idle clock.
	if (!settingsLib.isConfigOpen()) {
		settingsLib.setConfigOpen(true);
		sendSettings();
	}
	watchConfigPage();
	clay.config = buildConfig(current, notes.all(), notes.stats());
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
	// The page is gone whatever became of it, so the watch may start its idle
	// clock again even when nothing was saved or the user backed out.
	stopConfigWatchdog();
	if (settingsLib.isConfigOpen()) {
		settingsLib.setConfigOpen(false);
		sendSettings();
	}
	if (!event || !event.response)
		return;
	let raw;
	try {
		raw = clay.getSettings(event.response, false);
	}
	catch (error) {
		log.error("config.response", error);
		return;
	}
	const values = {};
	for (const key of Object.keys(raw)) {
		const value = raw[key];
		values[key] = value && typeof value === "object" && "value" in value ? value.value : value;
	}
	const clearRequested = flag(values.CLEAR_HISTORY);
	const changes = parseNoteChanges(values.NOTE_CHANGES);
	delete values.CLEAR_HISTORY;
	delete values.DELETED_NOTES;
	delete values.NOTE_CHANGES;

	const current = readSettings();
	const next = Object.assign(current, values, { VERSION: VERSION });
	// getSettings() has already written the transient flags to local storage.
	// Strip them before saving the cleaned settings, or the next Save would
	// repeat the destructive action.
	delete next.CLEAR_HISTORY;
	delete next.DELETED_NOTES;
	delete next.NOTE_CHANGES;
	saveSettings(next);

	applyNoteChanges(changes);

	if (clearRequested) {
		history.clear();
		send({ HistoryReset: 1 });
	}

	sendSettings();
	location.update();

});
