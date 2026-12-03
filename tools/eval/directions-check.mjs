#!/usr/bin/env node
/**
 * Alpha walking/driving evaluation.
 *
 * Runs the production resolver, router, extractor and directions tool with
 * live Clef/Clairic, then asks the live OSRM provider for a walking or driving
 * route. Follow-up cases seed the place fact that `nearby` stores and pass the
 * previous exchange to the resolver, so "what about driving" is exercised as a
 * real context follow-up rather than a standalone prompt.
 *
 * The route provider is keyless and experimental. A live OSRM failure is
 * accepted unless --require-live is set.
 *
 * Usage:
 *   npm run eval:directions
 *   npm run eval:directions -- --offline
 *   npm run eval:directions -- --only=d-starbucks-drive,d-followup-drive
 *   npm run eval:directions -- --dry
 *   npm run eval:directions -- --strict
 *   npm run eval:directions -- --config=<path>
 */

import path from 'node:path';
import dns from 'node:dns';
import net from 'node:net';
import { createRequire } from 'node:module';
import { loadCredentials, ensureOutDir, OUT_DIR, die } from './config.mjs';
import { writeJsonReport } from './reports.mjs';
import { DIRECTIONS } from './cases.mjs';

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
const route = require('../../src/pkjs/agent/route.js');
const history = require('../../src/pkjs/agent/history.js');
const location = require('../../src/pkjs/location.js');
const settings = require('../../src/pkjs/agent/settings.js');

location.request = function(callback) {
    callback(null, { lat: EVAL_LAT, lon: EVAL_LON });
};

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

async function routeRequest(prompt, recent) {
    const resolved = await run(callback => resolver.resolve(prompt, recent || [], callback));
    if (resolved.err) {
        return { error: resolved.err.message || String(resolved.err) };
    }
    const resolution = resolved.value || {};
    const ctx = contextFor(prompt, resolution);
    let decision = resolution.decision;
    if (!decision) {
        const state = engine.buildTurnState(ctx.resolvedPrompt, ctx.relevantContext, ctx);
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
    if (item.expectQueryEmpty && row.args && row.args.query) {
        failures.push('query=' + row.args.query);
    }
    if (item.expectTravel && row.travelMode !== item.expectTravel) {
        failures.push('travel=' + (row.travelMode || '-'));
    }
    if (item.expectRefusal && row.tool === 'directions' && !row.refusal) {
        failures.push('no refusal');
    }
    if (item.expectAddress && row.reply && !row.refusal && !row.unavailable &&
        !row.reply.includes(' @ ')) {
        failures.push('address missing');
    }
    if (item.expectAttribution && row.reply && !row.refusal && !row.unavailable &&
        !row.attribution) {
        failures.push('attribution missing');
    }
    if (item.expectTravel === 'walking' && row.reply && !row.refusal && !row.unavailable &&
        !/\bwalk\./.test(row.reply)) {
        failures.push('walk label missing');
    }
    if (item.expectTravel === 'driving' && row.reply && !row.refusal && !row.unavailable &&
        !/\bdrive\./.test(row.reply)) {
        failures.push('drive label missing');
    }
    if (REQUIRE_LIVE && !OFFLINE && item.expectTool === 'directions' &&
        !row.refusal && !row.unavailable) {
        if (!row.live) {
            failures.push('live call missing');
        } else if (row.liveError) {
            failures.push('live failed: ' + row.liveError);
        }
    }
    return failures;
}

const probes = selected(DIRECTIONS);
if (!probes.length) {
    die('no matching directions cases: ' + ONLY);
}

console.log('credentials: ' + source);
console.log('chat model (not called by this probe): ' + creds.model);
console.log('location fixture: ' + EVAL_LAT + ', ' + EVAL_LON);
console.log('cases: ' + probes.map(item => item.id).join(', '));
console.log('live route calls: ' + (OFFLINE ? 'off' : 'on'));
console.log('');

if (DRY) {
    for (const item of probes) {
        console.log(item.id + '  "' + item.prompt + '"');
        console.log('    enabled=' + (item.enabled === false ? 'no' : 'yes') +
            ' expect=' + (item.expect || '-'));
    }
    process.exit(0);
}

const rows = [];
let failures = 0;

for (const item of probes) {
    setSettings(item.enabled !== false, item.units);
    history.clearPlaceFact();
    if (item.seedPlace) {
        history.setPlaceFact(item.seedPlace);
    }
    const started = performance.now();
    const routed = await routeRequest(item.prompt, item.recent);
    const row = {
        id: item.id,
        prompt: item.prompt,
        expect: item.expect || '',
        enabled: item.enabled !== false,
        available: !!tools.get('directions'),
        tool: null,
        kind: null,
        needsSynthesis: null,
        args: null,
        travelMode: null,
        clarification: false,
        refusal: false,
        unavailable: false,
        liveError: null,
        live: false,
        reply: '',
        attribution: '',
        data: null,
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

        if (row.tool === 'directions') {
            const tool = tools.get('directions');
            if (!tool) {
                row.error = 'directions tool unavailable despite enabled case';
            } else {
                const extracted = await run(callback =>
                    extract.run(tool, extractionState(decision, ctx), callback));
                if (extracted.err) {
                    row.error = extracted.err.message || String(extracted.err);
                } else {
                    const value = extracted.value || {};
                    row.args = value.args || {};
                    row.travelMode = row.args.travel_mode || 'walking';
                    if (value.issues && value.issues.length) {
                        row.clarification = true;
                        row.reply = templates.clarification(tool, value.issues);
                    } else if (!OFFLINE || row.args.scope === 'named_place') {
                        row.live = !OFFLINE;
                        const result = await runTool(callback =>
                            tools.execute('directions', row.args, ctx, callback));
                        if (!result || !result.ok) {
                            row.liveError = (result && result.error) || 'directions tool failed';
                            row.reply = row.liveError;
                            if (row.liveError === route.UNAVAILABLE) {
                                row.unavailable = true;
                            } else if (/can only give directions|don't know which place/i.test(row.liveError)) {
                                row.refusal = true;
                            }
                        } else {
                            row.data = result.data;
                            row.travelMode = result.data.travel_mode;
                            var rendered = templates.forTool('directions', row.args, result, ctx);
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
        (row.attribution ? ' (' + row.attribution + ')' : '')).replace(/\s+/g, ' ').slice(0, 96);
    console.log(flag + ' ' + row.id);
    console.log('     prompt: ' + row.prompt);
    console.log('     available=' + (row.available ? 'yes' : 'no') +
        ' tool=' + (row.tool || '-') +
        ' travel=' + (row.travelMode || '-') +
        ' query=' + ((row.args && row.args.query) || '-') +
        ' live=' + (row.live ? (row.unavailable ? 'unavailable' : row.refusal ? 'refused' : 'ok') : 'off') +
        ' ' + row.ms + 'ms');
    console.log('     reply: ' + reply);
    if (row.failures.length) {
        console.log('     FAIL: ' + row.failures.join(', '));
    }
}

console.log('');
console.log(failures + '/' + rows.length + ' case(s) failed.');

ensureOutDir();
const outputPath = path.join(OUT_DIR, 'directions-report.json');
writeJsonReport(outputPath, {
    generatedAt: new Date().toISOString(),
    family: 'directions',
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
