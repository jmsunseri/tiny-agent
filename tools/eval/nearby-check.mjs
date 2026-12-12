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
import { argValue, clayFromCreds, installEvalRuntime, makeSelected, run } from './harness.mjs';
import { writeJsonReport } from './reports.mjs';
import { NEARBY } from './cases.mjs';

dns.setDefaultResultOrder('ipv4first');
if (typeof net.setDefaultAutoSelectFamily === 'function') {
    net.setDefaultAutoSelectFamily(false);
}

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);



const ONLY = argValue('only', null);
const DRY = argv.includes('--dry');
const OFFLINE = argv.includes('--offline');
const STRICT = argv.includes('--strict');
const REQUIRE_LIVE = argv.includes('--require-live');
const { creds, source } = loadCredentials(argValue('config', null));

const EVAL_LAT = 25.0330;
const EVAL_LON = 121.5654;

const clay = clayFromCreds(creds, { NEARBY_ALPHA: true });
const store = installEvalRuntime({
    clay,
    persistent: true,
    quiet: true,
    seed: {
        oldLat: String(EVAL_LAT),
        oldLon: String(EVAL_LON),
        oldLocationAt: String(Date.now()),
    },
});

function setSettings(enabled, units) {
    clay.NEARBY_ALPHA = !!enabled;
    clay.UNIT_PREFERENCE = units || '';
    store.set('clay-settings', JSON.stringify(clay));
}

const resolver = require('../../src/pkjs/agent/resolver.js');
const router = require('../../src/pkjs/agent/router.js');
const engine = require('../../src/pkjs/agent/engine.js');
const tools = require('../../src/pkjs/agent/tools/index.js');
const extract = require('../../src/pkjs/agent/extract.js');
const templates = require('../../src/pkjs/agent/templates.js');
const places = require('../../src/pkjs/agent/tools/places.js');
const history = require('../../src/pkjs/agent/history.js');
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

const selected = makeSelected(ONLY);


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
    if (item.expectCity && row.reply && !row.unavailable && !row.off &&
        !row.clarification && !/^You're in /i.test(row.reply)) {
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
    // An hours case must reach the hours path and answer with real place data.
    // A live provider miss is tolerated the way it is for every other nearby
    // case; a refusal, a clarification or a reply with no time in it is not.
    if (item.expectHours && row.tool === 'location') {
        if (row.refusal) {
            failures.push('hours request refused');
        }
        if (row.clarification) {
            failures.push('hours request clarified');
        }
        if (row.live && !row.unavailable && !row.refusal && !row.clarification && !row.off) {
            if (!row.place) {
                failures.push('no place returned');
            } else if (!row.place.hours) {
                failures.push('no hours on the place');
            } else {
                // The template prints the payload's own status line or today's
                // ranges, so the reply must carry that exact string. Comparing
                // against the data keeps this language-neutral and fails when
                // the reply loses the hours the tool returned.
                const shown = row.place.hours.status || row.place.hours.today;
                if (!shown) {
                    failures.push('hours block is empty');
                } else if (!String(row.reply || '').includes(shown)) {
                    failures.push('reply drops the hours "' + shown + '"');
                }
            }
        }
    }
    if (item.expectUnit === 'imperial' && row.tool === 'location' && row.reply &&
        !row.off && !row.unavailable && !/\b(?:ft|mi)\b/.test(row.reply)) {
        failures.push('imperial distance missing');
    }
    if (item.expectUnit === 'imperial' && row.reply && !row.off && !row.unavailable &&
        /\b(?:m|km)\b/.test(row.reply)) {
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
    // Only a list answer must carry places; current, opening_hours and address
    // return a single place (or coordinates) by design.
    if (item.expectTool === 'location' && row.live && !row.unavailable &&
        !row.refusal && !row.clarification && !row.off &&
        (((row.args && row.args.mode) || 'nearby') === 'nearby')) {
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
    // A follow-up case starts from a place the previous turn showed; the fact
    // is what the tool reads instead of searching again.
    if (item.seedPlace) {
        history.setPlaceFact(item.seedPlace);
    } else {
        history.clearPlaceFact();
    }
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
