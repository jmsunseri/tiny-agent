#!/usr/bin/env node
/**
 * Weather window evaluation.
 *
 * Runs the production resolver, router, extractor and weather tool with live
 * Clef and Clairic, then renders the deterministic reply. This is the check
 * for the day-selection path: current conditions must stay current, tomorrow
 * must use the Tomorrow row, and a named weekday must resolve to its row even
 * when that row is labelled "Tomorrow".
 *
 * Usage:
 *   npm run eval:weather
 *   npm run eval:weather -- --only=w-now-outside,w-paris-tomorrow
 *   npm run eval:weather -- --dry
 *   npm run eval:weather -- --strict
 *   npm run eval:weather -- --config=<path>
 */

import path from 'node:path';
import dns from 'node:dns';
import net from 'node:net';
import { createRequire } from 'node:module';
import { loadCredentials, ensureOutDir, OUT_DIR, die } from './config.mjs';
import { writeJsonReport } from './reports.mjs';
import { WEATHER } from './cases.mjs';

// The Open-Meteo geocoding host has an IPv6 route that can blackhole Node's
// fetch while curl succeeds over IPv4. Pin the harness to IPv4 so a named-place
// case does not fail with "Network request failed" on one machine.
dns.setDefaultResultOrder('ipv4first');
if (typeof net.setDefaultAutoSelectFamily === 'function') {
    net.setDefaultAutoSelectFamily(false);
}

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

// The production logger is chatty on purpose; keep the report output readable.
const rawLog = console.log;
console.log = function() {
    const first = String(arguments[0] || '');
    if (first.indexOf('[agent] ') === 0)
        return;
    rawLog.apply(console, arguments);
};

function argValue(name, fallback) {
    const prefix = '--' + name + '=';
    const found = argv.find(arg => arg.startsWith(prefix));
    return found ? found.slice(prefix.length) : fallback;
}

const ONLY = argValue('only', null);
const DRY = argv.includes('--dry');
const STRICT = argv.includes('--strict');
const { creds, source } = loadCredentials(argValue('config', null));

// The same position the end-to-end eval seeds, so "here" questions work
// without a phone. The exact coordinates only change the forecast values,
// never the day-selection logic.
const EVAL_LAT = 25.0330;
const EVAL_LON = 121.5654;

const clay = {
    CF_ACCOUNT_ID: creds.cloudflareAccountId,
    CF_API_TOKEN: creds.cloudflareToken,
    CF_PAID_PLAN: creds.paid,
    CF_MODEL: creds.model,
    BRAVE_API_KEY: creds.braveKey,
};

const store = new Map([
    ['clay-settings', JSON.stringify(clay)],
    ['oldLat', String(EVAL_LAT)],
    ['oldLon', String(EVAL_LON)],
    ['oldLocationAt', String(Date.now())],
]);
globalThis.localStorage = {
    getItem(key) {
        return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
        store.set(key, String(value));
    },
    removeItem(key) {
        store.delete(key);
    },
    clear() {
        store.clear();
    },
};

// http.js uses XMLHttpRequest; back it with fetch so the app code runs as-is.
globalThis.XMLHttpRequest = class {
    constructor() {
        this.headers = {};
        this.status = 0;
        this.responseText = '';
        this.timeout = 0;
    }
    open(method, url) {
        this.method = method;
        this.url = url;
    }
    setRequestHeader(name, value) {
        this.headers[name] = value;
    }
    send(body) {
        const controller = new AbortController();
        this.controller = controller;
        if (this.timeout) {
            this.timer = setTimeout(() => {
                controller.abort();
                if (this.ontimeout) this.ontimeout();
            }, this.timeout);
        }
        fetch(this.url, { method: this.method, headers: this.headers, body, signal: controller.signal })
            .then(async response => {
                this.status = response.status;
                this.responseText = await response.text();
                if (this.timer) clearTimeout(this.timer);
                if (this.onload) this.onload();
            })
            .catch(error => {
                if (this.timer) clearTimeout(this.timer);
                if (error.name === 'AbortError') {
                    if (this.ontimeout) this.ontimeout();
                } else if (this.onerror) {
                    this.onerror();
                }
            });
    }
    abort() {
        if (this.controller) this.controller.abort();
    }
};

globalThis.Pebble = {
    listeners: {},
    sent: [],
    addEventListener() {},
    sendAppMessage() {},
    showSimpleNotificationOnPebble() {},
    getActiveWatchInfo() {
        return { platform: 'emery', model: 'emery', language: 'en-US' };
    },
};

const cloudflare = require('../../src/pkjs/agent/cloudflare.js');
const resolver = require('../../src/pkjs/agent/resolver.js');
const router = require('../../src/pkjs/agent/router.js');
const engine = require('../../src/pkjs/agent/engine.js');
const tools = require('../../src/pkjs/agent/tools/index.js');
const extract = require('../../src/pkjs/agent/extract.js');
const templates = require('../../src/pkjs/agent/templates.js');
const weather = require('../../src/pkjs/agent/tools/weather.js');
const location = require('../../src/pkjs/location.js');
const settings = require('../../src/pkjs/agent/settings.js');

// Use the fixture position directly so the result never depends on the cache
// expiring during a long run.
location.request = function(callback) {
    callback(null, { lat: EVAL_LAT, lon: EVAL_LON });
};

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function promptFor(item) {
    if (typeof item.weekdayOffset !== 'number') {
        return item.prompt;
    }
    const date = new Date();
    date.setDate(date.getDate() + item.weekdayOffset);
    return item.prompt.replace('{weekday}', DAY_NAMES[date.getDay()]);
}

function selected(list) {
    if (!ONLY)
        return list;
    const ids = ONLY.split(',');
    return list.filter(item => ids.indexOf(item.id) !== -1);
}

function run(fn) {
    return new Promise(resolve => fn((err, value) => resolve({ err, value })));
}

// tools.execute uses the single-argument (result) callback shape, unlike the
// Cloudflare calls that use (err, value).
function runTool(fn) {
    return new Promise(resolve => fn(result => resolve(result)));
}

function compactAnswer(answer) {
    if (!answer) {
        return null;
    }
    const out = {};
    for (const key of ['value', 'choice', 'noul', 'probabilities', 'confidence', 'p_null', 'span', 'grounding_method']) {
        if (Object.prototype.hasOwnProperty.call(answer, key)) {
            out[key] = answer[key];
        }
    }
    return out;
}

function compactAnswers(answers) {
    const out = {};
    for (const key of Object.keys(answers || {})) {
        out[key] = compactAnswer(answers[key]);
    }
    return out;
}

const stats = { clef: 0, clairic: 0, ms: 0, preflightSeen: false, traces: [] };
const baseClef = cloudflare.clef;
const baseClairic = cloudflare.clairic;

function resetStats() {
    stats.clef = 0;
    stats.clairic = 0;
    stats.ms = 0;
    stats.preflightSeen = false;
    stats.traces = [];
}

function clefStage(questions) {
    if (questions && questions.answer_source) {
        return 'controller';
    }
    if (questions && questions.needs_resolution) {
        if (stats.preflightSeen) {
            return 'router';
        }
        stats.preflightSeen = true;
        return 'preflight';
    }
    if (questions && questions.tool) {
        return 'router';
    }
    return 'clef';
}

function clairicStage(fields) {
    if (fields && fields.window) {
        return 'resolver';
    }
    if (fields && fields.location) {
        return 'weather-extract';
    }
    return 'extract';
}

cloudflare.clef = function(state, questions, callback) {
    const started = performance.now();
    const stage = clefStage(questions);
    stats.clef++;
    baseClef(state, questions, function(err, result) {
        const ms = performance.now() - started;
        stats.ms += ms;
        stats.traces.push({
            kind: 'clef',
            stage: stage,
            ms: Math.round(ms),
            state: state,
            answers: compactAnswers(result && result.answers),
            error: err ? (err.message || String(err)) : null,
        });
        callback(err, result);
    });
};

cloudflare.clairic = function(state, fields, referenceDate, callback) {
    const started = performance.now();
    const stage = clairicStage(fields);
    stats.clairic++;
    baseClairic(state, fields, referenceDate, function(err, result) {
        const ms = performance.now() - started;
        stats.ms += ms;
        stats.traces.push({
            kind: 'clairic',
            stage: stage,
            ms: Math.round(ms),
            state: state,
            fields: fields ? Object.keys(fields) : [],
            answers: compactAnswers(result && result.answers),
            error: err ? (err.message || String(err)) : null,
        });
        callback(err, result);
    });
};

function contextFor(prompt, resolution) {
    return {
        units: settings.getUnits(),
        prompt: prompt,
        resolvedPrompt: resolution.prompt || prompt,
        relevantContext: resolution.context || '',
        timeWindow: resolution.window || null,
        resolvedFacts: resolution.needed ? resolution : null,
        locationError: null,
        polar: false,
    };
}

async function route(prompt) {
    const resolved = await run(callback => resolver.resolve(prompt, [], callback));
    if (resolved.err) {
        return { error: resolved.err.message || String(resolved.err) };
    }
    const resolution = resolved.value || {};
    const ctx = contextFor(prompt, resolution);
    let decision = resolution.decision;
    if (!decision && resolution.needed) {
        const state = engine.buildTurnState(ctx.resolvedPrompt, ctx.relevantContext, ctx);
        const routed = await run(callback => router.decide(state, tools.criteria(), callback));
        if (routed.err) {
            return { error: routed.err.message || String(routed.err), resolution, ctx };
        }
        decision = routed.value;
    }
    // Mirror engine.proceed/applyDecision: the resolution signal is used when
    // there is one, and a true routing decision also wins.
    ctx.polar = resolution.needed ? !!resolution.polar : !!(decision && decision.polar);
    if (decision && decision.polar) {
        ctx.polar = true;
    }
    return { resolution, ctx, decision };
}

function extractStateFor(decision, ctx) {
    return decision.usesPrior
        ? engine.buildTurnState(ctx.resolvedPrompt, ctx.relevantContext, ctx)
        : engine.buildTurnState(ctx.resolvedPrompt, '', ctx);
}

function check(item, row) {
    const failures = [];
    if (item.expectTool && row.tool !== item.expectTool) {
        failures.push('tool=' + (row.tool || '-'));
    }
    if (item.expectMode && row.mode !== item.expectMode) {
        failures.push('mode=' + (row.mode || '-'));
    }
    if (typeof item.expectIndex === 'number' && row.index !== item.expectIndex) {
        failures.push('index=' + (row.index == null ? '-' : row.index));
    }
    if (item.expectLocation &&
        String(row.location || '').toLowerCase() !== item.expectLocation.toLowerCase()) {
        failures.push('location=' + (row.location || '-'));
    }
    if (typeof item.expectSynthesis === 'boolean' &&
        row.needsSynthesis !== item.expectSynthesis) {
        failures.push('needsSynthesis=' + row.needsSynthesis);
    }
    if (typeof item.expectPolar === 'boolean' && row.polar !== item.expectPolar) {
        failures.push('polar=' + row.polar);
    }
    if (item.expectNoTomorrow && /tomorrow/i.test(row.reply || '')) {
        failures.push('reply mentions tomorrow');
    }
    // Every weather result should carry a rain chance. A non-zero chance must
    // be stated, and a yes/no rain question must state it even when it is 0.
    if (row.tool === 'weather' && row.mode && typeof row.rainChance !== 'number') {
        failures.push('rainChance missing');
    }
    const rainExpected = row.maxRainChance > 0 || item.expectRainMention;
    if (row.tool === 'weather' && row.mode && rainExpected && !/%/.test(row.reply || '')) {
        failures.push('reply omits rain chance');
    }
    return failures;
}

const probes = selected(WEATHER);
if (!probes.length) {
    die('no matching weather cases: ' + ONLY);
}

console.log('credentials: ' + source);
console.log('chat model (not called by this probe): ' + creds.model);
console.log('location fixture: ' + EVAL_LAT + ', ' + EVAL_LON);
console.log('cases: ' + probes.map(item => item.id).join(', '));
console.log('');

if (DRY) {
    for (const item of probes) {
        const prompt = promptFor(item);
        console.log(item.id + '  "' + prompt + '"');
        if (item.expect) {
            console.log('    expect: ' + item.expect);
        }
    }
    process.exit(0);
}

const rows = [];
let failures = 0;

for (const item of probes) {
    const prompt = promptFor(item);
    resetStats();
    const started = performance.now();
    const routed = await route(prompt);
    const row = {
        id: item.id,
        prompt: prompt,
        expect: item.expect || '',
        tool: null,
        kind: null,
        polar: false,
        needsSynthesis: null,
        window: null,
        resolvedPrompt: prompt,
        extracted: null,
        when: null,
        mode: null,
        index: null,
        selected: '',
        location: null,
        rainChance: null,
        rainAmount: null,
        maxRainChance: null,
        synthesisPayload: null,
        production: null,
        reply: '',
        clef: 0,
        clairic: 0,
        ms: 0,
        traces: [],
        error: null,
    };

    if (routed.error) {
        row.error = routed.error;
    } else {
        const decision = routed.decision || {};
        const ctx = routed.ctx;
        const resolution = routed.resolution || {};
        row.tool = decision.tool || null;
        row.kind = decision.kind || null;
        row.polar = !!ctx.polar;
        row.needsSynthesis = typeof decision.needsSynthesis === 'boolean' ? decision.needsSynthesis : null;
        row.window = resolution.window ? { kind: resolution.window.kind, label: resolution.window.label } : null;
        row.resolvedPrompt = ctx.resolvedPrompt;
        row.production = row.needsSynthesis ? 'synthesis' : 'template';

        if (row.tool === 'weather') {
            const extracted = await run(callback =>
                extract.run(weather.weather, extractStateFor(decision, ctx), callback));
            if (extracted.err) {
                row.error = extracted.err.message || String(extracted.err);
            } else {
                const args = (extracted.value && extracted.value.args) || {};
                row.extracted = args;
                row.when = weather.whenFor(ctx, args.when);
                const result = await runTool(callback => tools.execute('weather', args, ctx, callback));
                if (!result || !result.ok) {
                    row.error = (result && result.error) || 'weather tool failed';
                } else {
                    const data = result.data || {};
                    row.mode = data.mode || null;
                    row.index = typeof data.index === 'number' ? data.index : null;
                    row.location = data.location || null;
                    const day = data.days && data.days[row.index];
                    row.selected = day ? day.label : '';
                    row.rainChance = day && typeof day.rainChance === 'number' ? day.rainChance : null;
                    row.rainAmount = day && typeof day.rainAmount === 'number' ? day.rainAmount : null;
                    const chanceDays = data.mode === 'multi' ?
                        (data.days || []).slice(0, 3) : [day];
                    row.maxRainChance = chanceDays.reduce(function(max, item) {
                        return item && typeof item.rainChance === 'number' ?
                            Math.max(max, item.rainChance) : max;
                    }, 0);
                    row.reply = templates.forTool('weather', args, result, ctx).text;
                    if (row.needsSynthesis) {
                        row.synthesisPayload = weather.weather.synthesisData(result);
                    }
                }
            }
        } else {
            row.error = 'routed to ' + (row.tool || row.kind || 'chat');
        }
    }

    row.clef = stats.clef;
    row.clairic = stats.clairic;
    row.ms = Math.round(performance.now() - started);
    row.traces = stats.traces;
    row.failures = check(item, row);
    if (row.failures.length) {
        failures++;
    }
    rows.push(row);

    const flag = row.failures.length ? 'FAIL' : 'ok  ';
    const reply = (row.reply || row.error || '').replace(/\s+/g, ' ').slice(0, 72);
    console.log(flag + ' ' + row.id);
    console.log('     prompt: ' + row.prompt);
    console.log('     tool=' + (row.tool || '-') +
        ' polar=' + (row.polar ? 'yes' : 'no') +
        ' window=' + (row.window ? row.window.kind : '-') +
        ' when=' + (row.when || '-') +
        ' mode=' + (row.mode || '-') +
        ' index=' + (row.index == null ? '-' : row.index) +
        ' selected=' + (row.selected || '-') +
        ' rain=' + (row.rainChance == null ? '-' : row.rainChance + '%') +
        ' calls=' + row.clef + 'c/' + row.clairic + 'r' +
        ' ' + row.ms + 'ms');
    console.log('     reply: ' + reply);
    if (row.failures.length) {
        console.log('     FAIL: ' + row.failures.join(', '));
    }
}

console.log('');
console.log(failures + '/' + rows.length + ' case(s) failed.');

ensureOutDir();
const outputPath = path.join(OUT_DIR, 'weather-report.json');
writeJsonReport(outputPath, {
    generatedAt: new Date().toISOString(),
    credentials: source,
    chatModel: creds.model,
    location: { lat: EVAL_LAT, lon: EVAL_LON },
    cases: rows,
    failures: failures,
});
console.log('report: ' + outputPath);

if (STRICT && failures) {
    process.exit(1);
}
