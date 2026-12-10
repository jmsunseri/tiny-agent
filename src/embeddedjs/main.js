import Poco from "commodetto/Poco";

import Button from "pebble/button";
import Dictation from "pebble/dictation";
import Message from "pebble/message";
import Vibes from "pebble/vibes";
import Wakeup from "pebble/wakeup";

const MAX_MESSAGES = 10;
const MAX_TEXT = 700;
const MAX_ATTRIBUTION = 200;
const MAX_TIMER_TEXT = 128;
const PROMPT_MAX = 512;
const COMMAND_TIMEOUT = 30000;
// How long the settings page may hold the app open when the phone never
// reports that the page closed. A normal close replaces this immediately.
const CONFIG_HOLD_MS = 15 * 60 * 1000;
const MESSAGE_KEYS = [
	"Prompt",
	"Cancel",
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
	"Action",
	"ActionResult",
];

const FONT_STEPS = [14, 18, 24, 28];
const TIMEOUT_TEXT = "That took too long. Try again.";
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
	configOpen: false,
	configured: false,
};

function stopTO(timer) {
	if (timer)
		clearTimeout(timer);
	return null;
}

function stopTI(timer) {
	if (timer)
		clearInterval(timer);
	return null;
}

function parseObj(raw) {
	try {
		const value = JSON.parse(raw);
		return value && typeof value === "object" ? value : null;
	}
	catch (error) {
		return null;
	}
}

function kindOf(command) {
	return command.kind === "alarm" ? "alarm" : "timer";
}

function send(key, value) {
	enqueue(new Map([[key, value]]));
}

function ok(data) {
	return { ok: true, data };
}


const THEME_KEYS = ["background", "accent", "userText", "agentText"];
const COMMAND_ACTIONS = { set: setItem, list: listItems, cancel: cancelItem };

function validColor(value, fallback) {
	return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value)
		? value.toUpperCase()
		: fallback;
}

let systemContentSize = 1;
let flashBacklight = null;
try {
	if (typeof Natives !== "undefined") {
		if (Natives.tiny_content_size)
			systemContentSize = Natives.tiny_content_size();
		if (Natives.tiny_light_flash)
			flashBacklight = Natives.tiny_light_flash;
	}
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

function loadList(key, keep) {
	const stored = loadJson(key, []);
	return Array.isArray(stored) ? (keep ? stored.slice(-keep) : stored) : [];
}

function loadSettings() {
	const stored = Object.assign({}, DEFAULTS, loadJson(SETTINGS_KEY, null) || {});
	// The settings page cannot outlive the phone's JS session: the phone closes
	// it when that session ends. So a flag found here belongs to a page that is
	// already gone, and holding the clock for it would keep the app open for
	// nothing.
	stored.configOpen = false;
	return stored;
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
let timers = loadList(TIMERS_KEY);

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
// True only while the last full frame drawn was the loading screen, so the
// animation interval may repaint just the wave. Any other screen (or the
// system dictation UI taking over) clears it and the next tick redraws fully.
let loadingShown = false;
let historyTimeout = null;
let items = [];
let pages = [];
let pageIndex = 0;
let transitionTimer = null;
let transitionTarget = 0;
let alert = null;
let alertQueue = [];
let dialog = null;
let alertVibeTimer = null;
let autoCloseTimer = null;
// True while the armed clock is the settings-page hold rather than the normal
// inactivity close, so a later sync can replace it.
let autoCloseHold = false;
// True when a scheduled wakeup started this process, so the app exists only to
// show that alert and can leave once it is dismissed.
let launchedForAlert = false;

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

const render = new Poco(screen);
const W = render.width;
const H = render.height;
const ROUND = screen.round;
const BAR_W = ROUND ? 40 : 34;
// The conversation column, and the narrower strip an alert may use so its text
// clears the curve on the round screen.
const CONTENT_W = ROUND ? W : W - BAR_W;
// The alert has no rail, so its text only has to clear the round face.
const ALERT_W = W - (ROUND ? 60 : 16);
const ALERT_LEFT = (W - ALERT_W) >> 1;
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

let bgColor = null;
let barColor = null;
let userColor = null;
let agentColor = null;

function themeColors() {
	bgColor = colorFromHex(settings.background, DEFAULTS.background);
	barColor = colorFromHex(settings.accent, DEFAULTS.accent);
	userColor = colorFromHex(settings.userText, DEFAULTS.userText);
	agentColor = colorFromHex(settings.agentText, DEFAULTS.agentText);
}
const whiteColor = render.makeColor(255, 255, 255);

let bodyFont = null;
let boldFont = null;
let footerFont = null;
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

function skipSpaces(text, index) {
	while (index < text.length && text[index] === " ")
		index++;
	return index;
}

function wordEnd(text, index) {
	while (index < text.length && text[index] !== " ")
		index++;
	return index;
}

function finishLine(text, offset, best, lastSpace, overflow) {
	if (best === offset)
		best = offset + 1;
	else if (overflow && lastSpace > offset)
		best = lastSpace;
	const line = text.slice(offset, best).trimEnd();
	return { line, next: skipSpaces(text, best) };
}

// The original per-character scan, kept for the rare first line whose width
// cannot hold the bold prefix: there the prefix is measured in the body font
// until it is complete and in bold once it is, which a bulk word measure
// cannot reproduce. Widths that small only occur at the round screen's edge.
function consumeLineByChar(text, offset, width, prefix, font) {
	offset = skipSpaces(text, offset);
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
	return finishLine(text, offset, best, lastSpace, overflow);
}

function hasBoldPrefix(text, offset, prefix) {
	return offset === 0 && !!prefix && text.startsWith(prefix);
}

// Longest fitting prefix of a word that overflows the line with no earlier
// space to break at. Prefix widths only grow, so binary search finds the
// same break as scanning character by character in a handful of measures;
// this is the spaceless-text path (URLs, CJK runs) where the old code spent
// one candidate measure per character.
function hardBreak(text, start, end, used, width, font) {
	let best = start;
	let lo = start;
	let hi = end - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (used + render.getTextWidth(text.slice(start, mid + 1), font) <= width) {
			best = mid + 1;
			lo = mid + 1;
		}
		else
			hi = mid - 1;
	}
	return best;
}

// Accumulate word and space widths instead of re-measuring a growing
// candidate per character. Segments are measured in chunks of this many
// characters so a very long word (a URL, a spaceless CJK run) is never
// measured far past the overflow point: at 28 pt a line holds only ~5 of
// the widest glyphs, so a bigger chunk mostly measures text that will be
// re-measured on the next line anyway. `prefixWidth` is the bold width of
// `prefix`, measured once by the caller per item rather than per character.
const MEASURE_CHUNK = 8;
function consumeLine(text, offset, width, prefix, font, prefixWidth) {
	offset = skipSpaces(text, offset);
	if (offset >= text.length)
		return null;
	if (hasBoldPrefix(text, offset, prefix) && prefixWidth > width)
		return consumeLineByChar(text, offset, width, prefix, font);
	let pos = offset;
	let used = 0;
	let best = offset;
	let lastSpace = -1;
	let overflow = false;
	if (hasBoldPrefix(text, offset, prefix)) {
		used = prefixWidth || 0;
		pos = prefix.length;
		best = pos;
		if (text[pos - 1] === " ")
			lastSpace = pos - 1;
	}
	while (pos < text.length && !overflow) {
		if (text[pos] === " ") {
			const runEnd = Math.min(skipSpaces(text, pos), pos + MEASURE_CHUNK);
			const runWidth = render.getTextWidth(text.slice(pos, runEnd), font);
			if (used + runWidth <= width) {
				used += runWidth;
				lastSpace = runEnd - 1;
				pos = runEnd;
				best = pos;
			}
			else {
				overflow = true;
				const spaceWidth = render.getTextWidth(" ", font);
				while (pos < runEnd && used + spaceWidth <= width) {
					used += spaceWidth;
					lastSpace = pos;
					pos++;
					best = pos;
				}
			}
		}
		else {
			const end = Math.min(wordEnd(text, pos), pos + MEASURE_CHUNK);
			const wordWidth = render.getTextWidth(text.slice(pos, end), font);
			if (used + wordWidth <= width) {
				used += wordWidth;
				pos = end;
				best = pos;
			}
			else {
				overflow = true;
				if (lastSpace <= offset)
					best = hardBreak(text, pos, end, used, width, font);
			}
		}
	}
	return finishLine(text, offset, best, lastSpace, overflow);
}

// `full` is for a screen with no rail down the side, which can use the whole
// width instead of stopping short of the sidebar. One shared result object:
// layout calls this per line and every caller reads it immediately, so a
// fresh object (and, on round screens, a fresh row array) per call was pure
// churn. Do not retain the return value.
const boundsScratch = { left: 0, right: 0, width: 0 };

function safeBounds(y, height, full) {
	if (!ROUND) {
		boundsScratch.left = 8;
		boundsScratch.right = (full ? W : W - BAR_W) - 8;
		boundsScratch.width = (full ? W : W - BAR_W) - 16;
		return boundsScratch;
	}
	const cx = W / 2;
	const cy = H / 2;
	const r = W / 2;
	const barLeft = W - BAR_W;
	const barRadius = H * 19 / 18;
	const barCx = barLeft + barRadius;
	let left = 0;
	let right = W;
	for (let row = 0; row < 2; row++) {
		const yy = row === 0 ? y : y + height - 1;
		const dy = yy - cy;
		const half = Math.sqrt(Math.max(0, (r * r) - (dy * dy)));
		left = Math.max(left, cx - half + PAD);
		const barHalf = Math.sqrt(Math.max(0, (barRadius * barRadius) - (dy * dy)));
		const barEdge = Math.max(barLeft, barCx - barHalf);
		right = Math.min(right, Math.min(cx + half, full ? W : barEdge) - PAD);
	}
	if (right <= left) {
		boundsScratch.left = cx;
		boundsScratch.right = cx;
		boundsScratch.width = 0;
		return boundsScratch;
	}
	boundsScratch.left = left;
	boundsScratch.right = right;
	boundsScratch.width = right - left;
	return boundsScratch;
}

function layoutPage(start, collect) {
	const lines = [];
	let lineCount = 0;
	let y = CONTENT_TOP;
	const bottomLimit = H - CONTENT_TOP - (pending ? DOTS_HEIGHT + MESSAGE_GAP : 0);
	let itemIndex = start.item;
	let offset = start.offset;
	// The full item text and its bold prefix width are built once per item
	// per layout, not once per line: a long message spans many lines and
	// several pages, and rebuilding a ~700-char string each time dominated
	// the old per-character measuring this replaces.
	let cachedIndex = -1;
	let text = "";
	let prefixWidth = 0;
	while (itemIndex < items.length) {
		const item = items[itemIndex];
		const itemFont = item.small ? footerFont : bodyFont;
		const itemLineHeight = item.small ? footerLineHeight : lineHeight;
		if (itemIndex !== cachedIndex) {
			cachedIndex = itemIndex;
			text = item.prefix + item.text;
			prefixWidth = item.prefix ? render.getTextWidth(item.prefix, boldFont) : 0;
		}
		if (offset >= text.length) {
			itemIndex++;
			offset = 0;
			y += MESSAGE_GAP;
			continue;
		}
		if (y + itemLineHeight > bottomLimit)
			return { lines, next: { item: itemIndex, offset } };
		const bounds = safeBounds(y, itemLineHeight);
		const consumed = consumeLine(text, offset, bounds.width, item.prefix, itemFont, prefixWidth);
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
	// Backstop only: bounded history at the largest font on Emery passes 200
	// pages with wide glyphs, so the same-start break below is the real stop
	// and this just bounds a layout that somehow fails to progress.
	while (start && guard++ < 1000) {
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

function drawChevron(cx, cy, direction) {
	if (direction === "up") {
		render.drawLine(cx - 4, cy + 2, cx, cy - 2, whiteColor, 2);
		render.drawLine(cx, cy - 2, cx + 4, cy + 2, whiteColor, 2);
	}
	else if (direction === "right") {
		render.drawLine(cx - 2, cy - 4, cx + 2, cy, whiteColor, 2);
		render.drawLine(cx + 2, cy, cx - 2, cy + 4, whiteColor, 2);
	}
	else {
		render.drawLine(cx - 4, cy - 2, cx, cy + 2, whiteColor, 2);
		render.drawLine(cx, cy + 2, cx + 4, cy - 2, whiteColor, 2);
	}
}

/**
 * The accent rail on the right: the app's only persistent chrome. In the
 * conversation it carries the mic and the page chevrons; in a dialog the
 * middle button answers, so it carries up, right and down instead. One
 * renderer keeps every screen on the same rail.
 */
function drawSidebar(mode) {
	if (ROUND) {
		const barLeft = W - BAR_W;
		const diameter = H * 19 / 9;
		const radius = diameter / 2;
		const cx = barLeft + radius;
		const cy = H / 2;
		// Consecutive rows with the same left edge are one taller rectangle:
		// the edge moves slowly, so this draws ~67 rectangles instead of one
		// per row, with no span table to keep in the chunk pool.
		let runX = -1;
		let runY = 0;
		for (let y = 0; y < H; y++) {
			const dy = y - cy;
			const left = cx - Math.sqrt((radius * radius) - (dy * dy));
			const start = Math.max(barLeft, Math.ceil(left));
			const x = start < W ? start : -1;
			if (x !== runX) {
				if (runX >= 0)
					render.fillRectangle(barColor, runX, runY, W - runX, y - runY);
				runX = x;
				runY = y;
			}
		}
		if (runX >= 0)
			render.fillRectangle(barColor, runX, runY, W - runX, H - runY);
	}
	else {
		render.fillRectangle(barColor, W - BAR_W, 0, BAR_W, H);
	}
	const cx = W - (BAR_W >> 1);
	if (mode === "dialog") {
		// Locked to the same three positions the page chevrons use, so the glyphs
		// always sit opposite the physical buttons. The content moves; they do not.
		drawChevron(cx, CHEVRON_TOP, "up");
		drawChevron(cx, H >> 1, "right");
		drawChevron(cx, CHEVRON_BOTTOM, "down");
		return;
	}
	if (pending) {
		render.drawLine(cx - 5, (H >> 1) - 5, cx + 5, (H >> 1) + 5, whiteColor, 2);
		render.drawLine(cx - 5, (H >> 1) + 5, cx + 5, (H >> 1) - 5, whiteColor, 2);
	}
	else {
		render.drawBitmap(
			mic,
			W - BAR_W + ((BAR_W - MIC_SIZE) >> 1),
			(H - MIC_SIZE) >> 1,
			0,
			0,
			MIC_SIZE,
			MIC_SIZE
		);
	}
	if (mode !== "pages")
		return;
	if (pageIndex > 0)
		drawChevron(cx, CHEVRON_TOP, "up");
	if (pageIndex < pages.length - 1)
		drawChevron(cx, CHEVRON_BOTTOM, "down");
}

function dotsX(y) {
	const width = 28;
	if (ROUND) {
		const bounds = safeBounds(y, DOTS_HEIGHT);
		return bounds.left + Math.max(0, ((bounds.width - width) >> 1));
	}
	return (CONTENT_W - width) >> 1;
}

function drawDots(y) {
	drawWave(dotsX(y) + 4, y + 9, 3, dotsFrame * 2, 9);
}

function pendingDotsY() {
	return H - CONTENT_TOP - DOTS_HEIGHT;
}

function repaint(x, y, width, height, drawFn) {
	render.begin(x, y, width, height);
	render.fillRectangle(bgColor, x, y, width, height);
	drawFn();
	render.end();
}

function drawDotsFrame() {
	if (!pending)
		return;
	const y = pendingDotsY();
	const x = dotsX(y);
	repaint(x - 4, y - 2, 32, DOTS_HEIGHT + 4, () => drawDots(y));
}

function drawPageAt(index, offset) {
	const start = pages[Math.min(index, pages.length - 1)] || { item: 0, offset: 0 };
	const page = layoutPage(start, true);
	drawLayout(page, offset);
	return page;
}

function fitsWithTail(value, length, tail, font, maxWidth) {
	return render.getTextWidth(value.slice(0, length) + tail, font) <= maxWidth;
}

// Longest prefix that fits with `tail` appended, by binary search: widths
// only grow as the prefix does, so this finds the same cut as trimming one
// character at a time without re-measuring the whole string per character.
function longestFitting(value, tail, font, maxWidth) {
	let best = 1;
	let lo = 1;
	let hi = value.length;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (fitsWithTail(value, mid, tail, font, maxWidth)) {
			best = mid;
			lo = mid + 1;
		}
		else
			hi = mid - 1;
	}
	return best;
}

function fitText(text, font, maxWidth) {
	const value = String(text || "");
	if (render.getTextWidth(value, font) <= maxWidth)
		return value;
	// A cut question keeps its mark, so a clipped title still reads as a
	// question rather than as a statement.
	const last = value.trim().slice(-1);
	const tail = (last === "?" || last === "!") ? "..." + last : "...";
	const cut = value.length > 1 ? longestFitting(value, tail, font, maxWidth) : 1;
	return value.slice(0, cut).replace(/[\s.,;:]+$/, "") + tail;
}

// The alert icon is drawn rather than baked: a resource bitmap carries its own
// palette, so it cannot follow the accent colour the user picks.
function drawAlertIcon(cx, cy) {
	const radius = 18;
	const color = barColor;
	// Bells, feet and the top button make the clock read as an alarm clock.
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


function settleHistory() {
	historyLoading = false;
	historyError = false;
	stopLoadingAnimation();
	historyTimeout = stopTO(historyTimeout);
}

function beginScreen(mode) {
	render.begin();
	render.fillRectangle(bgColor, 0, 0, W, H);
	drawSidebar(mode);
	render.clip(0, 0, CONTENT_W, H);
}

// Centres text inside a box of `width` that starts at `left`, so a caller can
// hold text off the round screen's curve without moving its centre.
function drawCentered(text, font, color, y, width, left) {
	const value = fitText(text, font, width);
	render.drawText(value, font, color, (left || 0) + ((width - render.getTextWidth(value, font)) >> 1), y);
}

function pushHistory(entry) {
	history.push(entry);
	trimHistory();
	saveCachedHistory();
}

function drawAlert() {
	render.begin();
	render.fillRectangle(bgColor, 0, 0, W, H);
	const title = alert.title || (alert.kind === "alarm" ? "Alarm!" : "Time's up!");
	const titleY = ROUND ? 34 : 14;
	drawCentered(title, boldFont, agentColor, titleY, ALERT_W, ALERT_LEFT);
	if (alert.sub)
		drawCentered(alert.sub, bodyFont, agentColor, titleY + boldFont.height + 6, ALERT_W, ALERT_LEFT);
	drawAlertIcon(W >> 1, ALERT_ICON_TOP + (ALERT_ICON_SIZE >> 1));
	render.end();
}

function stopAlertVibe() {
	alertVibeTimer = stopTI(alertVibeTimer);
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
}

function showNextAlert() {
	stopDots();
	transitionTimer = stopTO(transitionTimer);
	alert = alertQueue.shift() || null;
	if (alert) {
		startAlertVibe();
			draw();
	}
	else {
		stopAlertVibe();
		draw();
	}
}

function afterAlert() {
	stopAlertVibe();
	if (alertQueue.length) {
		showNextAlert();
		return;
	}
	// A wakeup started this app only to show the alert. Once it is dismissed
	// there is nothing to come back to, so go to the watch face rather than
	// sitting on a conversation nobody asked for.
	if (launchedForAlert && !dialog) {
		watch.exit();
		return;
	}
	draw();
}

function dismissAlert() {
	if (!alert)
		return;
	alert = null;
	afterAlert();
}

/* ------------------------------------------------------------------ */
/* Action dialog                                                       */
/* ------------------------------------------------------------------ */

// A tool that needs one tap asks the phone for an action, and the phone
// forwards it here as `Action`. The dialog owns every button until it is
// answered, and the phone expires it after a minute, so a forgotten dialog
// cannot wedge the app. It draws the conversation's sidebar without the page
// chevrons and lays its own content out in the conversation column, so it
// reads as the same app rather than a second screen.

const DIALOG_MAX_OPTIONS = 8;
// The phone already clips to 40/28 (see pkjs action-dialog.js); these watch
// caps are the same bound again at the display side, so a buggy phone payload
// cannot make fitText measure an unbounded label on every redraw. Keys and
// the dialog id are left alone: they are never measured, only echoed back.
const DIALOG_MAX_TITLE = 128;
const DIALOG_MAX_LABEL = 128;
const DIALOG_GAP = 5;

// Dialog geometry lives in module state: a fresh object per redraw costs more
// archive than a handful of globals, and the watch redraws on every press.
let dlgLines = [];
let dlgTitleY = 0;
let dlgListTop = 0;
let dlgRowH = 0;
let dlgShown = 0;

// The conversation column is all a dialog may use, because the sidebar keeps
// its width, so the title wraps with the same line breaker the conversation
// uses rather than a second wrapper that wraps differently.
function layoutDialog() {
	const width = W - BAR_W - (ROUND ? 52 : 24);
	const title = String(dialog.title || "");
	dlgLines = [];
	let offset = 0;
	while (dlgLines.length < 2 && offset < title.length) {
		const used = consumeLine(title, offset, width, "", boldFont, 0);
		if (!used)
			break;
		dlgLines.push(fitText(used.line, boldFont, width));
		offset = used.next;
	}
	const topMargin = ROUND ? 30 : 10;
	const available = H - topMargin - (ROUND ? 30 : 8);
	const header = (dlgLines.length * boldFont.height) + DIALOG_GAP;
	dlgRowH = bodyFont.height + 8;
	// At the largest text size, keep at least two options on screen.
	while (dlgRowH > bodyFont.height + 3 && Math.floor((available - header) / dlgRowH) < 2)
		dlgRowH--;
	const count = dialog.options.length;
	dlgShown = Math.min(count, Math.max(1, Math.floor((available - header) / dlgRowH)));
	// A short dialog sits in the middle of the screen. A list that scrolls
	// starts at the top so the title never moves as the list advances.
	const scrolls = count > dlgShown;
	dlgTitleY = topMargin + (scrolls ? 0 : Math.max(0, (available - header - (dlgShown * dlgRowH)) >> 1));
	dlgListTop = dlgTitleY + header;
	// The window follows the selection, so a redraw while the selection is off
	// screen does not jump back to the first option.
	let top = dialog.top || 0;
	if (dialog.selected < top)
		top = dialog.selected;
	else if (dialog.selected >= top + dlgShown)
		top = dialog.selected - dlgShown + 1;
	dialog.top = Math.max(0, Math.min(top, count - dlgShown));
}

function drawDialog() {
	layoutDialog();
	// One left edge for the title and every row, taken over the whole list area
	// so the text does not shift as the list scrolls, and inset from the safe
	// bounds to leave room for the selection stripe.
	const list = safeBounds(dlgListTop, Math.max(1, dlgShown * dlgRowH));
	const left = Math.round(list.left) + 4;
	const width = Math.round(list.width) - 4;
	beginScreen("dialog");
	for (let i = 0; i < dlgLines.length; i++) {
		const y = dlgTitleY + (i * boldFont.height);
		let x = left;
		if (ROUND) {
			const bounds = safeBounds(y, boldFont.height);
			x = bounds.left +
				Math.max(0, ((bounds.width - render.getTextWidth(dlgLines[i], boldFont)) >> 1));
		}
		render.drawText(dlgLines[i], boldFont, userColor, x, y);
	}
	for (let i = 0; i < dlgShown; i++) {
		const index = dialog.top + i;
		if (index >= dialog.options.length)
			break;
		const y = dlgListTop + (i * dlgRowH);
		if (index === dialog.selected)
			render.drawCircle(agentColor, left - 8, y + (bodyFont.height >> 1), 3, 0, 360);
		render.drawText(fitText(dialog.options[index].label, bodyFont, width - 6), bodyFont, agentColor, left, y);
	}
	render.clip();
	render.end();
}

function showDialog(raw) {
	const action = parseObj(raw);
	if (!action || typeof action.id !== "string" || !Array.isArray(action.options))
		return;
	const options = [];
	for (const option of action.options) {
		if (!option || typeof option.key !== "string" || typeof option.label !== "string")
			continue;
		options.push({ key: option.key, label: option.label.slice(0, DIALOG_MAX_LABEL) });
		if (options.length === DIALOG_MAX_OPTIONS)
			break;
	}
	if (!options.length)
		return;
	// The dialog holds the turn open. Clear the reply timer so a slow decision
	// does not turn into "That took too long" behind the dialog, and stop the
	// idle clock: a question waits for its answer no matter how long it takes.
	responseTimer = stopTO(responseTimer);
	stopAutoClose();
	pending = true;
	stopDots();
	// The same acknowledgement a reply gets, so the dialog arrives the way a
	// message from the agent does.
	if (settings.vibration)
		Vibes.shortPulse();
	dialog = {
		id: action.id,
		title: String(action.title || "").slice(0, DIALOG_MAX_TITLE),
		options,
		selected: Math.max(0, Math.min(Number(action.selected) || 0, options.length - 1)),
		top: 0,
	};
	draw();
}

function moveDialog(step) {
	if (!dialog || dialog.options.length < 2)
		return;
	const count = dialog.options.length;
	dialog.selected = (dialog.selected + step + count) % count;
	drawDialog();
}

// A question is gone but its turn is still open: keep the waiting dots and the
// guard that stops a late reply from being dropped, then start the idle clock
// again now that nothing on screen is waiting on the user.
function resumeTurn() {
	draw();
	startDots();
	expectReply();
}

function answerDialog(key) {
	const current = dialog;
	if (!current)
		return;
	dialog = null;
	resetAutoClose();
	resumeTurn();
	send("ActionResult", JSON.stringify({ id: current.id, key }));
}

// The phone owns a dialog's lifetime: its own one-minute expiry sends this
// close, so the watch never needs a second timer to guess when a question died
// and never leaves one on screen that nobody is waiting for.
function handleActionResult(raw) {
	const result = parseObj(raw);
	if (!dialog || !result || result.id !== dialog.id)
		return;
	dialog = null;
	resumeTurn();
}

// Three dots bob in a wave. Both indicators are the same shape, so the wave
// length is the only thing that differs: the loading screen rides a six-step
// wave, the thinking dots a nine-step one. Spacing and phase offset follow
// from the radius and the wave length.
function drawWave(x, y, radius, frame, period) {
	const step = period / 3;
	const half = (period + 1) >> 1;
	const spacing = (radius * 2) + 4;
	for (let i = 0; i < 3; i++) {
		const phase = (frame + (i * step)) % period;
		const lift = phase < half ? phase : period - phase;
		render.drawCircle(agentColor, x + (i * spacing), y - lift, radius, 0, 360);
	}
}

function drawLoading() {
	beginScreen("pages");
	drawWave((CONTENT_W >> 1) - 14, H >> 1, 5, loadingFrame, 6);
	render.clip();
	render.end();
	loadingShown = true;
}

// Repaint only the wave's box, as the thinking dots do, instead of the whole
// screen (sidebar scanlines included) ten times a second. The box covers
// every phase: radius 5 plus a lift of at most 3 over the three dots.
function drawLoadingFrame() {
	const x = (CONTENT_W >> 1) - 14;
	repaint(x - 7, (H >> 1) - 10, 48, 21, function() {
		drawWave(x, H >> 1, 5, loadingFrame, 6);
	});
}

function drawHistoryError() {
	beginScreen("pages");
	drawCentered("Connect your phone", bodyFont, agentColor, (H >> 1) - 18, CONTENT_W);
	drawCentered("to load your conversation", bodyFont, agentColor, (H >> 1) + 8, CONTENT_W);
	render.clip();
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
		if (loadingShown)
			drawLoadingFrame();
		else
			drawLoading();
	}, 100);
}

function stopLoadingAnimation() {
	loadingTimer = stopTI(loadingTimer);
	loadingShown = false;
}

function finishHistoryWait(timedOut) {
	if (!historyLoading)
		return;
	settleHistory();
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
	transitionTimer = stopTO(transitionTimer);
	loadingShown = false;
	if (alert) {
		drawAlert();
		return;
	}
	if (dialog) {
		drawDialog();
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

	beginScreen("pages");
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
	render.clip(0, 0, CONTENT_W, H);
	drawLayout(fromPage, fromOffset);
	drawLayout(toPage, toOffset);
	render.clip();
	drawSidebar("pages");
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
		transitionTimer = stopTO(transitionTimer);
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
	dotsStartTimer = stopTO(dotsStartTimer);
	dotsTimer = stopTI(dotsTimer);
	dotsFrame = 0;
}

function applyTheme() {
	themeColors();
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
		entry.attribution = String(attribution).slice(0, MAX_ATTRIBUTION);
	pushHistory(entry);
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
		send("HistoryRequest", 1);
	}
	if (!settingsRequested) {
		settingsRequested = true;
		send("SettingsRequest", 1);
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
				if (msg.has("Action"))
					showDialog(msg.get("Action"));
				if (msg.has("ActionResult"))
					handleActionResult(msg.get("ActionResult"));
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
	// An asynchronous error can land while a dialog is waiting for an answer.
	// It belongs in the transcript, but it must not cancel the dialog's turn.
	if (isError && dialog) {
		appendMessage("assistant", String(text || "Something went wrong."));
		return;
	}
	// The watch already gave up after COMMAND_TIMEOUT and showed "That took
	// too long." A late answer must not arrive under that message as a second,
	// unrelated reply. Async note errors still belong in the conversation.
	if (!isError && !pending)
		return;
	settleHistory();
	responseTimer = stopTO(responseTimer);
	pending = false;
	dictating = false;
	stopDots();
	dialog = null;
	resetAutoClose();
	appendMessage("assistant", String(text || (isError ? "Something went wrong." : "")), attribution);
	// A reply lands like a notification, so flash the backlight the way one does.
	// The firmware decides whether it is allowed at all (the user's backlight
	// switch, and its ambient gate), how bright, and for how long.
	if (flashBacklight)
		flashBacklight();
	if (!isError && settings.vibration)
		Vibes.shortPulse();
	flushQueuedPrompts();
}

function isWholeNumber(value) {
	return typeof value === "number" && Math.floor(value) === value;
}

// The phone sends sequential indices for the one turn it syncs, but the
// index is still phone-supplied: an out-of-range one would leave a sparse
// array whose length handleHistoryDone then iterates. Bound it against the
// declared total and the number of messages this watch retains, and cap the
// strings exactly as the append path does.
function handleHistoryItem(raw) {
	const item = parseObj(raw);
	if (!item || !isWholeNumber(item.i) || !isWholeNumber(item.n))
		return;
	if (item.n < 1 || item.n > MAX_MESSAGES || item.i < 0 || item.i >= item.n)
		return;
	if (!incomingHistory || incomingHistory.total !== item.n)
		incomingHistory = { total: item.n, items: [] };
	incomingHistory.items[item.i] = {
		role: item.role === "user" ? "user" : "assistant",
		text: String(item.text || "").slice(0, MAX_TEXT),
		attribution: String(item.attribution || "").slice(0, MAX_ATTRIBUTION),
		at: typeof item.at === "number" && isFinite(item.at) ? item.at : 0,
	};
}

function handleHistoryDone() {
	historyLoading = false;
	historyError = false;
	stopLoadingAnimation();
	historyTimeout = stopTO(historyTimeout);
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

function themeChanged(previous) {
	for (const key of THEME_KEYS) {
		if (validColor(previous[key], DEFAULTS[key]) !== settings[key])
			return true;
	}
	return false;
}

function settingsChanged(previous) {
	for (const key in settings) {
		if (previous[key] !== settings[key])
			return true;
	}
	return false;
}

function handleSettings(raw) {
	const incoming = parseObj(raw);
	if (!incoming)
		return;
	// The phone re-sends the same settings on every launch and config-page
	// close. Rebuilding fonts and re-laying-out the whole conversation for
	// an identical sync is the most expensive thing this handler can do, so
	// compare first: only an effective font-size, theme-colour, or hint
	// change earns the relayout. Behaviour-only fields (vibration, confirm,
	// autoClose, configOpen) update in place below regardless.
	const previous = settings;
	const previousFontSize = fontSize();
	const previousHint = hintVisible();
	settings = Object.assign({}, DEFAULTS, incoming);
	for (const key of THEME_KEYS)
		settings[key] = validColor(settings[key], DEFAULTS[key]);
	if (settings.font < -1 || settings.font > 3)
		settings.font = -1;
	const autoClose = Number(settings.autoClose);
	settings.autoClose = isFinite(autoClose)
		? Math.max(0, Math.round(autoClose))
		: DEFAULTS.autoClose;
	settings.configOpen = settings.configOpen === true;
	if (settingsChanged(previous))
		saveJson(SETTINGS_KEY, settings);
	if (!settings.configured && !history.length)
		setupHintShown = true;
	if (previousFontSize !== fontSize() || themeChanged(previous) || previousHint !== hintVisible())
		applyTheme();
	// A settings sync is not activity, so it must not push the idle clock out.
	// It refreshes the settings-page hold while that page is open, and replaces
	// the hold with the real clock once the page reports itself closed.
	if (settings.configOpen || !autoCloseTimer || autoCloseHold)
		resetAutoClose();
}

/* ------------------------------------------------------------------ */
/* Dictation                                                           */
/* ------------------------------------------------------------------ */

function dictationSettleRemaining() {
	const remaining = DICTATION_SETTLE_MS - (Date.now() - dictationEndedAt);
	return remaining > 0 ? remaining : 0;
}

function finishDictation() {
	endDictation();
	dictationTimer = stopTO(dictationTimer);
}

function endDictation() {
	if (!dictating)
		return;
	dictating = false;
	dictationEndedAt = Date.now();
	// The system dictation screen owned the display in between, so the next
	// loading tick must redraw the full screen rather than repaint the wave.
	loadingShown = false;
}

let dictation = null;

function createDictation() {
	if (dictation)
		return dictation;
	try {
		dictation = new Dictation({
			byteLength: PROMPT_MAX,
			onReadable() {
				finishDictation();
				const text = this.read();
				if (text && String(text).trim())
					queuePrompt(String(text).trim());
			},
			onError(status) {
				finishDictation();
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
		dictationTimer = stopTO(dictationTimer);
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

function expectReply() {
	responseTimer = stopTO(responseTimer);
	responseTimer = setTimeout(function() {
		responseTimer = null;
		pending = false;
		stopDots();
		appendMessage("assistant", TIMEOUT_TEXT);
		// The turn is over even though no reply came, so start the idle clock:
		// otherwise a lost answer leaves the app open with nothing running.
		resetAutoClose();
	}, COMMAND_TIMEOUT);
}

function sendPrompt(text) {
	if (pending)
		return;
	text = String(text || "").trim().slice(0, PROMPT_MAX);
	if (!text)
		return;
	pushHistory({ role: "user", text: text, at: Date.now() });
	pending = true;
	rebuildPages(true);
	draw();
	startDots();
	expectReply();
	send("Prompt", text);
}

function cancelPending() {
	if (!pending)
		return;
	responseTimer = stopTO(responseTimer);
	pending = false;
	stopDots();
	// The cancelled prompt is the last turn: drop it so it cannot steer the
	// next request or sit in the transcript with no answer.
	const last = history[history.length - 1];
	if (last && last.role === "user")
		history.pop();
	saveCachedHistory();
	send("Cancel", 1);
	refreshHistory(true);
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



function commandError(messageText) {
	return { ok: false, error: messageText };
}


// The phone decides what a timer is called and how its time reads, so the
// watch keeps only what it needs to fire the alert with no phone in reach: when
// to wake, what to draw, and the wakeup id to cancel.
function scheduleItem(command, target) {
	let wakeupId;
	try {
		// Throws rather than returning an id when every wakeup slot is taken, so
		// the phone gets an error to report instead of an exception with no home.
		wakeupId = Wakeup.schedule(target, Math.floor(target / 1000), true);
	}
	catch (error) {
		return commandError("The watch could not schedule that.");
	}
	const timer = {
		kind: kindOf(command),
		target,
		title: String(command.title || "").slice(0, MAX_TIMER_TEXT),
		sub: String(command.sub || "").slice(0, MAX_TIMER_TEXT),
		wakeupId,
	};
	timers.push(timer);
	saveJson(TIMERS_KEY, timers);
	return ok({ id: wakeupId, title: timer.title, target });
}

function setItem(command) {
	const target = Number(command.target);
	if (!isFinite(target))
		return commandError("I couldn't understand that time.");
	return scheduleItem(command, target);
}

function listItems(command) {
	const kind = kindOf(command);
	const now = Date.now();
	const result = timers
		.filter(timer => timer.kind === kind && timer.target > now)
		.map(timer => ({
			id: timer.wakeupId,
			title: timer.title,
			target: timer.target,
			secondsLeft: Math.max(0, Math.round((timer.target - now) / 1000)),
		}));
	return ok(result);
}

function cancelItem(command) {
	const index = timers.findIndex(timer => timer.wakeupId === command.id);
	if (index < 0)
		return commandError("That timer is no longer running.");
	const timer = timers[index];
	try {
		Wakeup.cancel(timer.wakeupId);
	}
	catch (error) {}
	timers.splice(index, 1);
	saveJson(TIMERS_KEY, timers);
	return ok({ id: timer.wakeupId, title: timer.title, target: timer.target });
}

function handleCommand(raw) {
	const command = parseObj(raw);
	if (!command)
		return;
	const handler = COMMAND_ACTIONS[command.action];
	const result = handler ? handler(command) : commandError("Unknown command.");
	result.id = command.id;
	send("CommandResult", JSON.stringify(result));
}

function checkDueItems() {
	const now = Date.now();
	const due = [];
	const pendingItems = [];
	for (const timer of timers)
		(timer.target <= now + 1000 ? due : pendingItems).push(timer);
	if (!due.length)
		return;
	timers = pendingItems;
	saveJson(TIMERS_KEY, timers);
	alertQueue = alertQueue.concat(due);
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
	return settings.autoClose > 0 ? settings.autoClose : 0;
}

function stopAutoClose() {
	autoCloseTimer = stopTO(autoCloseTimer);
}

function resetAutoClose() {
	stopAutoClose();
	// A question waits for its answer however long that takes: no clock runs
	// behind a dialog.
	if (dialog)
		return;
	const minutes = autoCloseMinutes();
	if (!minutes)
		return;
	// The settings page holds the close, but the phone can be left without ever
	// reporting that the page went away, so the hold is a long grace rather than
	// a switch: a missing close costs one grace, never the feature.
	// The hold is long: the page closing normally replaces it straight away.
	autoCloseHold = !!settings.configOpen;
	autoCloseTimer = setTimeout(function() {
		autoCloseTimer = null;
		autoCloseHold = false;
		// An alarm must stay up until it is dismissed, and the system dictation
		// UI owns the foreground while the user is speaking. Check again later.
		if (alert || dictating || pending) {
			resetAutoClose();
			return;
		}
		watch.exit();
	}, autoCloseHold ? CONFIG_HOLD_MS : minutes * 60 * 1000);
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
		const raw = recognizer === "raw";
		// -1 for up, 1 for down, 0 for the two buttons that never step.
		const step = type === "up" ? -1 : (type === "down" ? 1 : 0);
		if (alert) {
			// Any button dismisses, and there is nothing else to do with an alert,
			// so a stuck button can never leave one up.
			if (raw ? down : !down)
				dismissAlert();
			return;
		}
		if (dialog) {
			if (raw) {
				if (type === "select" && !down)
					answerDialog(dialog.options[dialog.selected].key);
				else if (type === "back" && down)
					answerDialog("cancel");
			}
			else if (down && step)
				moveDialog(step);
			return;
		}
		if (raw) {
			if (type === "select" && down)
				selectDown = true;
			else if (type === "select" && selectDown) {
				selectDown = false;
				if (pending)
					cancelPending();
				else
					startDictation();
			}
			else if (type === "back" && down)
				watch.exit();
			return;
		}
		if (down && step)
			scrollPage(step);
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
	finishDictation();
});

/* ------------------------------------------------------------------ */
/* Start                                                               */
/* ------------------------------------------------------------------ */

themeColors();
history = loadList(HISTORY_KEY, 2);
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
// The runtime tells us why this process exists: `watch.wake` is set only when
// one of our scheduled wakeups started it, so that launch has an alert to show
// and nothing else.
try {
	launchedForAlert = !!watch.wake;
}
catch (error) {
	launchedForAlert = false;
}
draw();
checkDueItems();
resetAutoClose();
