#!/usr/bin/env node
/**
 * Alpha nearby-places evaluation.
 *
 * Runs the production resolver, router, extractor and nearby tool with live
 * Clef/Clairic. The NEARBY_ALPHA setting and UNIT_PREFERENCE are switched per
 * case so the report covers both the opt-in gate and the distance units. The
 * request kind (nearby/named_place/opening_hours/directions) is extracted by
 * Clairic; the tool never matches natural-language words itself.
 *
 * Cases that should reach `nearby` also call the live Google endpoint. Because
 * the endpoint is intentionally unlicensed and may be throttled at any time,
 * "Locations are unavailable right now." is a valid live outcome; only routing
 * and extraction failures fail by default. Use --require-live to make an
 * unavailable result a failure too.
 *
 * Usage:
 *   npm run eval:nearby
 *   npm run eval:nearby -- --offline
 *   npm run eval:nearby -- --only=n-coffee,n-named-area
 *   npm run eval:nearby -- --dry
 *   npm run eval:nearby -- --strict
 *   npm run eval:nearby -- --config=<path>
 */

import path from 'node:path';
import dns from 'node:dns';
import net from 'node:net';
import { createRequire } from 'node:module';
import { loadCredentials, ensureOutDir, OUT_DIR, die } from './config.mjs';
import { writeJsonReport } from './reports.mjs';
import { NEARBY } from './cases.mjs';

dns.setDefaultResultOrder('ipv4first');
if (typeof net.setDefaultAutoSelectFamily === 'function') {
    net.setDefaultAutoSelectFamily(false);
}

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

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
const OFFLINE = argv.includes('--offline');
const STRICT = argv.includes('--strict');
const REQUIRE_LIVE = argv.includes('--require-live');
const { creds, source } = loadCredentials(argValue('config', null));

const EVAL_LAT = 25.0330;
const EVAL_LON = 121.5654;

const clay = {
    CF_ACCOUNT_ID: creds.cloudflareAccountId,
    CF_API_TOKEN: creds.cloudflareToken,
    CF_PAID_PLAN: creds.paid,
    CF_MODEL: creds.model,
    BRAVE_API_KEY: creds.braveKey,
    NEARBY_ALPHA: true,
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

function setSettings(enabled, units) {
    clay.NEARBY_ALPHA = !!enabled;
    clay.UNIT_PREFERENCE = units || '';
    store.set('clay-settings', JSON.stringify(clay));
}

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
    getAllResponseHeaders() {
        return '';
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

const resolver = require('../../src/pkjs/agent/resolver.js');
const router = require('../../src/pkjs/agent/router.js');
const engine = require('../../src/pkjs/agent/engine.js');
const tools = require('../../src/pkjs/agent/tools/index.js');
const extract = require('../../src/pkjs/agent/extract.js');
const templates = require('../../src/pkjs/agent/templates.js');
const places = require('../../src/pkjs/agent/tools/places.js');
const location = require('../../src/pkjs/location.js');
const settings = require('../../src/pkjs/agent/settings.js');

let fixture = { lat: EVAL_LAT, lon: EVAL_LON };
location.request = function(callback) {
    callback(null, fixture);
};

function setFixture(next) {
    fixture = next || { lat: EVAL_LAT, lon: EVAL_LON };
    store.set('oldLat', String(fixture.lat));
    store.set('oldLon', String(fixture.lon));
    store.set('oldLocationAt', String(Date.now()));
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

function runTool(fn) {
    return new Promise(resolve => fn(result => resolve(result)));
}

function contextFor(prompt, resolution) {
    return {
        units: settings.getUnits(),
        language: settings.getLanguage(),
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
    if (!decision) {
        const state = engine.buildTurnState(ctx.resolvedPrompt, '', ctx);
        const routed = await run(callback => router.decide(state, tools.criteria(), callback));
        if (routed.err) {
            return { error: routed.err.message || String(routed.err), resolution, ctx };
        }
        decision = routed.value;
    }
    return { resolution, ctx, decision };
}

function extractionState(decision, ctx) {
    return decision && decision.usesPrior
        ? engine.buildTurnState(ctx.resolvedPrompt, ctx.relevantContext, ctx)
        : engine.buildTurnState(ctx.resolvedPrompt, '', ctx);
}

function check(item, row) {
    const failures = [];
    if (item.expectTool && row.tool !== item.expectTool) {
        failures.push('tool=' + (row.tool || '-'));
    }
    if (item.expectNotTool && row.tool === item.expectNotTool) {
        failures.push('tool=' + row.tool);
    }
    if (item.expectQuery && row.args && row.args.query !== item.expectQuery) {
        failures.push('query=' + ((row.args && row.args.query) || '-'));
    }
    if (item.expectMode && (!row.args || row.args.mode !== item.expectMode)) {
        failures.push('mode=' + ((row.args && row.args.mode) || '-'));
    }
    if (item.expectClarification && !row.clarification) {
        failures.push('no clarification');
    }
    if (item.expectOff && !row.off) {
        failures.push('off message missing');
    }
    if (item.expectCity && row.reply && !/^You're in /i.test(row.reply)) {
        failures.push('city fallback missing');
    }
    if (item.expectRefusal && !row.refusal && row.tool === 'location') {
        failures.push('nearby answered an unsupported request');
    }
    if (item.expectAttribution && row.reply && !row.unavailable && !row.clarification &&
        !row.off && !row.attribution) {
        failures.push('attribution missing');
    }
    if (item.expectAddress && row.reply && !row.unavailable && !row.clarification &&
        !row.off && !row.reply.includes(' @ ')) {
        failures.push('address missing');
    }
    if (item.expectUnit === 'imperial' && row.tool === 'location' && row.reply &&
        !row.off && !/\b(?:ft|mi)\b/.test(row.reply)) {
        failures.push('imperial distance missing');
    }
    if (item.expectUnit === 'imperial' && row.reply && !row.off && /\b(?:m|km)\b/.test(row.reply)) {
        failures.push('metric distance leaked');
    }
    if (row.tool === 'location' && row.live && !row.unavailable && !row.refusal &&
        !row.clarification && !row.off && row.places) {
        const distances = row.places.map(place => place.meters).filter(m => typeof m === 'number');
        const sorted = distances.slice().sort((a, b) => a - b);
        if (JSON.stringify(distances) !== JSON.stringify(sorted)) {
            failures.push('places not sorted by distance');
        }
    }
    if (item.expectTool === 'location' && row.live && !row.unavailable &&
        !row.refusal && !row.clarification && !row.off &&
        (!row.args || row.args.mode !== 'current')) {
        if (!row.places || row.places.length === 0) {
            failures.push('live result had no places');
        }
    }
    if (REQUIRE_LIVE && !OFFLINE && item.expectTool === 'location' &&
        !row.unavailable && !row.refusal && !row.clarification && !row.off) {
        if (!row.live) {
            failures.push('live call missing');
        } else if (row.liveError) {
            failures.push('live failed: ' + row.liveError);
        }
    }
    return failures;
}

const probes = selected(NEARBY);
if (!probes.length) {
    die('no matching nearby cases: ' + ONLY);
}

console.log('credentials: ' + source);
console.log('chat model (not called by this probe): ' + creds.model);
console.log('location fixture: ' + EVAL_LAT + ', ' + EVAL_LON);
console.log('cases: ' + probes.map(item => item.id).join(', '));
console.log('live Google calls: ' + (OFFLINE ? 'off' : 'on'));
console.log('');

if (DRY) {
    for (const item of probes) {
        console.log(item.id + '  "' + item.prompt + '"');
        console.log('    enabled=' + (item.enabled === false ? 'no' : 'yes') +
            ' units=' + (item.units || 'default') +
            ' expect=' + (item.expect || '-'));
    }
    process.exit(0);
}

const rows = [];
let failures = 0;

for (const item of probes) {
    setSettings(item.enabled !== false, item.units);
    setFixture(item.location);
    const started = performance.now();
    const routed = await route(item.prompt);
    const row = {
        id: item.id,
        prompt: item.prompt,
        expect: item.expect || '',
        enabled: item.enabled !== false,
        units: item.units || null,
        available: !!tools.get('location'),
        tool: null,
        kind: null,
        needsSynthesis: null,
        args: null,
        clarification: false,
        reply: '',
        attribution: '',
        places: null,
        place: null,
        unavailable: false,
        off: false,
        refusal: false,
        liveError: null,
        live: false,
        error: null,
        failures: [],
        ms: 0,
    };

    if (routed.error) {
        row.error = routed.error;
    } else {
        const decision = routed.decision || {};
        const ctx = routed.ctx;
        row.tool = decision.tool || null;
        row.kind = decision.kind || null;
        row.needsSynthesis = typeof decision.needsSynthesis === 'boolean' ? decision.needsSynthesis : null;

        if (row.tool === 'location') {
            const tool = tools.get('location');
            if (!tool) {
                row.error = 'location tool unavailable despite enabled case';
            } else {
                const extracted = await run(callback =>
                    extract.run(tool, extractionState(decision, ctx), callback));
                if (extracted.err) {
                    row.error = extracted.err.message || String(extracted.err);
                } else {
                    const value = extracted.value || {};
                    row.args = value.args || {};
                    if (value.issues && value.issues.length) {
                        row.clarification = true;
                        row.reply = templates.clarification(tool, value.issues);
                    } else if (!OFFLINE || item.expectRefusal || item.expectClarification || item.expectOff) {
                        // Refusals and vague-query clarifications are local
                        // guards, so they are safe to exercise without the
                        // network. A normal search is skipped with --offline.
                        row.live = !OFFLINE;
                        const result = await runTool(callback =>
                            tools.execute('location', row.args, ctx, callback));
                        if (!result || !result.ok) {
                            row.liveError = (result && result.error) || 'location tool failed';
                            row.reply = row.liveError;
                            if (row.liveError === places.UNAVAILABLE) {
                                row.unavailable = true;
                            } else if (row.liveError === places.OFF_MESSAGE) {
                                row.off = true;
                            } else if (/can only look near you|can only find nearby places/i.test(row.liveError)) {
                                row.refusal = true;
                            } else if (/look for nearby|search for/i.test(row.liveError)) {
                                row.clarification = true;
                            }
                        } else {
                            row.places = (result.data && result.data.places) || [];
                            row.place = (result.data && result.data.place) || null;
                            var rendered = templates.forTool('location', row.args, result, ctx);
                            row.reply = rendered.text;
                            row.attribution = rendered.attribution || '';
                        }
                    }
                }
            }
        } else if (row.tool === 'weather') {
            row.reply = '(routed to weather; weather-check covers the result)';
        } else {
            row.reply = '(routed to ' + (row.tool || row.kind || 'chat') + ')';
        }
    }

    row.ms = Math.round(performance.now() - started);
    row.failures = check(item, row);
    if (row.failures.length) {
        failures++;
    }
    rows.push(row);

    const flag = row.failures.length ? 'FAIL' : 'ok  ';
    const reply = ((row.reply || row.error || '') +
        (row.attribution ? ' (' + row.attribution + ')' : '')).replace(/\s+/g, ' ').slice(0, 88);
    console.log(flag + ' ' + row.id);
    console.log('     prompt: ' + row.prompt);
    console.log('     available=' + (row.available ? 'yes' : 'no') +
        ' tool=' + (row.tool || '-') +
        ' query=' + ((row.args && row.args.query) || '-') +
        ' live=' + (row.live ? (row.off ? 'off' : row.unavailable ? 'unavailable' : row.refusal ? 'refused' : row.clarification ? 'clarify' : 'ok') : 'off') +
        ' ' + row.ms + 'ms');
    console.log('     reply: ' + reply);
    if (row.failures.length) {
        console.log('     FAIL: ' + row.failures.join(', '));
    }
}

console.log('');
console.log(failures + '/' + rows.length + ' case(s) failed.');

ensureOutDir();
const outputPath = path.join(OUT_DIR, 'nearby-report.json');
writeJsonReport(outputPath, {
    generatedAt: new Date().toISOString(),
    family: 'nearby',
    credentials: source,
    chatModel: creds.model,
    location: { lat: EVAL_LAT, lon: EVAL_LON },
    live: !OFFLINE,
    cases: rows,
    failures: failures,
});
console.log('report: ' + outputPath);

if (STRICT && failures) {
    process.exit(1);
}
