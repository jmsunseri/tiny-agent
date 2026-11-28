import Poco from "commodetto/Poco";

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
let history = [];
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
let scrollY = 0;

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

const render = new Poco(screen);
const W = render.width;
const H = render.height;
const ROUND = screen.round;
const BAR_W = ROUND ? 40 : 34;
const TEXT_LEFT = ROUND ? 50 : 8;
const TEXT_RIGHT = ROUND ? 50 : 8;
const CONTENT_TOP = ROUND ? 30 : 0;
const TEXT_WIDTH = ROUND ? W - (TEXT_LEFT * 2) : W - BAR_W - TEXT_LEFT - TEXT_RIGHT;
const VIEW_H = H - (CONTENT_TOP * 2);
const MESSAGE_GAP = 6;
const DOTS_HEIGHT = 16;
const MIC_SIZE = 16;
const HINT_TEXT = "Tiny: Add your Cloudflare details in the Pebble app settings.";
const CHEVRON_TOP = ROUND ? 88 : 14;
const CHEVRON_BOTTOM = H - (ROUND ? 88 : 14);
const mic = new Poco.PebbleBitmap(2);

function colorFromHex(value, fallback) {
	const hex = validColor(value, fallback);
	return render.makeColor(
		parseInt(hex.slice(1, 3), 16),
		parseInt(hex.slice(3, 5), 16),
		parseInt(hex.slice(5, 7), 16)
	);
}

let bgColor = colorFromHex(settings.background, DEFAULTS.background);
let barColor = colorFromHex(settings.accent, DEFAULTS.accent);
let userColor = colorFromHex(settings.userText, DEFAULTS.userText);
let agentColor = colorFromHex(settings.agentText, DEFAULTS.agentText);
const whiteColor = render.makeColor(255, 255, 255);

let bodyFont = null;
let lineHeight = 18;
let messageHeights = [];
let contentHeight = 0;
let dotsTimer = null;
let dotsFrame = 0;

function fontSize() {
	const index = settings.font >= 0 ? settings.font : systemContentSize;
	return FONT_STEPS[Math.max(0, Math.min(FONT_STEPS.length - 1, index))];
}

function rebuildFont() {
	const size = fontSize();
	bodyFont = new render.Font("Gothic-Regular", size);
	lineHeight = Math.max(size + 2, bodyFont.height);
}

function wrapText(text) {
	const lines = [];
	const words = String(text || "").split(/\s+/);
	let line = "";
	for (const word of words) {
		const candidate = line ? (line + " " + word) : word;
		if (render.getTextWidth(candidate, bodyFont) <= TEXT_WIDTH) {
			line = candidate;
			continue;
		}
		if (line)
			lines.push(line);
		let rest = word;
		while (render.getTextWidth(rest, bodyFont) > TEXT_WIDTH) {
			let cut = rest.length;
			while (cut > 1 && render.getTextWidth(rest.slice(0, cut), bodyFont) > TEXT_WIDTH)
				cut--;
			lines.push(rest.slice(0, cut));
			rest = rest.slice(cut);
		}
		line = rest;
	}
	if (line)
		lines.push(line);
	return lines;
}

function messageText(entry) {
	return (entry.role === "user" ? "Me: " : "Tiny: ") + entry.text;
}

function hintVisible() {
	return !history.length && setupHintShown && !settings.configured;
}

function measure() {
	messageHeights = [];
	let total = 0;
	for (const entry of history) {
		const height = (wrapText(messageText(entry)).length * lineHeight) + MESSAGE_GAP;
		messageHeights.push(height);
		total += height;
	}
	if (hintVisible())
		total += (wrapText(HINT_TEXT).length * lineHeight) + MESSAGE_GAP;
	if (pending)
		total += DOTS_HEIGHT + MESSAGE_GAP;
	contentHeight = total;
}

function maxScroll() {
	return Math.max(0, contentHeight - VIEW_H);
}

function drawChevron(cx, cy, up) {
	if (up) {
		render.drawLine(cx - 4, cy + 2, cx, cy - 2, whiteColor, 2);
		render.drawLine(cx, cy - 2, cx + 4, cy + 2, whiteColor, 2);
	}
	else {
		render.drawLine(cx - 4, cy - 2, cx, cy + 2, whiteColor, 2);
		render.drawLine(cx, cy + 2, cx + 4, cy - 2, whiteColor, 2);
	}
}

function drawBar() {
	if (ROUND) {
		// Follow the round display with the bar's inner edge, like slide-stats.
		const barLeft = W - BAR_W;
		const diameter = H * 19 / 9;
		const radius = diameter / 2;
		const cx = barLeft + radius;
		const cy = H / 2;
		for (let y = 0; y < H; y++) {
			const dy = y - cy;
			const left = cx - Math.sqrt((radius * radius) - (dy * dy));
			const start = Math.max(barLeft, Math.ceil(left));
			if (start < W)
				render.fillRectangle(barColor, start, y, W - start, 1);
		}
	}
	else {
		render.fillRectangle(barColor, W - BAR_W, 0, BAR_W, H);
	}
	render.drawBitmap(
		mic,
		W - BAR_W + ((BAR_W - MIC_SIZE) >> 1),
		(H - MIC_SIZE) >> 1,
		0,
		0,
		MIC_SIZE,
		MIC_SIZE
	);
	const cx = W - (BAR_W >> 1);
	const max = maxScroll();
	if (scrollY > 0)
		drawChevron(cx, CHEVRON_TOP, true);
	if (scrollY < max)
		drawChevron(cx, CHEVRON_BOTTOM, false);
}

function drawMessages() {
	let y = CONTENT_TOP - scrollY;
	for (let i = 0; i < history.length; i++) {
		const height = messageHeights[i] || 0;
		if (y + height > CONTENT_TOP && y < H - CONTENT_TOP) {
			const entry = history[i];
			const color = entry.role === "user" ? userColor : agentColor;
			const lines = wrapText(messageText(entry));
			let ly = y;
			for (const line of lines) {
				if (ly + lineHeight > CONTENT_TOP && ly < H - CONTENT_TOP) {
					const x = ROUND
						? TEXT_LEFT + ((TEXT_WIDTH - render.getTextWidth(line, bodyFont)) >> 1)
						: TEXT_LEFT;
					render.drawText(line, bodyFont, color, x, ly);
				}
				ly += lineHeight;
			}
		}
		y += height;
	}
	if (hintVisible()) {
		const lines = wrapText(HINT_TEXT);
		let ly = y;
		for (const line of lines) {
			if (ly + lineHeight > CONTENT_TOP && ly < H - CONTENT_TOP) {
				const x = ROUND
					? TEXT_LEFT + ((TEXT_WIDTH - render.getTextWidth(line, bodyFont)) >> 1)
					: TEXT_LEFT;
				render.drawText(line, bodyFont, agentColor, x, ly);
			}
			ly += lineHeight;
		}
	}
}

function dotsY() {
	let y = CONTENT_TOP;
	for (const height of messageHeights)
		y += height;
	return y - scrollY;
}

function dotsX() {
	const width = 28;
	return ROUND ? TEXT_LEFT + ((TEXT_WIDTH - width) >> 1) : TEXT_LEFT + 2;
}

function drawDots() {
	const y = dotsY();
	if (y + DOTS_HEIGHT < CONTENT_TOP || y > H - CONTENT_TOP)
		return;
	const x = dotsX();
	for (let i = 0; i < 3; i++) {
		const phase = ((dotsFrame * 2) + (i * 3)) % 9;
		const lift = phase < 5 ? phase : (9 - phase);
		render.drawCircle(agentColor, x + 4 + (i * 10), y + 9 - lift, 3, 0, 360);
	}
}

function drawDotsFrame() {
	const y = dotsY();
	if (y + DOTS_HEIGHT < CONTENT_TOP || y > H - CONTENT_TOP)
		return;
	const x = dotsX();
	render.begin(x - 4, y - 2, 32, DOTS_HEIGHT + 4);
	render.fillRectangle(bgColor, x - 4, y - 2, 32, DOTS_HEIGHT + 4);
	drawDots();
	render.end();
}

function draw() {
	render.begin();
	render.fillRectangle(bgColor, 0, 0, W, H);
	drawBar();
	render.clip(0, CONTENT_TOP, ROUND ? W : W - BAR_W, VIEW_H);
	drawMessages();
	if (pending)
		drawDots();
	render.clip();
	render.end();
}

function scrollToBottom() {
	scrollY = maxScroll();
	draw();
}

function scrollPage(direction) {
	scrollY = Math.max(0, Math.min(maxScroll(), scrollY + (direction * (VIEW_H - 24))));
	draw();
}

function startDots() {
	stopDots();
	dotsTimer = setInterval(function() {
		dotsFrame = (dotsFrame + 1) % 9;
		drawDotsFrame();
	}, 120);
}

function stopDots() {
	if (dotsTimer) {
		clearInterval(dotsTimer);
		dotsTimer = null;
	}
	dotsFrame = 0;
}

function applyTheme() {
	bgColor = colorFromHex(settings.background, DEFAULTS.background);
	barColor = colorFromHex(settings.accent, DEFAULTS.accent);
	userColor = colorFromHex(settings.userText, DEFAULTS.userText);
	agentColor = colorFromHex(settings.agentText, DEFAULTS.agentText);
	rebuildFont();
	measure();
	if (scrollY > maxScroll())
		scrollY = maxScroll();
	draw();
}

function refreshHistory(scroll) {
	measure();
	if (scroll)
		scrollY = maxScroll();
	else if (scrollY > maxScroll())
		scrollY = maxScroll();
	draw();
}

function appendMessage(role, text) {
	history.push({
		role,
		text: String(text || "").slice(0, MAX_TEXT),
		at: Date.now(),
	});
	trimHistory();
	refreshHistory(true);
}

function trimHistory() {
	if (history.length > MAX_MESSAGES)
		history = history.slice(history.length - MAX_MESSAGES);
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
				if (msg.has("Reply"))
					handleReply(msg.get("Reply"), false);
				if (msg.has("Error"))
					handleReply(msg.get("Error"), true);
				if (msg.has("HistoryItem"))
					handleHistoryItem(msg.get("HistoryItem"));
				if (msg.has("HistoryDone"))
					handleHistoryDone();
				if (msg.has("HistoryReset")) {
					history = [];
					refreshHistory(true);
				}
				if (msg.has("Settings"))
					handleSettings(msg.get("Settings"));
				if (msg.has("Command"))
					handleCommand(msg.get("Command"));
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
	stopDots();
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
		refreshHistory(true);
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
	if (!settings.configured && !history.length)
		showSetupHint();
}

function showSetupHint() {
	if (setupHintShown || history.length)
		return;
	setupHintShown = true;
	measure();
	draw();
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
	history.push({ role: "user", text: text, at: Date.now() });
	trimHistory();
	measure();
	pending = true;
	scrollY = maxScroll();
	draw();
	startDots();
	if (responseTimer)
		clearTimeout(responseTimer);
	responseTimer = setTimeout(function() {
		responseTimer = null;
		pending = false;
		stopDots();
		appendMessage("assistant", "That took too long. Try again.");
	}, COMMAND_TIMEOUT);
	enqueue(new Map([["Prompt", text]]));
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

function commandError(messageText) {
	return { ok: false, error: messageText };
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
trimHistory();
rebuildFont();
measure();
scrollY = maxScroll();
setupMessage();
draw();
appDisplayed = true;
setTimeout(maybeQuickLaunch, 150);
checkDueItems();

if (!settings.configured && !history.length && !quickLaunchPending)
	showSetupHint();
