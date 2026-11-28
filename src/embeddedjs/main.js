import {} from "piu/MC";


import Button from "pebble/button";
import Dictation from "pebble/dictation";
import Message from "pebble/message";
import Vibes from "pebble/vibes";
import Wakeup from "pebble/wakeup";

const MAX_MESSAGES = 10;
const MAX_TEXT = 700;
const PROMPT_MAX = 512;
const COMMAND_TIMEOUT = 30000;
const MESSAGE_KEYS = [
	"Prompt",
	"Reply",
	"Error",
	"HistoryRequest",
	"HistoryItem",
	"HistoryDone",
	"HistoryReset",
	"SettingsRequest",
	"Settings",
	"Command",
	"CommandResult",
	"Event",
];

const FONT_STEPS = [14, 18, 24, 28];
const QUICK_LAUNCH = 5;
const HISTORY_KEY = "ta.history";
const SETTINGS_KEY = "ta.settings";
const TIMERS_KEY = "ta.timers";
const EVENTS_KEY = "ta.events";

const DEFAULTS = {
	background: "#FFFFFF",
	accent: "#FF0000",
	userText: "#0000AA",
	agentText: "#AA0000",
	font: -1,
	confirm: false,
	vibration: true,
	configured: false,
};

function validColor(value, fallback) {
	return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value)
		? value.toUpperCase()
		: fallback;
}

let systemContentSize = 1;
try {
	if (typeof Natives !== "undefined" && Natives.tiny_content_size)
		systemContentSize = Natives.tiny_content_size();
}
catch (error) {
	console.log("tiny-agent: content size unavailable: " + error);
}

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

function loadJson(key, fallback) {
	try {
		const raw = localStorage.getItem(key);
		return raw ? JSON.parse(raw) : fallback;
	}
	catch (error) {
		console.log("tiny-agent: bad storage " + key + ": " + error);
		return fallback;
	}
}

function saveJson(key, value) {
	try {
		localStorage.setItem(key, JSON.stringify(value));
	}
	catch (error) {
		console.log("tiny-agent: save failed " + key + ": " + error);
	}
}

function loadSettings() {
	const stored = loadJson(SETTINGS_KEY, null);
	return Object.assign({}, DEFAULTS, stored || {});
}

function saveSettings() {
	saveJson(SETTINGS_KEY, settings);
}

function loadHistory() {
	const stored = loadJson(HISTORY_KEY, []);
	return Array.isArray(stored) ? stored : [];
}

function saveHistory() {
	saveJson(HISTORY_KEY, history);
}

function loadTimers() {
	const stored = loadJson(TIMERS_KEY, []);
	return Array.isArray(stored) ? stored : [];
}

function saveTimers() {
	saveJson(TIMERS_KEY, timers);
}

function loadEvents() {
	const stored = loadJson(EVENTS_KEY, []);
	return Array.isArray(stored) ? stored : [];
}

function saveEvents() {
	saveJson(EVENTS_KEY, events);
}

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

let settings = loadSettings();
let history = loadHistory();
let timers = loadTimers();
let events = loadEvents();

let pending = false;
let dictating = false;
let quickLaunchPending = false;
let quickLaunchAttempts = 0;
let setupHintShown = false;
let appDisplayed = false;
let settingsLoaded = false;
let message = null;
let messageReady = false;
let outQueue = [];
let historyRequested = false;
let settingsRequested = false;
let incomingHistory = null;
let responseTimer = null;
let eventInFlight = false;
let writeRetries = 0;
let rendered = [];
let meStyle = null;
let tinyStyle = null;
let app = null;

/* ------------------------------------------------------------------ */
/* Layout and Piu objects                                              */
/* ------------------------------------------------------------------ */

const W = screen.width;
const H = screen.height;
const ROUND = screen.round;
const BAR_W = ROUND ? 40 : 34;
const TEXT_LEFT = ROUND ? 50 : 8;
const TEXT_RIGHT = ROUND ? 50 : 8;
const CONTENT_TOP = ROUND ? 30 : 0;
const CONTENT_RIGHT = ROUND ? 0 : BAR_W;

let appSkin = new Skin({ fill: settings.background });
let barSkin = new Skin({ fill: settings.accent });
let dotSkin = new Skin({ fill: settings.agentText });
const micTexture = new Texture(2);
const micSkin = new Skin({
	texture: micTexture,
	width: micTexture.width,
	height: micTexture.height,
});

function fontSize() {
	const index = settings.font >= 0 ? settings.font : systemContentSize;
	return FONT_STEPS[Math.max(0, Math.min(FONT_STEPS.length - 1, index))];
}

function horizontal() {
	return ROUND ? "center" : "left";
}

function makeStyle(color) {
	return new Style({
		font: fontSize() + "px Gothic",
		color,
		horizontal: horizontal(),
	});
}

meStyle = makeStyle(settings.userText);
tinyStyle = makeStyle(settings.agentText);

const list = new Column(null, {
	left: 0,
	right: 0,
	top: 0,
});

class ChatScrollerBehavior extends Behavior {
	onScrollToBottom(scroller) {
		if (scroller.first)
			scroller.scrollTo(0, scroller.first.height);
	}
}

const scroller = new Scroller(null, {
	left: 0,
	right: CONTENT_RIGHT,
	top: CONTENT_TOP,
	bottom: CONTENT_TOP,
	Behavior: ChatScrollerBehavior,
	contents: [list],
});

const bar = new Container(null, {
	right: 0,
	top: 0,
	bottom: 0,
	width: BAR_W,
	skin: barSkin,
	contents: [
		new Content(null, {
			skin: micSkin,
			width: micTexture.width,
			height: micTexture.height,
			right: (BAR_W - micTexture.width) >> 1,
			top: (H - micTexture.height) >> 1,
		}),
	],
});

class DotsBehavior extends Behavior {
	onDisplaying(row) {
		row.interval = 60;
		row.start();
	}
	onTimeChanged(row) {
		const t = row.time % 900;
		for (let i = 0; i < 3; i++) {
			const dot = row.content(i);
			if (!dot)
				continue;
			const phase = (t + (i * 300)) % 900;
			const lift = Math.max(0, 3 - Math.abs(phase - 450) / 150);
			dot.top = 3 - Math.round(lift);
		}
	}
}

class AppBehavior extends Behavior {
	onDisplaying(app) {
		appDisplayed = true;
		setTimeout(scrollToBottom, 80);
		setTimeout(maybeQuickLaunch, 150);
	}
}

function makeMessage(entry) {
	const user = entry.role === "user";
	const prefix = user ? "Me: " : "Tiny: ";
	return new Text(entry, {
		left: TEXT_LEFT,
		right: TEXT_RIGHT,
		top: 2,
		bottom: 5,
		style: user ? meStyle : tinyStyle,
		blocks: [{ spans: prefix + entry.text }],
	});
}

function makeDots() {
	const row = new Row(null, {
		left: TEXT_LEFT,
		right: TEXT_RIGHT,
		top: 3,
		bottom: 7,
		height: 12,
		Behavior: DotsBehavior,
		contents: [
			new Content(null, { skin: dotSkin, width: 6, height: 6, top: 3, left: 3 }),
			new Content(null, { skin: dotSkin, width: 6, height: 6, top: 3, left: 3 }),
			new Content(null, { skin: dotSkin, width: 6, height: 6, top: 3, left: 3 }),
		],
	});
	return row;
}

function scrollToBottom() {
	if (!app)
		return;
	scroller.defer("onScrollToBottom");
}

function renderHistory() {
	list.empty();
	rendered.length = 0;
	for (const entry of history) {
		const text = makeMessage(entry);
		list.add(text);
		rendered.push({ content: text, role: entry.role });
	}
	if (!history.length && setupHintShown && !settings.configured)
		list.add(makeMessage({ role: "assistant", text: "Add your Cloudflare details in the Pebble app settings." }));
	if (pending)
		list.add(makeDots());
	scrollToBottom();
}

function applyTheme() {
	appSkin = new Skin({ fill: settings.background });
	barSkin = new Skin({ fill: settings.accent });
	dotSkin = new Skin({ fill: settings.agentText });
	meStyle = makeStyle(settings.userText);
	tinyStyle = makeStyle(settings.agentText);
	if (app) {
		app.skin = appSkin;
		app.render();
	}
	bar.skin = barSkin;
	renderHistory();
}

function appendMessage(role, text, local) {
	history.push({
		role,
		text: String(text || "").slice(0, MAX_TEXT),
		at: Date.now(),
	});
	trimHistory();
	saveHistory();
	renderHistory();
}

function trimHistory() {
	if (history.length > MAX_MESSAGES)
		history = history.slice(history.length - MAX_MESSAGES);
}

function setPending(value) {
	pending = value;
	renderHistory();
}

/* ------------------------------------------------------------------ */
/* Phone bridge                                                        */
/* ------------------------------------------------------------------ */

function enqueue(payload, onSent) {
	outQueue.push({ payload, onSent });
	flushQueue();
}

function flushQueue() {
	if (!message || !messageReady || !outQueue.length)
		return;
	const item = outQueue[0];
	try {
		message.write(item.payload);
		outQueue.shift();
		messageReady = false;
		writeRetries = 0;
		if (item.onSent)
			item.onSent();
	}
	catch (error) {
		messageReady = false;
		eventInFlight = false;
		writeRetries++;
		if (writeRetries > 5) {
			console.log("tiny-agent: dropping unsendable message: " + error);
			outQueue.shift();
			if (item.payload.has("Event"))
				eventInFlight = false;
			if (item.payload.has("HistoryRequest"))
				historyRequested = false;
			if (item.payload.has("SettingsRequest"))
				settingsRequested = false;
			writeRetries = 0;
			return;
		}
		if (writeRetries > 1)
			console.log("tiny-agent: message write failed: " + error);
		setTimeout(function() {
			messageReady = true;
			flushQueue();
		}, 300);
	}
}

function requestSync() {
	if (!historyRequested) {
		historyRequested = true;
		enqueue(new Map([["HistoryRequest", 1]]));
	}
	if (!settingsRequested) {
		settingsRequested = true;
		enqueue(new Map([["SettingsRequest", 1]]));
	}
}

function flushEvents() {
	if (!events.length || eventInFlight)
		return;
	eventInFlight = true;
	const event = events[0];
	enqueue(new Map([["Event", JSON.stringify(event)]]), function() {
		events.shift();
		saveEvents();
		eventInFlight = false;
		flushEvents();
	});
}

function setupMessage() {
	try {
		message = new Message({
			keys: MESSAGE_KEYS,
			input: 1024,
			output: 1024,
			onReadable() {
				const msg = this.read();
				if (msg.has("Reply")) {
					handleReply(msg.get("Reply"), false);
				}
				if (msg.has("Error")) {
					handleReply(msg.get("Error"), true);
				}
				if (msg.has("HistoryItem")) {
					handleHistoryItem(msg.get("HistoryItem"));
				}
				if (msg.has("HistoryDone")) {
					handleHistoryDone();
				}
				if (msg.has("HistoryReset")) {
					history = [];
					saveHistory();
					renderHistory();
				}
				if (msg.has("Settings")) {
					handleSettings(msg.get("Settings"));
				}
				if (msg.has("Command")) {
					handleCommand(msg.get("Command"));
				}
			},
			onWritable() {
				messageReady = true;
				writeRetries = 0;
				flushEvents();
				requestSync();
				flushQueue();
				maybeQuickLaunch();
			},
			onSuspend() {
				messageReady = false;
				eventInFlight = false;
				historyRequested = false;
				settingsRequested = false;
			},
		});
	}
	catch (error) {
		console.log("tiny-agent: message setup failed: " + error);
	}
}

function handleReply(text, isError) {
	if (responseTimer) {
		clearTimeout(responseTimer);
		responseTimer = null;
	}
	pending = false;
	dictating = false;
	appendMessage("assistant", String(text || (isError ? "Something went wrong." : "")));
	if (!isError && settings.vibration)
		Vibes.shortPulse();
}

function handleHistoryItem(raw) {
	let item;
	try {
		item = JSON.parse(raw);
	}
	catch (error) {
		return;
	}
	if (!item || typeof item.i !== "number" || typeof item.n !== "number")
		return;
	if (!incomingHistory || incomingHistory.total !== item.n)
		incomingHistory = { total: item.n, items: [] };
	incomingHistory.items[item.i] = {
		role: item.role === "user" ? "user" : "assistant",
		text: String(item.text || ""),
		at: item.at || 0,
	};
}

function handleHistoryDone() {
	if (incomingHistory && incomingHistory.items.length) {
		history = incomingHistory.items.filter(item => !!item);
		trimHistory();
		saveHistory();
		renderHistory();
	}
	incomingHistory = null;
}

function handleSettings(raw) {
	let incoming;
	try {
		incoming = JSON.parse(raw);
	}
	catch (error) {
		return;
	}
	if (!incoming || typeof incoming !== "object")
		return;
	settings = Object.assign({}, DEFAULTS, incoming);
	settings.background = validColor(settings.background, DEFAULTS.background);
	settings.accent = validColor(settings.accent, DEFAULTS.accent);
	settings.userText = validColor(settings.userText, DEFAULTS.userText);
	settings.agentText = validColor(settings.agentText, DEFAULTS.agentText);
	if (settings.font < -1 || settings.font > 3)
		settings.font = -1;
	settingsLoaded = true;
	saveSettings();
	applyTheme();
	renderHistory();
	if (!settings.configured && !history.length)
		showSetupHint();
}

function showSetupHint() {
	if (setupHintShown || history.length)
		return;
	setupHintShown = true;
	renderHistory();
}

/* ------------------------------------------------------------------ */
/* Dictation                                                           */
/* ------------------------------------------------------------------ */

let dictation = null;
try {
	dictation = new Dictation({
		byteLength: PROMPT_MAX,
		onReadable() {
			dictating = false;
			const text = this.read();
			if (text && String(text).trim())
				sendPrompt(String(text).trim());
		},
		onError(status) {
			dictating = false;
			console.log("tiny-agent: dictation error " + status);
		},
	});
}
catch (error) {
	console.log("tiny-agent: dictation unavailable: " + error);
}

function startDictation() {
	if (pending || dictating)
		return;
	if (!dictation) {
		appendMessage("assistant", "Dictation is not available on this watch.");
		return;
	}
	dictation.configure({
		confirm: !!settings.confirm,
		errorDialogs: true,
	});
	try {
		dictating = true;
		dictation.start();
	}
	catch (error) {
		dictating = false;
		console.log("tiny-agent: dictation failed: " + error);
	}
}

function maybeQuickLaunch() {
	if (!quickLaunchPending || !appDisplayed)
		return;
	if ((!messageReady || !settingsLoaded) && quickLaunchAttempts < 20) {
		quickLaunchAttempts++;
		setTimeout(maybeQuickLaunch, 250);
		return;
	}
	quickLaunchPending = false;
	if (settings.configured && messageReady)
		startDictation();
	else if (!settings.configured)
		showSetupHint();
}

/* ------------------------------------------------------------------ */
/* Prompting                                                           */
/* ------------------------------------------------------------------ */

function sendPrompt(text) {
	if (pending)
		return;
	text = String(text || "").trim().slice(0, PROMPT_MAX);
	if (!text)
		return;
	appendMessage("user", text);
	pending = true;
	renderHistory();
	if (responseTimer)
		clearTimeout(responseTimer);
	responseTimer = setTimeout(() => {
		responseTimer = null;
		pending = false;
		appendMessage("assistant", "That took too long. Try again.");
	}, COMMAND_TIMEOUT);
	enqueue(new Map([["Prompt", text]]));
}

function scrollPage(direction) {
	scroller.scrollBy(0, direction * (H - 24));
}

/* ------------------------------------------------------------------ */
/* Timers, alarms, and commands                                        */
/* ------------------------------------------------------------------ */

function durationLabel(timer) {
	const seconds = Math.max(0, Math.round(timer.seconds || ((timer.target - Date.now()) / 1000)));
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	const secs = seconds % 60;
	let parts = [];
	if (hours)
		parts.push(hours + (hours === 1 ? " hour" : " hours"));
	if (minutes)
		parts.push(minutes + (minutes === 1 ? " minute" : " minutes"));
	if (secs || !parts.length)
		parts.push(secs + (secs === 1 ? " second" : " seconds"));
	return parts.join(" ");
}

function timeLabel(target) {
	const date = new Date(target);
	let hours = date.getHours();
	const minutes = date.getMinutes();
	const suffix = hours >= 12 ? "PM" : "AM";
	hours = hours % 12;
	if (hours === 0)
		hours = 12;
	return hours + ":" + (minutes < 10 ? "0" : "") + minutes + " " + suffix;
}

function itemLabel(timer) {
	if (timer.name)
		return timer.name;
	return timer.kind === "alarm" ? timeLabel(timer.target) : durationLabel(timer);
}

function commandError(message) {
	return { ok: false, error: message };
}

function canSchedule(target) {
	if (timers.length >= 8)
		return "The watch already has 8 timers and alarms.";
	for (const timer of timers) {
		if (Math.abs(timer.target - target) < 60000)
			return "Another timer or alarm is already scheduled within a minute of that.";
	}
	return null;
}

function scheduleItem(kind, target, seconds, name) {
	const problem = canSchedule(target);
	if (problem)
		return commandError(problem);
	if (target <= Date.now())
		return commandError("That time is in the past.");
	const wakeupId = Wakeup.schedule(target, Math.floor(target / 1000), true);
	if (wakeupId < 0)
		return commandError("The watch could not schedule that.");
	const timer = {
		id: "t" + Date.now() + "-" + Math.floor(Math.random() * 100000),
		kind,
		target,
		seconds: seconds || Math.round((target - Date.now()) / 1000),
		name: name || null,
		wakeupId,
	};
	timers.push(timer);
	saveTimers();
	return { ok: true, data: { id: timer.id, target, name: timer.name } };
}

function setItem(command) {
	const kind = command.kind === "alarm" ? "alarm" : "timer";
	if (kind === "alarm") {
		const target = Date.parse(command.time);
		if (isNaN(target))
			return commandError("I couldn't understand that time.");
		return scheduleItem(kind, target, 0, command.name);
	}
	const seconds = Math.round(Number(command.seconds));
	if (!isFinite(seconds) || seconds <= 0)
		return commandError("How long should the timer be?");
	return scheduleItem(kind, Date.now() + (seconds * 1000), seconds, command.name);
}

function listItems(command) {
	const kind = command.kind === "alarm" ? "alarm" : "timer";
	const now = Date.now();
	const result = timers
		.filter(timer => timer.kind === kind && timer.target > now)
		.map(timer => ({
			id: timer.id,
			kind: timer.kind,
			name: timer.name,
			target: timer.target,
			secondsLeft: Math.max(0, Math.round((timer.target - now) / 1000)),
		}));
	return { ok: true, data: result };
}

function cancelItem(command) {
	const kind = command.kind === "alarm" ? "alarm" : "timer";
	const wanted = command.target;
	let index = -1;
	if (wanted && wanted !== "last") {
		index = timers.findIndex(timer => timer.id === wanted || (timer.name && timer.name.toLowerCase() === String(wanted).toLowerCase()));
	}
	else {
		for (let i = timers.length - 1; i >= 0; i--) {
			if (timers[i].kind === kind) {
				index = i;
				break;
			}
		}
	}
	if (index < 0)
		return commandError("I couldn't find that " + kind + ".");
	const timer = timers[index];
	try {
		Wakeup.cancel(timer.wakeupId);
	}
	catch (error) {}
	timers.splice(index, 1);
	saveTimers();
	return { ok: true, data: { id: timer.id, kind: timer.kind, name: timer.name, target: timer.target } };
}

function handleCommand(raw) {
	let command;
	try {
		command = JSON.parse(raw);
	}
	catch (error) {
		return;
	}
	if (!command || typeof command !== "object")
		return;
	let result;
	if (command.action === "set")
		result = setItem(command);
	else if (command.action === "list")
		result = listItems(command);
	else if (command.action === "cancel")
		result = cancelItem(command);
	else
		result = commandError("Unknown command.");
	result.id = command.id;
	enqueue(new Map([["CommandResult", JSON.stringify(result)]]));
}

function checkDueItems() {
	const now = Date.now();
	const due = timers.filter(timer => timer.target <= now + 1000);
	if (!due.length)
		return;
	timers = timers.filter(timer => timer.target > now + 1000);
	saveTimers();
	for (const timer of due) {
		const label = itemLabel(timer);
		appendMessage("assistant", (timer.kind === "alarm" ? "Alarm — " : "Timer done — ") + label + ".");
		events.push({
			type: "completed",
			kind: timer.kind,
			text: label,
			at: new Date(timer.target).toISOString(),
		});
	}
	saveEvents();
	if (settings.vibration)
		Vibes.doublePulse();
	flushEvents();
}

function handleWakeup() {
	checkDueItems();
}

/* ------------------------------------------------------------------ */
/* Input                                                               */
/* ------------------------------------------------------------------ */

new Button({
	types: ["select", "up", "down", "back"],
	raw: true,
	single: { repeat: 180 },
	onPush(down, type, recognizer) {
		if (recognizer === "raw") {
			if (type === "select" && !down)
				startDictation();
			else if (type === "back" && down)
				watch.exit();
			return;
		}
		if (!down)
			return;
		if (type === "up")
			scrollPage(-1);
		else if (type === "down")
			scrollPage(1);
	},
});

watch.addEventListener("wakeup", handleWakeup);

/* ------------------------------------------------------------------ */
/* Start                                                               */
/* ------------------------------------------------------------------ */

quickLaunchPending = !!(watch.launch && watch.launch.reason === QUICK_LAUNCH);
history = loadHistory();
trimHistory();
setupMessage();
applyTheme();
renderHistory();
checkDueItems();

app = new Application(null, {
	displayListLength: 2048,
	touchCount: 0,
	pixels: W * 4,
	skin: appSkin,
	Behavior: AppBehavior,
	contents: [scroller, bar],
});

if (!settings.configured && !history.length && !quickLaunchPending)
	showSetupHint();
