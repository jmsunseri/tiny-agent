#!/usr/bin/env node
/**
 * Renders a watch screen without the emulator.
 *
 * The watch app is plain ES modules that talk to the Pebble runtime through a
 * handful of imports (Poco, Button, Message, Wakeup, Vibes, Dictation). This
 * script copies src/embeddedjs/main.js into build/ui-preview/run next to the
 * mock versions of those modules, boots it with a fake screen and a scenario,
 * and records every draw call. render.py turns the recording into a PNG.
 *
 *   pnpm ui:preview -- --scenario dialog --platform emery
 *   pnpm ui:preview -- --scenario alert --platform gabbro --out build/ui-preview/alert.png
 *
 * It proves layout, colours, wrapping and the draw order. It cannot prove
 * memory, timing, or anything the runtime does for real - use the boot smoke
 * test for that.
 */
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const RUN = path.join(ROOT, "build/ui-preview/run");

const PLATFORMS = {
	emery: { width: 200, height: 228, round: false },
	gabbro: { width: 260, height: 260, round: true },
};

// A conversation the phone would send for a short chat.
const HISTORY = [
	["user", "Remind me to water the plants on Sunday"],
	["assistant", "Set for Sunday 9am."],
	["user", "What's on my list for today?"],
	["assistant", "Two timers: gym at 6, and the plants on Sunday. Nothing else."],
	["user", "Add milk to groceries"],
	["assistant", "Added milk to Groceries."],
];

const DELETE = {
	id: "ask-delete",
	title: "Delete Groceries?",
	selected: 0,
	options: [
		{ key: "cancel", label: "Keep" },
		{ key: "confirm", label: "Delete" },
	],
};

const PICKER = {
	id: "ask-pick",
	title: "Pick one",
	selected: 7,
	options: [
		{ key: "ta-note-1", label: "Groceries" },
		{ key: "ta-note-2", label: "Packing list" },
		{ key: "ta-note-3", label: "Car maintenance" },
		{ key: "ta-note-4", label: "Hardware" },
		{ key: "ta-note-5", label: "Garden" },
		{ key: "ta-note-6", label: "Books to read" },
		{ key: "ta-note-7", label: "Recipes" },
		{ key: "new", label: "New note" },
	],
};

const SCENARIOS = {
	// the watch is waiting for the phone to send the conversation
	loading: {},
	// the phone never answered, so the first-run hint is on screen
	error: { wait: 8500 },
	conversation: { history: HISTORY },
	// the phone is working: the mic is an X and the thinking dots are running
	pending: { history: HISTORY, prompt: "Set a timer for ten minutes" },
	// Select on the X has stopped the turn, so the mic is back
	cancelled: { history: HISTORY, prompt: "Set a timer for ten minutes", cancel: true },
	// the phone answered the prompt, so the reply is on screen
	reply: { history: HISTORY, prompt: "Set a timer for ten minutes", reply: "Timer set for 10 minutes." },
	// a deletion waiting for an answer
	dialog: { action: DELETE },
	// more notes than fit: the list scrolls under a fixed title
	picker: { action: PICKER },
	// a timer that is due, so the alert owns the screen
	alert: {
		timers: [
			{ kind: "timer", target: Date.now() - 1000, title: "Tea", sub: "10 minutes", wakeupId: 1 },
		],
	},
};

const { values } = parseArgs({
	options: {
		scenario: { type: "string", default: "dialog" },
		platform: { type: "string", default: "emery" },
		font: { type: "string", default: "14" },
		theme: { type: "string" },
		out: { type: "string" },
		json: { type: "string" },
		"no-render": { type: "boolean", default: false },
		list: { type: "boolean", default: false },
	},
});

if (values.list) {
	console.log(Object.keys(SCENARIOS).join("\n"));
	process.exit(0);
}

const scenarioName = values.scenario;
const scenario = SCENARIOS[scenarioName];
if (!scenario) {
	console.error(`unknown scenario ${scenarioName}; try --list`);
	process.exit(2);
}
const platform = PLATFORMS[values.platform];
if (!platform) {
	console.error(`unknown platform ${values.platform}; try emery or gabbro`);
	process.exit(2);
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// --- build the throwaway runtime -----------------------------------------
await rm(RUN, { recursive: true, force: true });
await mkdir(RUN, { recursive: true });
await cp(path.join(ROOT, "src/embeddedjs/main.js"), path.join(RUN, "main.js"));
await cp(path.join(HERE, "mocks"), path.join(RUN, "node_modules"), { recursive: true });

// --- the fake watch -------------------------------------------------------
const store = new Map();
globalThis.localStorage = {
	getItem: key => (store.has(key) ? store.get(key) : null),
	setItem: (key, value) => store.set(key, String(value)),
	removeItem: key => store.delete(key),
};
const settings = { font: Number(values.font) };
for (const pair of (values.theme || "").split(",")) {
	const [key, value] = pair.split("=");
	if (key)
		settings[key] = value;
}
store.set("ta.settings", JSON.stringify(settings));
if (scenario.timers)
	store.set("ta.timers", JSON.stringify(scenario.timers));
globalThis.screen = { width: platform.width, height: platform.height, round: platform.round };
globalThis.__lights = 0;
globalThis.watch = { addEventListener() {}, exit() {} };
// The FFI bridge back into the watch app's C half. Only the backlight is faked
// with a counter; the text-size read is left out, as it is on a build without it.
globalThis.Natives = { tiny_light_flash() { __lights++; } };
globalThis.__sent = [];

await import(pathToFileURL(path.join(RUN, "main.js")).href);
await tick();

const deliver = payload => {
	const map = new Map(Object.entries(payload));
	__message.options.onReadable.call({ read: () => ({ has: key => map.has(key), get: key => map.get(key) }) });
};

if (scenario.history) {
	scenario.history.forEach(([role, text], index) => {
		deliver({ HistoryItem: JSON.stringify({ i: index, n: scenario.history.length, role, text }) });
	});
	await tick();
	deliver({ HistoryDone: "1" });
	await tick();
}

if (scenario.action) {
	deliver({ Action: JSON.stringify(scenario.action) });
	await tick();
}

if (scenario.prompt) {
	__dictation.options.onReadable.call({ read: () => scenario.prompt });
	await tick();
}

if (scenario.reply) {
	deliver({ Reply: scenario.reply });
	await tick();
}

if (scenario.cancel) {
	__button.options.onPush(true, "select", "raw");
	__button.options.onPush(false, "select", "raw");
	await tick();
}

if (scenario.wait) {
	await sleep(scenario.wait);
	await tick();
}

// --- save what was drawn --------------------------------------------------
const base = values.out
	? values.out.replace(/\.png$/, "")
	: path.join(ROOT, "build/ui-preview", `${scenarioName}-${values.platform}`);
const jsonPath = values.json || `${base}.json`;
const pngPath = `${base}.png`;
await mkdir(path.dirname(jsonPath), { recursive: true });
await writeFile(jsonPath, JSON.stringify({
	width: platform.width,
	height: platform.height,
	round: platform.round,
	scenario: scenarioName,
	lights: __lights,
	calls: __drawCalls.slice(),
}));
console.log(`captured ${__drawCalls.length} calls, ${__lights} backlight call(s) -> ${path.relative(ROOT, jsonPath)}`);

if (!values["no-render"]) {
	await new Promise((resolve, reject) => {
		const child = spawn("python3", [path.join(HERE, "render.py"), jsonPath, pngPath], { stdio: "inherit" });
		child.on("exit", code => (code === 0 ? resolve() : reject(new Error(`render.py exited ${code}`))));
	});
}

// The app keeps its loading and dots timers armed, so the event loop would
// never drain on its own.
process.exit(0);
