#!/usr/bin/env node
/**
 * Watch layout equivalence and budget check, driven through the same mocks
 * as capture.mjs. It boots src/embeddedjs/main.js, feeds it histories and
 * messages, presses its buttons, and records the draw calls of every screen
 * (for traversals: every page), along with how much text measuring each
 * step cost.
 *
 * Three modes:
 *
 *   node tools/ui-preview/layout-check.mjs
 *       Quick assertions (~20 s): page count and measure budget for a
 *       maximum-size history, dialog redraw, settings-sync dedupe, partial
 *       loading repaint, and abusive phone payloads. Exits non-zero on
 *       failure. Also exposed as `pnpm test:watch`.
 *
 *   node tools/ui-preview/layout-check.mjs --record <dir>
 *       Record golden draw calls for the equivalence scenarios. Do this on
 *       the unmodified tree before a layout change.
 *
 *   node tools/ui-preview/layout-check.mjs --compare <dir>
 *       Re-run the scenarios and diff against the goldens. Fill rectangles
 *       are compared by covered pixels, so splitting/merging the round
 *       sidebar's scanlines is not a diff, but any text, position, colour,
 *       or geometry change is. Scenarios whose behaviour changed on purpose
 *       (settings dedupe, the >200-page case) are not in the equivalence
 *       set; they are covered by the assertions in the default mode
 *       instead.
 *
 * Record/compare are manual before/after tools, not CI gates: traversals
 * pace the page-flip animation with real sleeps. Goldens live in build/
 * (gitignored) and are not committed.
 */
import { execFile } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const RUN = path.join(ROOT, "build/ui-preview/run-layout-check");
const TMP = path.join(ROOT, "build/ui-preview/layout-check-tmp");
const PLATFORMS = {
	emery: { width: 200, height: 228, round: false },
	gabbro: { width: 260, height: 260, round: true },
};

// The scenarios compared frame-by-frame in --record/--compare mode.
const EQUIV_SPECS = [
	{ key: "prose-emery3", platform: "emery", font: "3", scenario: "traverse-prose" },
	{ key: "unicode-gabbro1", platform: "gabbro", font: "1", scenario: "traverse-unicode" },
	{ key: "cjk-gabbro0", platform: "gabbro", font: "0", scenario: "traverse-cjk" },
	{ key: "dialog-gabbro3", platform: "gabbro", font: "3", scenario: "dialog" },
	{ key: "promptreply-gabbro1", platform: "gabbro", font: "1", scenario: "promptreply" },
];

/* ------------------------------------------------------------------ */
/* Parent: assertions, record, compare                                 */
/* ------------------------------------------------------------------ */

function rowSpans(calls) {
	const rows = new Map();
	for (const call of calls) {
		if (call[0] !== "fillRectangle")
			continue;
		const [, color, x, y, w, h] = call;
		for (let yy = y; yy < y + h; yy++) {
			if (!rows.has(yy))
				rows.set(yy, []);
			rows.get(yy).push([x, x + w, color]);
		}
	}
	const out = {};
	for (const [yy, spans] of rows) {
		spans.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
		const merged = [];
		for (const [a, b, color] of spans) {
			const lastSpan = merged[merged.length - 1];
			if (lastSpan && lastSpan[2] === color && a <= lastSpan[1])
				lastSpan[1] = Math.max(lastSpan[1], b);
			else
				merged.push([a, b, color]);
		}
		out[yy] = merged;
	}
	return out;
}

function canonFrame(calls) {
	return JSON.stringify({
		rest: calls.filter(call => call[0] !== "fillRectangle"),
		rows: rowSpans(calls),
	});
}

async function runOne(spec, outPath) {
	await execFileAsync(process.execPath, [
		fileURLToPath(import.meta.url), "--run-one",
		spec.platform, spec.font, spec.scenario, outPath,
	], { stdio: "inherit" });
	return JSON.parse(await readFile(outPath, "utf8"));
}

function stepMap(data) {
	return Object.fromEntries(data.steps.map(step => [step.name, step]));
}

async function checkMode() {
	await rm(TMP, { recursive: true, force: true });
	await mkdir(TMP, { recursive: true });
	const failures = [];
	const assert = (name, ok, detail) => {
		console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
		if (!ok)
			failures.push(name);
	};

	// Maximum bounded history at 28 pt on Emery: pagination stays in the
	// expected range and the full-layout measuring stays within a sanity
	// budget. The budget is set at the shipped layout's level (~8.9k
	// measures, ~60k measured chars for this history) to catch blowups, not
	// to demand a particular algorithm: archive space is worth more here
	// than measuring speed, and a faster layout must pay for its archive
	// growth in the memory gate first (see docs/testing.md).
	const prose = stepMap(await runOne(
		{ platform: "emery", font: "3", scenario: "traverse-prose" },
		path.join(TMP, "prose.json")));
	const pageNumbers = Object.keys(prose)
		.filter(name => /^page\d+$/.test(name))
		.map(name => Number(name.slice(4)));
	const lastPage = pageNumbers.length ? Math.max(...pageNumbers) : 0;
	assert("prose page count", lastPage >= 106 && lastPage <= 114, `pages=${lastPage}`);
	assert("prose rebuild measures", prose.historyDone.measureCalls <= 10000,
		`measures=${prose.historyDone.measureCalls}`);
	assert("prose rebuild measured chars", prose.historyDone.measureChars <= 70000,
		`chars=${prose.historyDone.measureChars}`);

	// Dialog redraws when the selection moves.
	const dialog = stepMap(await runOne(
		{ platform: "gabbro", font: "3", scenario: "dialog" },
		path.join(TMP, "dialog.json")));
	assert("dialog selection redraws",
		JSON.stringify(dialog.dialogOpen.calls) !== JSON.stringify(dialog.dialogDown0.calls));

	// An unchanged settings sync draws nothing; a font change redraws.
	const settings = stepMap(await runOne(
		{ platform: "emery", font: "1", scenario: "settingsflow" },
		path.join(TMP, "settings.json")));
	assert("identical settings sync is a no-op",
		settings.settingsSame.calls.length === 0 && settings.settingsSame.measureCalls === 0);
	assert("font change redraws", settings.settingsFontChange.calls.length > 0);

	// Loading ticks animate the wave (full redraws, as shipped).
	const loading = stepMap(await runOne(
		{ platform: "gabbro", font: "1", scenario: "loading" },
		path.join(TMP, "loading.json")));
	const circles = loading.loadingTicks.calls.filter(call => call[0] === "drawCircle");
	assert("loading wave animates", circles.length >= 9, `circles=${circles.length}`);

	// Abusive phone payloads are rejected/capped and stay cheap to draw.
	const abuse = stepMap(await runOne(
		{ platform: "emery", font: "1", scenario: "abuse" },
		path.join(TMP, "abuse.json")));
	assert("abusive dialog stays cheap", abuse.abuseDialog.measureCalls <= 1000,
		`measures=${abuse.abuseDialog.measureCalls}`);
	assert("abusive history keeps the legit turn",
		abuse.abuseDone.calls.some(call => call[0] === "drawText" && call[1] === "legit two"));

	// An async Error while a turn is pending joins the transcript and leaves
	// the pending turn alive to receive its own reply.
	const promptReply = stepMap(await runOne(
		{ platform: "gabbro", font: "1", scenario: "promptreply" },
		path.join(TMP, "promptreply.json")));
	assert("async error draws while a turn is pending",
		promptReply.asyncError.calls.some(call =>
			call[0] === "drawText" && String(call[1]).includes("Reminder set")));
	assert("async error does not drop the pending reply",
		promptReply.secondReplyLanded.calls.some(call =>
			call[0] === "drawText" && String(call[1]).includes("second answer")));

	if (failures.length) {
		console.error(`layout-check: ${failures.length} failure(s)`);
		process.exit(1);
	}
	console.log("layout-check: ok");
}

async function recordMode(dir) {
	await mkdir(dir, { recursive: true });
	for (const spec of EQUIV_SPECS)
		await runOne(spec, path.join(dir, `${spec.key}.json`));
	console.log(`recorded ${EQUIV_SPECS.length} golden(s) to ${dir}`);
}

async function compareMode(dir) {
	await rm(TMP, { recursive: true, force: true });
	await mkdir(TMP, { recursive: true });
	let failed = false;
	for (const spec of EQUIV_SPECS) {
		const goldenPath = path.join(dir, `${spec.key}.json`);
		let golden;
		try {
			golden = stepMap(JSON.parse(await readFile(goldenPath, "utf8")));
		}
		catch (error) {
			console.log(`FAIL ${spec.key} — no golden at ${goldenPath}`);
			failed = true;
			continue;
		}
		const current = stepMap(await runOne(spec, path.join(TMP, `${spec.key}.json`)));
		const diffs = [];
		for (const name of Object.keys(golden)) {
			if (!current[name])
				diffs.push(`${name} (missing)`);
			else if (canonFrame(golden[name].calls) !== canonFrame(current[name].calls))
				diffs.push(name);
		}
		for (const name of Object.keys(current)) {
			if (!golden[name])
				diffs.push(`${name} (new)`);
		}
		if (diffs.length) {
			failed = true;
			console.log(`FAIL ${spec.key} — differing steps: ${diffs.slice(0, 5).join(", ")}${diffs.length > 5 ? ` (+${diffs.length - 5} more)` : ""}`);
		}
		else
			console.log(`PASS ${spec.key} — ${Object.keys(golden).length} steps identical`);
	}
	if (failed)
		process.exit(1);
	console.log("layout-check compare: ok");
}

/* ------------------------------------------------------------------ */
/* Child: boot the app once and drive one scenario                     */
/* ------------------------------------------------------------------ */

async function childMain(platformName, fontIndex, scenarioName, outPath) {
	const platform = PLATFORMS[platformName];
	const tick = () => new Promise(resolve => setTimeout(resolve, 0));
	const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

	await rm(RUN, { recursive: true, force: true });
	await mkdir(RUN, { recursive: true });
	await cp(path.join(ROOT, "src/embeddedjs/main.js"), path.join(RUN, "main.js"));
	await cp(path.join(HERE, "mocks"), path.join(RUN, "node_modules"), { recursive: true });

	// Count text measuring before the app imports Poco.
	const Poco = (await import(pathToFileURL(path.join(RUN, "node_modules/commodetto/Poco.js")).href)).default;
	let measureCalls = 0;
	let measureChars = 0;
	const measure = Poco.prototype.getTextWidth;
	Poco.prototype.getTextWidth = function(text, font) {
		measureCalls++;
		measureChars += String(text).length;
		return measure.call(this, text, font);
	};

	const store = new Map();
	globalThis.localStorage = {
		getItem: key => (store.has(key) ? store.get(key) : null),
		setItem: (key, value) => store.set(key, String(value)),
	};
	store.set("ta.settings", JSON.stringify({ font: Number(fontIndex), configured: true }));
	globalThis.screen = { width: platform.width, height: platform.height, round: platform.round };
	globalThis.watch = { addEventListener() {}, exit() {} };
	globalThis.Natives = {};
	globalThis.__sent = [];

	await import(pathToFileURL(path.join(RUN, "main.js")).href);
	await tick();

	const deliver = payload => {
		const map = new Map(Object.entries(payload));
		__message.options.onReadable.call({ read: () => ({ has: key => map.has(key), get: key => map.get(key) }) });
	};
	const press = type => __button.options.onPush(true, type, "single");

	const steps = [];
	let lastCall = 0;
	function snapshot(name, finalFrameOnly) {
		const calls = __drawCalls.slice(lastCall);
		lastCall = __drawCalls.length;
		const step = { name, calls, measureCalls, measureChars };
		measureCalls = 0;
		measureChars = 0;
		if (finalFrameOnly) {
			let begin = -1;
			calls.forEach((call, index) => { if (call[0] === "begin") begin = index; });
			if (begin >= 0)
				step.calls = calls.slice(begin);
		}
		steps.push(step);
	}
	snapshot("boot", false);

	const ENG = "The quick brown fox jumps over the lazy dog near the river bank. ";
	const prose = n => ENG.repeat(Math.ceil(n / ENG.length) + 1).slice(0, n);
	const pair = (user, assistant) => Array.from({ length: 5 }, () => null)
		.flatMap(() => [["user", user], ["assistant", assistant]]);
	const HISTORIES = {
		prose: pair(prose(512), prose(700)),
		unicode: pair(
			"日本語のテキストですこれはテストです ".repeat(30).slice(0, 512),
			"Emoji test 🎉 and café résumé naïve — “quotes” 12345. ".repeat(14).slice(0, 700)),
		cjk: pair(
			"日本語のテキストですこれはテストです".repeat(40).slice(0, 512),
			"北京の天気は晴れです明日は雨の予報です".repeat(40).slice(0, 700)),
	};

	async function loadHistory(items) {
		items.forEach(([role, text], index) => {
			deliver({
				HistoryItem: JSON.stringify({
					i: index, n: items.length, role, text,
					attribution: index % 3 === 1 ? "Source: example.com news wire service" : "",
				}),
			});
		});
		await tick();
		deliver({ HistoryDone: "1" });
		await tick();
		snapshot("historyDone", true);
	}

	async function traverse() {
		for (let i = 0; i < 400; i++) {
			const before = __drawCalls.length;
			press("up");
			await sleep(65);
			if (__drawCalls.length === before)
				break;
		}
		snapshot("firstPage", true);
		for (let page = 2; page <= 400; page++) {
			const before = __drawCalls.length;
			press("down");
			await sleep(65);
			if (__drawCalls.length === before) {
				snapshot("endOfPages", false);
				break;
			}
			snapshot("page" + page, true);
		}
	}

	if (scenarioName === "traverse-prose") { await loadHistory(HISTORIES.prose); await traverse(); }
	else if (scenarioName === "traverse-unicode") { await loadHistory(HISTORIES.unicode); await traverse(); }
	else if (scenarioName === "traverse-cjk") { await loadHistory(HISTORIES.cjk); await traverse(); }
	else if (scenarioName === "dialog") {
		await loadHistory(HISTORIES.prose.slice(0, 2));
		deliver({
			Action: JSON.stringify({
				id: "ask-1", title: "Delete Groceries list forever?", selected: 0,
				options: [
					{ key: "cancel", label: "Keep" },
					{ key: "confirm", label: "Delete" },
					{ key: "k3", label: "Car maintenance schedule" },
				],
			}),
		});
		await tick();
		snapshot("dialogOpen", true);
		for (let i = 0; i < 3; i++) { press("down"); await sleep(20); snapshot("dialogDown" + i, true); }
		press("up"); await sleep(20); snapshot("dialogUp", true);
	}
	else if (scenarioName === "promptreply") {
		await loadHistory(HISTORIES.prose.slice(0, 4));
		__dictation.options.onReadable.call({ read: () => "A prompt that is reasonably long for dictation purposes here" });
		await tick();
		snapshot("promptSent", true);
		await sleep(200);
		snapshot("dotsTick", false);
		deliver({ Reply: prose(700), Attribution: "Source: example.com" });
		await tick();
		snapshot("replyLanded", true);
		// An async finish for an earlier turn lands while a second prompt is
		// pending: it joins the transcript without settling the second turn.
		__dictation.options.onReadable.call({ read: () => "second prompt here now please ok" });
		await tick();
		snapshot("secondPromptSent", true);
		deliver({ Error: "Reminder set: milk tomorrow at 9 am." });
		await tick();
		snapshot("asyncError", true);
		deliver({ Reply: "second answer text here" });
		await tick();
		snapshot("secondReplyLanded", true);
	}
	else if (scenarioName === "settingsflow") {
		await loadHistory(HISTORIES.prose.slice(0, 4));
		const font = Number(fontIndex);
		deliver({ Settings: JSON.stringify({ font }) });
		await tick();
		snapshot("settingsSame", false);
		deliver({ Settings: JSON.stringify({ font: (font + 1) % 4 }) });
		await tick();
		snapshot("settingsFontChange", true);
		deliver({ Settings: JSON.stringify({ font: (font + 1) % 4, background: "#101010" }) });
		await tick();
		snapshot("settingsThemeChange", true);
		deliver({ Settings: JSON.stringify({ font: (font + 1) % 4, background: "#101010", configOpen: true }) });
		await tick();
		snapshot("settingsConfigOpenOnly", false);
	}
	else if (scenarioName === "loading") {
		await sleep(350);
		snapshot("loadingTicks", false);
	}
	else if (scenarioName === "abuse") {
		const evil = [
			{ i: 100000000, n: 2, role: "assistant", text: "x".repeat(5000) },
			{ i: 1.5, n: 2, role: "user", text: "fractional index" },
			{ i: -1, n: 2, role: "user", text: "negative index" },
			{ i: 0, n: 999999, role: "user", text: "huge total" },
			{ i: 0, n: 2, role: "user", text: "legit one " + "z".repeat(5000) },
			{ i: 1, n: 2, role: "assistant", text: "legit two", attribution: "a".repeat(5000) },
		];
		for (const item of evil) { deliver({ HistoryItem: JSON.stringify(item) }); await tick(); }
		deliver({ HistoryDone: "1" });
		await tick();
		snapshot("abuseDone", true);
		deliver({
			Action: JSON.stringify({
				id: "ask-evil", title: "T".repeat(5000), selected: 0,
				options: [{ key: "k", label: "L".repeat(5000) }, { key: "k2", label: "short" }],
			}),
		});
		await tick();
		snapshot("abuseDialog", true);
	}

	await writeFile(outPath, JSON.stringify({
		platform: platformName, font: fontIndex, scenario: scenarioName, steps,
	}));
	console.log(`${scenarioName}/${platformName}/font${fontIndex}: ${steps.length} steps`);
	// The app's timers stay armed by design; the capture is complete.
	process.exit(0);
}

/* ------------------------------------------------------------------ */

const args = process.argv.slice(2);
if (args[0] === "--run-one")
	await childMain(args[1], args[2], args[3], args[4]);
else if (args[0] === "--record")
	await recordMode(args[1]);
else if (args[0] === "--compare")
	await compareMode(args[1]);
else
	await checkMode();
