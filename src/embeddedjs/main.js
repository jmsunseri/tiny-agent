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
	"Attribution",
];

const FONT_STEPS = [14, 18, 24, 28];
const SETTINGS_KEY = "ta.settings";
const TIMERS_KEY = "ta.timers";
const HISTORY_KEY = "ta.history";

const DEFAULTS = {
	background: "#FFFFFF",
	accent: "#FF0000",
	userText: "#0000AA",
	agentText: "#AA0000",
	font: -1,
	confirm: false,
	vibration: true,
	autoClose: 5,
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
		return fallback;
	}
}

function saveJson(key, value) {
	try {
		localStorage.setItem(key, JSON.stringify(value));
	}
	catch (error) {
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

function loadCachedHistory() {
	const cached = loadJson(HISTORY_KEY, []);
	return Array.isArray(cached) ? cached.slice(-2) : [];
}

function saveCachedHistory() {
	// The cache only prevents an empty page; a short preview is enough and
	// keeps the write small when the full history is under memory pressure.
	const recent = history.slice(-2);
	const cached = [];
	for (const entry of recent) {
		const item = { role: entry.role, text: String(entry.text || "").slice(0, 160) };
		if (entry.attribution)
			item.attribution = String(entry.attribution).slice(0, 120);
		cached.push(item);
	}
	saveJson(HISTORY_KEY, cached);
}

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

let settings = loadSettings();
let history = [];
let timers = loadTimers();

let pending = false;
let dictating = false;
let dictationTimer = null;
let dictationEndedAt = 0;
let selectDown = false;
let queuedPrompts = [];
let setupHintShown = false;
let message = null;
let messageReady = false;
let outQueue = [];
let historyRequested = false;
let settingsRequested = false;
let incomingHistory = null;
let responseTimer = null;
let writeRetries = 0;
let historyLoading = true;
let historyError = false;
let loadingTimer = null;
let loadingFrame = 0;
let historyTimeout = null;
let items = [];
let pages = [];
let pageIndex = 0;
let transitionTimer = null;
let transitionTarget = 0;
let alert = null;
let alertQueue = [];
let alertVibeTimer = null;
let alertVibeTimeout = null;
let alertAnimTimer = null;
let alertAnimFrame = 0;
let autoCloseTimer = null;

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

const render = new Poco(screen);
const W = render.width;
const H = render.height;
const ROUND = screen.round;
const BAR_W = ROUND ? 40 : 34;
const CONTENT_TOP = ROUND ? 18 : 0;
const PAD = 4;
const MESSAGE_GAP = 4;
const DOTS_HEIGHT = 16;
const MIC_SIZE = 16;
// Give the system dictation screen time to animate away before the watch app
// starts its own animations. Two animations at once glitch the display.
const DICTATION_SETTLE_MS = 500;
const HINT_TEXT = "Add your Cloudflare details in the Pebble app settings.";
const CHEVRON_TOP = ROUND ? 88 : 14;
const CHEVRON_BOTTOM = H - (ROUND ? 88 : 14);
const mic = new Poco.PebbleBitmap(2);
const ALERT_ICON_SIZE = 50;
const ALERT_ICON_TOP = ((H - ALERT_ICON_SIZE) >> 1) + 14;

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
let boldFont = null;
let footerFont = null;
let alertTitleFont = null;
let alertSubFont = null;
let lineHeight = 18;
let footerLineHeight = 14;
const FOOTER_FONT_SIZE = FONT_STEPS[0];
let dotsTimer = null;
let dotsStartTimer = null;
let dotsFrame = 0;

function fontSize() {
	const index = settings.font >= 0 ? settings.font : systemContentSize;
	return FONT_STEPS[Math.max(0, Math.min(FONT_STEPS.length - 1, index))];
}

function rebuildFont() {
	const size = fontSize();
	bodyFont = new render.Font("Gothic-Regular", size);
	boldFont = new render.Font("Gothic-Bold", size);
	footerFont = new render.Font("Gothic-Regular", FOOTER_FONT_SIZE);
	alertTitleFont = new render.Font("Gothic-Bold", 28);
	alertSubFont = new render.Font("Gothic-Regular", 18);
	lineHeight = Math.max(size + 2, bodyFont.height);
	footerLineHeight = Math.max(FOOTER_FONT_SIZE + 1, footerFont.height);
}

function hintVisible() {
	return !history.length && setupHintShown && !settings.configured;
}

function buildItems() {
	items = [];
	for (const entry of history) {
		items.push({
			role: entry.role,
			text: entry.text,
			prefix: entry.role === "user" ? "Me: " : "Tiny: ",
		});
		if (entry.attribution) {
			items.push({
				role: "assistant",
				text: entry.attribution,
				prefix: "",
				small: true,
			});
		}
	}
	if (hintVisible())
		items.push({ role: "assistant", text: HINT_TEXT, prefix: "Tiny: " });
}

function measureLine(text, prefix, atStart, font) {
	const useFont = font || bodyFont;
	if (atStart && prefix && text.startsWith(prefix)) {
		const rest = text.slice(prefix.length);
		return render.getTextWidth(prefix, boldFont) + (rest ? render.getTextWidth(rest, useFont) : 0);
	}
	return render.getTextWidth(text, useFont);
}

function consumeLine(text, offset, width, prefix, font) {
	while (offset < text.length && text[offset] === " ")
		offset++;
	if (offset >= text.length)
		return null;
	let end = offset;
	let lastSpace = -1;
	let best = offset;
	let overflow = false;
	while (end < text.length) {
		const candidate = text.slice(offset, end + 1);
		if (measureLine(candidate, prefix, offset === 0, font) > width) {
			overflow = true;
			break;
		}
		best = end + 1;
		if (text[end] === " ")
			lastSpace = end;
		end++;
	}
	if (best === offset)
		best = offset + 1;
	else if (overflow && lastSpace > offset)
		best = lastSpace;
	const line = text.slice(offset, best).trimEnd();
	let next = best;
	while (next < text.length && text[next] === " ")
		next++;
	return { line, next };
}

function safeBounds(y, height) {
	if (!ROUND)
		return { left: 8, right: W - BAR_W - 8, width: W - BAR_W - 16 };
	const cx = W / 2;
	const cy = H / 2;
	const r = W / 2;
	const barLeft = W - BAR_W;
	const barRadius = H * 19 / 18;
	const barCx = barLeft + barRadius;
	let left = 0;
	let right = W;
	for (const yy of [y, y + height - 1]) {
		const dy = yy - cy;
		const half = Math.sqrt(Math.max(0, (r * r) - (dy * dy)));
		left = Math.max(left, cx - half + PAD);
		const barHalf = Math.sqrt(Math.max(0, (barRadius * barRadius) - (dy * dy)));
		const barEdge = Math.max(barLeft, barCx - barHalf);
		right = Math.min(right, Math.min(cx + half, barEdge) - PAD);
	}
	if (right <= left)
		return { left: cx, right: cx, width: 0 };
	return { left, right, width: right - left };
}

function layoutPage(start, collect) {
	const lines = [];
	let lineCount = 0;
	let y = CONTENT_TOP;
	const bottomLimit = H - CONTENT_TOP - (pending ? DOTS_HEIGHT + MESSAGE_GAP : 0);
	let itemIndex = start.item;
	let offset = start.offset;
	while (itemIndex < items.length) {
		const item = items[itemIndex];
		const itemFont = item.small ? footerFont : bodyFont;
		const itemLineHeight = item.small ? footerLineHeight : lineHeight;
		const text = item.prefix + item.text;
		if (offset >= text.length) {
			itemIndex++;
			offset = 0;
			y += MESSAGE_GAP;
			continue;
		}
		if (y + itemLineHeight > bottomLimit)
			return { lines, next: { item: itemIndex, offset } };
		const bounds = safeBounds(y, itemLineHeight);
		const consumed = consumeLine(text, offset, bounds.width, item.prefix, itemFont);
		if (!consumed) {
			itemIndex++;
			offset = 0;
			y += MESSAGE_GAP;
			continue;
		}
		// Never begin a message on the final line of a page when the message
		// continues below it. Otherwise the page shows only that first line,
		// and the newest page would open there. A message that ends on the line
		// may stay, and an empty page keeps the line so pagination progresses.
		const finalLine = y + (itemLineHeight * 2) > bottomLimit;
		if (offset === 0 && lineCount && finalLine && consumed.next < text.length)
			return { lines, next: { item: itemIndex, offset: 0 } };
		const width = measureLine(consumed.line, item.prefix, offset === 0, itemFont);
		const x = ROUND
			? bounds.left + Math.max(0, ((bounds.width - width) >> 1))
			: bounds.left;
		if (collect)
			lines.push({
				text: consumed.line,
				x,
				y,
				font: itemFont,
				color: item.role === "user" ? userColor : agentColor,
				prefix: offset === 0 ? item.prefix : "",
			});
		y += itemLineHeight;
		lineCount++;
		offset = consumed.next;
		if (offset >= text.length) {
			itemIndex++;
			offset = 0;
			y += MESSAGE_GAP;
		}
	}
	return { lines, next: null };
}

function newestPageIndex() {
	// The page where the newest note begins, which is not necessarily the last
	// page: a note that runs over a page boundary would otherwise open on its
	// final few words.
	const last = items.length - 1;
	if (last < 0 || !pages.length)
		return 0;
	let target = 0;
	for (let i = 0; i < pages.length; i++) {
		const start = pages[i];
		if (start.item > last || (start.item === last && start.offset > 0))
			break;
		target = i;
	}
	return target;
}

function rebuildPages(goNewest) {
	buildItems();
	pages = [];
	let start = { item: 0, offset: 0 };
	let guard = 0;
	while (start && guard++ < 200) {
		pages.push(start);
		const page = layoutPage(start, false);
		if (!page.next)
			break;
		if (page.next.item === start.item && page.next.offset === start.offset)
			break;
		start = page.next;
	}
	if (!pages.length)
		pages.push({ item: 0, offset: 0 });
	if (goNewest)
		pageIndex = newestPageIndex();
	else
		pageIndex = Math.min(pageIndex, pages.length - 1);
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
	if (pageIndex > 0)
		drawChevron(cx, CHEVRON_TOP, true);
	if (pageIndex < pages.length - 1)
		drawChevron(cx, CHEVRON_BOTTOM, false);
}

function dotsX(y) {
	const width = 28;
	if (ROUND) {
		const bounds = safeBounds(y, DOTS_HEIGHT);
		return bounds.left + Math.max(0, ((bounds.width - width) >> 1));
	}
	return 10;
}

function drawDots(y) {
	const x = dotsX(y);
	for (let i = 0; i < 3; i++) {
		const phase = ((dotsFrame * 2) + (i * 3)) % 9;
		const lift = phase < 5 ? phase : (9 - phase);
		render.drawCircle(agentColor, x + 4 + (i * 10), y + 9 - lift, 3, 0, 360);
	}
}

function pendingDotsY() {
	return H - CONTENT_TOP - DOTS_HEIGHT;
}

function drawDotsFrame() {
	if (!pending)
		return;
	const y = pendingDotsY();
	const x = dotsX(y);
	render.begin(x - 4, y - 2, 32, DOTS_HEIGHT + 4);
	render.fillRectangle(bgColor, x - 4, y - 2, 32, DOTS_HEIGHT + 4);
	drawDots(y);
	render.end();
}

function drawPageAt(index, offset) {
	const start = pages[Math.min(index, pages.length - 1)] || { item: 0, offset: 0 };
	const page = layoutPage(start, true);
	drawLayout(page, offset);
	return page;
}

function fitText(text, font, maxWidth) {
	let value = String(text || "");
	if (render.getTextWidth(value, font) <= maxWidth)
		return value;
	while (value.length > 1 && render.getTextWidth(value + "...", font) > maxWidth)
		value = value.slice(0, -1);
	return value + "...";
}

function drawAlertText(text, font, y, color) {
	const maxWidth = W - (ROUND ? 60 : 16);
	const value = fitText(text, font, maxWidth);
	const x = (W - render.getTextWidth(value, font)) >> 1;
	render.drawText(value, font, color, x, y);
}

const SHAKE = [0, -2, 0, 2];

function alertHintY() {
	const height = bodyFont.height;
	const step = height + 2;
	if (!ROUND)
		return H - 4 - step - height;
	const radius = (W >> 1) - PAD;
	// "UP: snooze 5 min" is the wider of the two hint lines.
	const half = render.getTextWidth("UP: snooze 5 min", bodyFont) / 2;
	const bottom = (H / 2) + Math.sqrt(Math.max(0, (radius * radius) - (half * half)));
	return bottom - step - height;
}

function drawAlertIcon(cx, cy) {
	const radius = 18;
	const color = barColor;
	// Bells, feet, and the top button make the clock read as an alarm clock.
	render.drawCircle(color, cx - 14, cy - radius, 5, 0, 360);
	render.drawCircle(color, cx + 14, cy - radius, 5, 0, 360);
	render.drawLine(cx - 11, cy + radius - 3, cx - 15, cy + radius + 3, color, 2);
	render.drawLine(cx + 11, cy + radius - 3, cx + 15, cy + radius + 3, color, 2);
	render.fillRectangle(color, cx - 3, cy - radius - 7, 6, 4);
	// Punch the face out of the ring so the icon works on any background.
	render.drawCircle(color, cx, cy, radius, 0, 360);
	render.drawCircle(bgColor, cx, cy, radius - 3, 0, 360);
	render.drawLine(cx, cy, cx, cy - 10, color, 2);
	render.drawLine(cx, cy, cx + 8, cy + 6, color, 2);
	render.drawCircle(color, cx, cy, 2, 0, 360);
}

function drawAlertIconFrame() {
	const x = (W - ALERT_ICON_SIZE) >> 1;
	const centerY = ALERT_ICON_TOP + (ALERT_ICON_SIZE >> 1);
	const y = centerY - (ALERT_ICON_SIZE >> 1);
	render.begin(x - 6, y - 6, ALERT_ICON_SIZE + 12, ALERT_ICON_SIZE + 12);
	render.fillRectangle(bgColor, x - 6, y - 6, ALERT_ICON_SIZE + 12, ALERT_ICON_SIZE + 12);
	drawAlertIcon((W >> 1) + SHAKE[alertAnimFrame % SHAKE.length], centerY);
	render.end();
}

function stopAlertAnimation() {
	if (alertAnimTimer) {
		clearInterval(alertAnimTimer);
		alertAnimTimer = null;
	}
}

function startAlertAnimation() {
	stopAlertAnimation();
	alertAnimFrame = 0;
	alertAnimTimer = setInterval(function() {
		if (!alert)
			return;
		alertAnimFrame = (alertAnimFrame + 1) % SHAKE.length;
		drawAlertIconFrame();
	}, 100);
}

function drawAlert() {
	render.begin();
	render.fillRectangle(bgColor, 0, 0, W, H);
	const title = alert.name || (alert.kind === "alarm" ? "Alarm!" : "Time's up!");
	const titleY = ROUND ? 34 : 14;
	drawAlertText(title, alertTitleFont, titleY, agentColor);
	const subtitle = alert.kind === "alarm" ? timeLabel(alert.target) : durationLabel(alert);
	drawAlertText(subtitle, alertSubFont, titleY + alertTitleFont.height + 6, agentColor);
	drawAlertIcon((W >> 1) + SHAKE[alertAnimFrame % SHAKE.length], ALERT_ICON_TOP + (ALERT_ICON_SIZE >> 1));
	const hintY = alertHintY();
	drawAlertText("SELECT: dismiss", bodyFont, hintY, agentColor);
	drawAlertText("UP: snooze 5 min", bodyFont, hintY + bodyFont.height + 2, agentColor);
	render.end();
}

function stopAlertVibe() {
	if (alertVibeTimer) {
		clearInterval(alertVibeTimer);
		alertVibeTimer = null;
	}
	if (alertVibeTimeout) {
		clearTimeout(alertVibeTimeout);
		alertVibeTimeout = null;
	}
	try {
		Vibes.cancel();
	}
	catch (error) {}
}

function startAlertVibe() {
	stopAlertVibe();
	if (!settings.vibration)
		return;
	Vibes.doublePulse();
	alertVibeTimer = setInterval(function() {
		Vibes.doublePulse();
	}, 2500);
	alertVibeTimeout = setTimeout(stopAlertVibe, 10 * 60 * 1000);
}

function showNextAlert() {
	stopDots();
	if (transitionTimer) {
		clearTimeout(transitionTimer);
		transitionTimer = null;
	}
	alert = alertQueue.shift() || null;
	if (alert) {
		startAlertVibe();
		startAlertAnimation();
		draw();
	}
	else {
		stopAlertVibe();
		draw();
	}
}

function dismissAlert() {
	if (!alert)
		return;
	alert = null;
	stopAlertVibe();
	stopAlertAnimation();
	if (alertQueue.length)
		showNextAlert();
	else
		draw();
}

function snoozeAlert() {
	if (!alert)
		return;
	const current = alert;
	alert = null;
	stopAlertVibe();
	stopAlertAnimation();
	scheduleItem(current.kind, Date.now() + (5 * 60 * 1000), 300, current.name);
	if (alertQueue.length)
		showNextAlert();
	else
		draw();
}

function drawLoading() {
	render.begin();
	render.fillRectangle(bgColor, 0, 0, W, H);
	drawBar();
	const contentW = ROUND ? W : W - BAR_W;
	const cx = contentW >> 1;
	const cy = H >> 1;
	const phase = loadingFrame % 6;
	for (let i = 0; i < 3; i++) {
		const p = (phase + (i * 2)) % 6;
		const lift = p < 3 ? p : 6 - p;
		render.drawCircle(agentColor, cx - 14 + (i * 14), cy - lift, 5, 0, 360);
	}
	render.end();
}

function drawHistoryError() {
	render.begin();
	render.fillRectangle(bgColor, 0, 0, W, H);
	drawBar();
	const contentW = ROUND ? W : W - BAR_W;
	const line1 = "Connect your phone";
	const line2 = "to load your conversation";
	const x1 = (contentW - render.getTextWidth(line1, alertSubFont)) >> 1;
	const x2 = (contentW - render.getTextWidth(line2, alertSubFont)) >> 1;
	render.drawText(line1, alertSubFont, agentColor, x1, (H >> 1) - 18);
	render.drawText(line2, alertSubFont, agentColor, x2, (H >> 1) + 8);
	render.end();
}

function startLoadingAnimation() {
	if (loadingTimer)
		return;
	loadingFrame = 0;
	loadingTimer = setInterval(function() {
		if (!historyLoading || history.length || alert || dictating || dictationSettleRemaining())
			return;
		loadingFrame = (loadingFrame + 1) % 6;
		drawLoading();
	}, 100);
}

function stopLoadingAnimation() {
	if (loadingTimer) {
		clearInterval(loadingTimer);
		loadingTimer = null;
	}
}

function finishHistoryWait(timedOut) {
	if (!historyLoading)
		return;
	historyLoading = false;
	historyError = false;
	stopLoadingAnimation();
	if (historyTimeout) {
		clearTimeout(historyTimeout);
		historyTimeout = null;
	}
	if (timedOut && !history.length) {
		if (!settings.configured)
			setupHintShown = true;
		else
			historyError = true;
		rebuildPages(true);
	}
	draw();
	flushQueuedPrompts();
}

function draw() {
	if (alert) {
		if (transitionTimer) {
			clearTimeout(transitionTimer);
			transitionTimer = null;
		}
		drawAlert();
		return;
	}
	if (historyLoading && !history.length) {
		if (!dictating && !dictationSettleRemaining())
			drawLoading();
		return;
	}
	if (!history.length && historyError) {
		drawHistoryError();
		return;
	}

	if (transitionTimer) {
		clearTimeout(transitionTimer);
		transitionTimer = null;
	}
	render.begin();
	render.fillRectangle(bgColor, 0, 0, W, H);
	drawBar();
	render.clip(0, 0, ROUND ? W : W - BAR_W, H);
	drawPageAt(pageIndex, 0);
	if (pending && !dictationSettleRemaining())
		drawDots(pendingDotsY());
	render.clip();
	render.end();
}

function drawLayout(page, offset) {
	for (const line of page.lines) {
		if (line.prefix) {
			render.drawText(line.prefix, boldFont, line.color, line.x, line.y + offset);
			const rest = line.text.slice(line.prefix.length);
			if (rest)
				render.drawText(rest, line.font || bodyFont, line.color, line.x + render.getTextWidth(line.prefix, boldFont), line.y + offset);
		}
		else if (line.text) {
			render.drawText(line.text, line.font || bodyFont, line.color, line.x, line.y + offset);
		}
	}
}

function drawTransition(fromPage, toPage, progress, direction) {
	const eased = 1 - Math.pow(1 - progress, 2);
	const fromOffset = direction > 0 ? -H * eased : H * eased;
	const toOffset = direction > 0 ? H * (1 - eased) : -H * (1 - eased);
	render.begin();
	render.fillRectangle(bgColor, 0, 0, W, H);
	render.clip(0, 0, ROUND ? W : W - BAR_W, H);
	drawLayout(fromPage, fromOffset);
	drawLayout(toPage, toOffset);
	render.clip();
	drawBar();
	render.end();
}

function animatePage(fromIndex, toIndex, direction) {
	const fromPage = layoutPage(pages[fromIndex], true);
	const toPage = layoutPage(pages[toIndex], true);
	const steps = 5;
	let step = 0;
	transitionTarget = toIndex;
	function tick() {
		step++;
		drawTransition(fromPage, toPage, step / steps, direction);
		if (step >= steps) {
			transitionTimer = null;
			draw();
			if (pending)
				startDots();
			return;
		}
		transitionTimer = setTimeout(tick, 12);
	}
	tick();
}

function scrollPage(direction) {
	if (!pages.length)
		return;
	if (transitionTimer) {
		clearTimeout(transitionTimer);
		transitionTimer = null;
		pageIndex = transitionTarget;
		draw();
	}
	const target = Math.max(0, Math.min(pages.length - 1, pageIndex + direction));
	if (target === pageIndex)
		return;
	const from = pageIndex;
	if (pending)
		stopDots();
	pageIndex = target;
	animatePage(from, target, direction);
}

function startDots() {
	stopDots();
	const wait = dictationSettleRemaining();
	if (wait > 0) {
		dotsStartTimer = setTimeout(function() {
			dotsStartTimer = null;
			if (pending)
				startDots();
		}, wait);
		return;
	}
	dotsTimer = setInterval(function() {
		dotsFrame = (dotsFrame + 1) % 9;
		drawDotsFrame();
	}, 120);
}

function stopDots() {
	if (dotsStartTimer) {
		clearTimeout(dotsStartTimer);
		dotsStartTimer = null;
	}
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
	const atNewest = pageIndex >= newestPageIndex();
	rebuildPages(atNewest);
	draw();
}

function refreshHistory(goNewest) {
	rebuildPages(goNewest);
	draw();
}

function appendMessage(role, text, attribution) {
	const entry = {
		role,
		text: String(text || "").slice(0, MAX_TEXT),
		at: Date.now(),
	};
	if (attribution)
		entry.attribution = String(attribution).slice(0, 200);
	history.push(entry);
	trimHistory();
	saveCachedHistory();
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
		writeRetries++;
		if (writeRetries > 5) {
			outQueue.shift();
			if (item.payload.has("HistoryRequest"))
				historyRequested = false;
			if (item.payload.has("SettingsRequest"))
				settingsRequested = false;
			writeRetries = 0;
			return;
		}
		setTimeout(function() {
			messageReady = true;
			flushQueue();
		}, 300);
	}
}

function requestSync() {
	// Do not stream the transcript into the watch. A history request means the
	// cache had no complete last turn; the phone answers with that turn only.
	if (!history.length && !historyRequested) {
		historyRequested = true;
		enqueue(new Map([["HistoryRequest", 1]]));
	}
	if (!settingsRequested) {
		settingsRequested = true;
		enqueue(new Map([["SettingsRequest", 1]]));
	}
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
					handleReply(msg.get("Reply"), false, msg.get("Attribution"));
				if (msg.has("Error"))
					handleReply(msg.get("Error"), true);
				if (msg.has("HistoryItem"))
					handleHistoryItem(msg.get("HistoryItem"));
				if (msg.has("HistoryDone"))
					handleHistoryDone();
				if (msg.has("HistoryReset")) {
					history = [];
					refreshHistory(true);
					saveCachedHistory();
				}
				if (msg.has("Settings"))
					handleSettings(msg.get("Settings"));
				if (msg.has("Command"))
					handleCommand(msg.get("Command"));
			},
			onWritable() {
				messageReady = true;
				writeRetries = 0;
				requestSync();
				flushQueue();
			},
			onSuspend() {
				messageReady = false;
				historyRequested = false;
				settingsRequested = false;
			},
		});
	}
	catch (error) {
	}
}

function handleReply(text, isError, attribution) {
	// The watch already gave up after COMMAND_TIMEOUT and showed "That took
	// too long." A late answer must not arrive under that message as a second,
	// unrelated reply. Async note errors still belong in the conversation.
	if (!isError && !pending)
		return;
	historyLoading = false;
	historyError = false;
	stopLoadingAnimation();
	if (historyTimeout) {
		clearTimeout(historyTimeout);
		historyTimeout = null;
	}
	if (responseTimer) {
		clearTimeout(responseTimer);
		responseTimer = null;
	}
	pending = false;
	dictating = false;
	stopDots();
	resetAutoClose();
	appendMessage("assistant", String(text || (isError ? "Something went wrong." : "")), attribution);
	if (!isError && settings.vibration)
		Vibes.shortPulse();
	flushQueuedPrompts();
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
		attribution: String(item.attribution || ""),
		at: item.at || 0,
	};
}

function handleHistoryDone() {
	historyLoading = false;
	historyError = false;
	stopLoadingAnimation();
	if (historyTimeout) {
		clearTimeout(historyTimeout);
		historyTimeout = null;
	}
	if (incomingHistory && incomingHistory.items.length) {
		history = incomingHistory.items.filter(item => !!item);
		trimHistory();
		saveCachedHistory();
		refreshHistory(true);
	}
	else {
		draw();
	}
	incomingHistory = null;
	resetAutoClose();
	flushQueuedPrompts();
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
	const autoClose = Number(settings.autoClose);
	if (!isFinite(autoClose))
		settings.autoClose = DEFAULTS.autoClose;
	else if (autoClose <= 0)
		settings.autoClose = 0;
	else
		settings.autoClose = Math.round(autoClose);
	saveSettings();
	if (!settings.configured && !history.length)
		setupHintShown = true;
	applyTheme();
	resetAutoClose();
}

/* ------------------------------------------------------------------ */
/* Dictation                                                           */
/* ------------------------------------------------------------------ */

function dictationSettleRemaining() {
	const remaining = DICTATION_SETTLE_MS - (Date.now() - dictationEndedAt);
	return remaining > 0 ? remaining : 0;
}

function endDictation() {
	if (!dictating)
		return;
	dictating = false;
	dictationEndedAt = Date.now();
}

let dictation = null;

function createDictation() {
	if (dictation)
		return dictation;
	try {
		dictation = new Dictation({
			byteLength: PROMPT_MAX,
			onReadable() {
				endDictation();
				if (dictationTimer) {
					clearTimeout(dictationTimer);
					dictationTimer = null;
				}
				const text = this.read();
				if (text && String(text).trim())
					queuePrompt(String(text).trim());
			},
			onError(status) {
				endDictation();
				if (dictationTimer) {
					clearTimeout(dictationTimer);
					dictationTimer = null;
				}
			},
		});
	}
	catch (error) {
		// Session creation fails when the phone app is not connected or the
		// platform has no dictation. Leave it unset so the next tap retries,
		// and let Pebble's own dictation UI report any failure to the user.
		dictation = null;
	}
	return dictation;
}

createDictation();

function startDictation() {
	if (alert || pending || dictating)
		return;
	const session = createDictation();
	if (!session)
		return;
	session.configure({
		confirm: !!settings.confirm,
		errorDialogs: true,
	});
	try {
		dictating = true;
		if (dictationTimer)
			clearTimeout(dictationTimer);
		dictationTimer = setTimeout(function() {
			dictationTimer = null;
			endDictation();
		}, 30000);
		session.start();
	}
	catch (error) {
		dictating = false;
	}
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
	pending = true;
	rebuildPages(true);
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
	saveCachedHistory();
}

function queuePrompt(text) {
	// Dictation can start while history is still syncing. Hold the transcript
	// until the sync finishes so it does not get replaced by the loaded turns.
	if (historyLoading) {
		queuedPrompts.push(text);
		return;
	}
	sendPrompt(text);
}

function flushQueuedPrompts() {
	while (!historyLoading && !pending && queuedPrompts.length)
		sendPrompt(queuedPrompts.shift());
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
	for (const timer of timers) {
		if (timer.kind === kind && timer.target === target && (timer.name || "") === (name || ""))
			return { ok: true, data: { id: timer.id, target, name: timer.name } };
	}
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
		alertQueue.push({
			kind: timer.kind,
			name: timer.name,
			target: timer.target,
			seconds: timer.seconds,
		});
	}
	if (!alert && alertQueue.length)
		showNextAlert();
}

function handleWakeup() {
	checkDueItems();
}

/* ------------------------------------------------------------------ */
/* Inactivity auto-close                                               */
/* ------------------------------------------------------------------ */

function autoCloseMinutes() {
	const minutes = Number(settings.autoClose);
	if (!isFinite(minutes) || minutes <= 0)
		return 0;
	return Math.max(1, Math.round(minutes));
}

function stopAutoClose() {
	if (autoCloseTimer) {
		clearTimeout(autoCloseTimer);
		autoCloseTimer = null;
	}
}

function resetAutoClose() {
	stopAutoClose();
	const minutes = autoCloseMinutes();
	if (!minutes)
		return;
	autoCloseTimer = setTimeout(function() {
		autoCloseTimer = null;
		// An alarm must stay up until it is dismissed, and the system dictation
		// UI owns the foreground while the user is speaking. Check again later.
		if (alert || dictating || pending) {
			resetAutoClose();
			return;
		}
		watch.exit();
	}, minutes * 60 * 1000);
}

/* ------------------------------------------------------------------ */
/* Input                                                               */
/* ------------------------------------------------------------------ */

new Button({
	types: ["select", "up", "down", "back"],
	raw: true,
	single: { repeat: 180 },
	onPush(down, type, recognizer) {
		resetAutoClose();
		if (alert) {
			if (recognizer === "raw") {
				if ((type === "select" && !down) || (type === "back" && down))
					dismissAlert();
				return;
			}
			if (!down)
				return;
			if (type === "up")
				snoozeAlert();
			else if (type === "down")
				dismissAlert();
			return;
		}
		if (recognizer === "raw") {
			if (type === "select") {
				if (down)
					selectDown = true;
				else if (selectDown) {
					selectDown = false;
					startDictation();
				}
			}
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

watch.addEventListener("didFocus", function(inFocus) {
	selectDown = false;
	if (!inFocus)
		return;
	resetAutoClose();
	// onReadable normally ends dictation first, but focus can return before
	// that callback. Either way, hold our own animations off for a moment so
	// they do not fight the dictation screen's dismissal.
	endDictation();
	if (dictationTimer) {
		clearTimeout(dictationTimer);
		dictationTimer = null;
	}
});

/* ------------------------------------------------------------------ */
/* Start                                                               */
/* ------------------------------------------------------------------ */

history = loadCachedHistory();
trimHistory();
// The cache holds exactly the last turn. If both messages are present, show
// them immediately and never ask the phone for the transcript. If the cache
// is empty or partial, show the loading indicator and ask for just that turn.
const hasCachedTurn = history.length >= 2;
if (!hasCachedTurn)
	history = [];
historyLoading = !hasCachedTurn;
if (!settings.configured && !history.length)
	setupHintShown = true;
rebuildFont();
rebuildPages(true);
setupMessage();
if (historyLoading) {
	startLoadingAnimation();
	historyTimeout = setTimeout(function() {
		historyTimeout = null;
		finishHistoryWait(true);
	}, 8000);
}
draw();
checkDueItems();
resetAutoClose();
