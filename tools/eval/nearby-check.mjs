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
 * Writes docs/eval/results/nearby.json.
 *
 * Usage:
 *   npm run eval -- nearby
 *   npm run eval -- nearby --offline
 *   npm run eval -- nearby --only=n-coffee,n-named-area   # check only, writes nothing
 *   npm run eval -- nearby --dry
 *   npm run eval -- nearby --config=<path>
 *   npm run eval -- nearby --eval=<id>                    # write results/<id>.json
 */

import dns from 'node:dns';
import net from 'node:net';
import { createRequire } from 'node:module';
import { loadCredentials, die } from './config.mjs';
import { argValue, clayFromCreds, installEvalRuntime, makeSelected, run } from './harness.mjs';
import { NEARBY } from './cases.mjs';
import {
    beginCase, callWithRetry, errorCause, errorInfo, finishEval, secretsFrom,
    CLAIRIC_MODEL, CLEF_MODEL,
} from './result.mjs';

dns.setDefaultResultOrder('ipv4first');
if (typeof net.setDefaultAutoSelectFamily === 'function') {
    net.setDefaultAutoSelectFamily(false);
}

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

const EVAL_ID = argValue('eval', 'nearby');
const ONLY = argValue('only', null);
const DRY = argv.includes('--dry');
const OFFLINE = argv.includes('--offline');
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

const cloudflare = require('../../src/pkjs/agent/cloudflare.js');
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

// tools.execute uses the single-argument (result) callback shape, unlike the
// Cloudflare calls that use (err, value).
function runTool(fn) {
    return new Promise(resolve => fn(result => resolve(result)));
}

// The case being recorded right now. The model wrappers run inside the
// awaited flow, so exactly one case is active at a time.
let active = null;

const baseClef = cloudflare.clef;
const baseClairic = cloudflare.clairic;

function clefStage(questions) {
    if (questions && questions.answer_source) {
        return 'controller';
    }
    if (questions && questions.needs_resolution) {
        return active && active.chain.some(step => step.stage === 'clef' && step.label === 'preflight') ?
            'router' : 'preflight';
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
    return 'extract';
}

cloudflare.clef = function(state, questions, callback) {
    const started = performance.now();
    const label = clefStage(questions);
    callWithRetry(() => run(cb => baseClef(state, questions, cb))).then(outcome => {
        if (active) {
            active.step('clef', {
                label,
                in: { state, questions: Object.keys(questions || {}) },
                out: outcome.value ? { answers: outcome.value.answers } : null,
                ms: Math.round(performance.now() - started),
                error: errorInfo(outcome.err),
                attempts: outcome.attempts,
            });
        }
        callback(outcome.err, outcome.value);
    });
};

cloudflare.clairic = function(state, fields, referenceDate, callback) {
    const started = performance.now();
    const label = clairicStage(fields);
    callWithRetry(() => run(cb => baseClairic(state, fields, referenceDate, cb))).then(outcome => {
        if (active) {
            active.step('clairic', {
                label,
                in: { state, fields: Object.keys(fields || {}), referenceDate: referenceDate || null },
                out: outcome.value ? { answers: outcome.value.answers } : null,
                ms: Math.round(performance.now() - started),
                error: errorInfo(outcome.err),
                attempts: outcome.attempts,
            });
        }
        callback(outcome.err, outcome.value);
    });
};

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
    const resolverStarted = performance.now();
    const resolved = await run(callback => resolver.resolve(prompt, [], callback));
    if (resolved.err) {
        active.step('resolver', {
            in: { prompt, recent: [] },
            ms: Math.round(performance.now() - resolverStarted),
            error: errorInfo(resolved.err),
        });
        return { error: resolved.err };
    }
    const resolution = resolved.value || {};
    active.step('resolver', {
        in: { prompt, recent: [] },
        out: resolution,
        ms: Math.round(performance.now() - resolverStarted),
    });
    const ctx = contextFor(prompt, resolution);
    let decision = resolution.decision;
    let from = decision ? 'resolver' : null;
    if (!decision && resolution.needed) {
        const state = engine.buildTurnState(ctx.resolvedPrompt, ctx.relevantContext, ctx);
        const criteria = tools.criteria();
        const routerStarted = performance.now();
        const routed = await run(callback => router.decide(state, criteria, callback));
        active.step('router', {
            in: { state, tools: Object.keys(criteria) },
            out: routed.err ? null : routed.value,
            ms: Math.round(performance.now() - routerStarted),
            error: errorInfo(routed.err),
        });
        if (routed.err) {
            return { error: routed.err, resolution, ctx };
        }
        decision = routed.value;
        from = 'router';
    }
    if (!decision) {
        const state = engine.buildTurnState(ctx.resolvedPrompt, '', ctx);
        const criteria = tools.criteria();
        const routerStarted = performance.now();
        const routed = await run(callback => router.decide(state, criteria, callback));
        active.step('router', {
            in: { state, tools: Object.keys(criteria) },
            out: routed.err ? null : routed.value,
            ms: Math.round(performance.now() - routerStarted),
            error: errorInfo(routed.err),
        });
        if (routed.err) {
            return { error: routed.err, resolution, ctx };
        }
        decision = routed.value;
        from = 'router';
    }
    active.step('decision', {
        out: decision ? {
            tool: decision.tool || null,
            kind: decision.kind || null,
            reason: decision.reason || null,
            needsSynthesis: typeof decision.needsSynthesis === 'boolean' ? decision.needsSynthesis : null,
            usesPrior: !!decision.usesPrior,
            from,
        } : null,
    });
    return { resolution, ctx, decision, from };
}

function extractionState(decision, ctx) {
    return decision && decision.usesPrior
        ? engine.buildTurnState(ctx.resolvedPrompt, ctx.relevantContext, ctx)
        : engine.buildTurnState(ctx.resolvedPrompt, '', ctx);
}

// The plain-string form of a \bword\b test. \b is the edge of a run of
// [A-Za-z0-9_], so a word is a maximal run of those characters; when `next` is
// given it must be the character straight after that run.
function isWordChar(character) {
    return (character >= 'a' && character <= 'z') || (character >= 'A' && character <= 'Z') ||
        (character >= '0' && character <= '9') || character === '_';
}

function hasWord(text, words, next) {
    const value = String(text || '');
    let index = 0;
    while (index < value.length) {
        if (!isWordChar(value.charAt(index))) {
            index++;
            continue;
        }
        let end = index;
        while (end < value.length && isWordChar(value.charAt(end))) {
            end++;
        }
        if (words.indexOf(value.slice(index, end)) !== -1 &&
            (next === undefined || value.charAt(end) === next)) {
            return true;
        }
        index = end;
    }
    return false;
}

function isCityFallback(reply) {
    return String(reply || '').toLowerCase().startsWith('you\'re in ');
}

// How the tool's failure maps onto the outcomes this runner knows. The tool
// answers with fixed strings, so the classification reads those; an
// unclassified failure is a tool error, not an accepted outcome.
function classifyToolError(message) {
    const value = String(message || '');
    if (value === places.UNAVAILABLE) {
        return 'unavailable';
    }
    if (value === places.OFF_MESSAGE) {
        return 'off';
    }
    const lower = value.toLowerCase();
    if (lower.indexOf('can only look near you') !== -1 ||
        lower.indexOf('can only find nearby places') !== -1) {
        return 'refusal';
    }
    if (lower.indexOf('look for nearby') !== -1 || lower.indexOf('search for') !== -1) {
        return 'clarification';
    }
    return 'failed';
}

function runChecks(rec, item, row) {
    if (item.expectTool) {
        rec.check('expectTool', item.expectTool, row.tool, row.tool === item.expectTool);
    }
    if (item.expectNotTool) {
        rec.check('expectNotTool', item.expectNotTool, row.tool, row.tool !== item.expectNotTool);
    }
    if (item.expectQuery && row.args) {
        rec.check('expectQuery', item.expectQuery, row.args.query,
            row.args.query === item.expectQuery, 'extraction');
    }
    if (item.expectMode) {
        rec.check('expectMode', item.expectMode, row.args ? row.args.mode : null,
            !!(row.args && row.args.mode === item.expectMode));
    }
    if (item.expectClarification) {
        rec.check('expectClarification', true, row.clarification, !!row.clarification, 'extraction');
    }
    if (item.expectOff) {
        rec.check('expectOff', true, row.off, !!row.off, 'state');
    }
    // An hours case must reach the hours path and answer with real place data.
    // A live provider miss is tolerated the way it is for every other nearby
    // case; a refusal, a clarification or a reply with no time in it is not.
    if (item.expectHours && row.tool === 'location') {
        if (row.refusal) {
            rec.check('expectHours', 'not refused', 'refused', false, 'app');
        }
        if (row.clarification) {
            rec.check('expectHours', 'not clarified', 'clarified', false, 'extraction');
        }
        if (row.live && !row.unavailable && !row.refusal && !row.clarification && !row.off) {
            if (!row.place) {
                rec.check('expectHoursPlace', 'a place', null, false, 'app');
            } else if (!row.place.hours) {
                rec.check('expectHours', 'hours on the place', null, false, 'app');
            } else {
                // The template prints the payload's own status line and today's
                // ranges, so the reply must carry both exact strings: the status
                // line names only the next transition and loses the opening
                // time while the place is open. Comparing against the data keeps
                // this language-neutral and fails when the reply drops hours the
                // tool returned.
                const shown = [row.place.hours.status, row.place.hours.today]
                    .filter(Boolean);
                if (!shown.length) {
                    rec.check('expectHours', 'a non-empty hours block', '', false, 'app');
                } else {
                    for (const value of shown) {
                        rec.check('expectHoursInReply', value, row.reply,
                            String(row.reply || '').includes(value), 'output');
                    }
                }
            }
        }
    }
    if (item.expectCity && row.reply && !row.unavailable && !row.off && !row.clarification) {
        rec.check('expectCity', 'reply starts with "You\'re in "', row.reply,
            isCityFallback(row.reply), 'output');
    }
    if (item.expectRefusal && row.tool === 'location') {
        rec.check('expectRefusal', true, row.refusal, !!row.refusal, 'app');
    }
    if (item.expectAttribution && row.reply && !row.unavailable && !row.clarification && !row.off) {
        rec.check('expectAttribution', 'a Google Maps attribution', row.attribution, !!row.attribution);
    }
    if (item.expectAddress && row.reply && !row.unavailable && !row.clarification && !row.off) {
        rec.check('expectAddress', ' @ ', row.reply, row.reply.includes(' @ '), 'output');
    }
    if (item.expectUnit === 'imperial' && row.tool === 'location' && row.reply && !row.off && !row.unavailable) {
        rec.check('expectUnit', 'ft or mi', row.reply, hasWord(row.reply, ['ft', 'mi']), 'output');
    }
    if (item.expectUnit === 'imperial' && row.reply && !row.off && !row.unavailable) {
        rec.check('expectUnitNoMetric', 'no m or km', row.reply,
            !hasWord(row.reply, ['m', 'km']), 'output');
    }
    if (row.tool === 'location' && row.live && !row.unavailable && !row.refusal &&
        !row.clarification && !row.off && row.places) {
        const distances = row.places.map(place => place.meters).filter(m => typeof m === 'number');
        const sorted = distances.slice().sort((a, b) => a - b);
        rec.check('placesSorted', 'ascending distance', distances,
            JSON.stringify(distances) === JSON.stringify(sorted), 'app');
    }
    if (item.expectTool === 'location' && row.live && !row.unavailable && !row.refusal &&
        !row.clarification && !row.off &&
        (((row.args && row.args.mode) || 'nearby') === 'nearby')) {
        rec.check('livePlaces', 'at least one place', row.places ? row.places.length : 0,
            !!(row.places && row.places.length > 0), 'app');
    }
    if (REQUIRE_LIVE && !OFFLINE && item.expectTool === 'location' && !row.unavailable &&
        !row.refusal && !row.clarification && !row.off) {
        rec.check('requireLiveCall', 'a live provider call', row.live, !!row.live, 'app');
        if (row.live) {
            rec.check('requireLiveResult', 'no live provider error', row.liveError,
                !row.liveError, 'transport');
        }
    }
    // Only a list answer must carry places; current, opening_hours and address
    // return a single place (or coordinates) by design.
}

const probes = selected(NEARBY);
if (!probes.length) {
    die('no matching nearby cases: ' + ONLY);
}

console.error('credentials: ' + source);
console.error('chat model (not called by this probe): ' + creds.model);
console.error('location fixture: ' + EVAL_LAT + ', ' + EVAL_LON);
console.error('cases: ' + probes.map(item => item.id).join(', '));
console.error('live Google calls: ' + (OFFLINE ? 'off' : 'on'));

if (DRY) {
    for (const item of probes) {
        console.log(item.id + '  "' + item.prompt + '"');
        console.log('    enabled=' + (item.enabled === false ? 'no' : 'yes') +
            ' units=' + (item.units || 'default') +
            ' expect=' + (item.expect || '-'));
    }
    process.exit(0);
}

const startedAt = new Date().toISOString();
const cases = [];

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
    const rec = beginCase(item, {
        prompt: item.prompt,
        fixture: {
            location: { lat: fixture.lat, lon: fixture.lon },
            enabled: item.enabled !== false,
            units: item.units || null,
            toolAvailable: !!tools.get('location'),
            live: !OFFLINE,
            requireLive: REQUIRE_LIVE,
            seedPlace: item.seedPlace || null,
            now: new Date().toISOString(),
        },
    });
    active = rec;
    const row = {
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
    };

    const routed = await route(item.prompt);

    if (routed.error) {
        rec.error(errorInfo(routed.error).message, errorCause(routed.error));
    } else {
        const decision = routed.decision || {};
        const ctx = routed.ctx;
        row.tool = decision.tool || null;
        row.kind = decision.kind || null;
        row.needsSynthesis = typeof decision.needsSynthesis === 'boolean' ? decision.needsSynthesis : null;

        if (row.tool === 'location') {
            const tool = tools.get('location');
            if (!tool) {
                rec.error('location tool unavailable despite enabled case', 'state');
            } else {
                const extracted = await run(callback =>
                    extract.run(tool, extractionState(decision, ctx), callback));
                if (extracted.err) {
                    rec.error(errorInfo(extracted.err).message, errorCause(extracted.err));
                } else {
                    const value = extracted.value || {};
                    row.args = value.args || {};
                    const issues = value.issues || [];
                    rec.step('decision', {
                        label: 'extract',
                        out: {
                            args: row.args,
                            issues: issues.map(issue => ({ field: issue.field, reason: issue.reason })),
                        },
                    });
                    if (issues.length) {
                        row.clarification = true;
                        row.reply = templates.clarification(tool, issues);
                        rec.step('reply', { out: { text: row.reply, production: 'clarification' } });
                    } else if (!OFFLINE || item.expectRefusal || item.expectClarification || item.expectOff) {
                        // Refusals and vague-query clarifications are local
                        // guards, so they are safe to exercise without the
                        // network. A normal search is skipped with --offline.
                        row.live = !OFFLINE;
                        const toolStarted = performance.now();
                        const result = await runTool(callback =>
                            tools.execute('location', row.args, ctx, callback));
                        const ok = !!(result && result.ok);
                        rec.step('tool', {
                            label: 'location',
                            in: { name: 'location', args: row.args },
                            out: { ok, data: result ? result.data : null, error: result ? result.error : null },
                            ms: Math.round(performance.now() - toolStarted),
                        });
                        if (!ok) {
                            row.liveError = (result && result.error) || 'location tool failed';
                            row.reply = row.liveError;
                            const outcome = classifyToolError(row.liveError);
                            if (outcome === 'unavailable') {
                                row.unavailable = true;
                                rec.step('decision', {
                                    label: 'provider-unavailable',
                                    out: {
                                        message: row.liveError,
                                        accepted: true,
                                        requireLive: REQUIRE_LIVE,
                                        note: 'the live endpoint answered unavailable; this runner ' +
                                            'accepts that outcome, so the case is not a failure',
                                    },
                                });
                            } else if (outcome === 'off') {
                                row.off = true;
                            } else if (outcome === 'refusal') {
                                row.refusal = true;
                            } else if (outcome === 'clarification') {
                                row.clarification = true;
                            } else {
                                rec.error(row.liveError, 'app');
                            }
                            rec.step('reply', { out: { text: row.reply, production: 'tool-error' } });
                        } else {
                            row.places = (result.data && result.data.places) || [];
                            row.place = (result.data && result.data.place) || null;
                            const rendered = templates.forTool('location', row.args, result, ctx);
                            row.reply = rendered.text;
                            row.attribution = rendered.attribution || '';
                            rec.step('reply', {
                                out: { text: row.reply, attribution: row.attribution, production: 'template' },
                            });
                        }
                    } else {
                        rec.step('decision', {
                            label: 'offline',
                            out: { skipped: 'the live location call', offline: true },
                        });
                    }
                }
            }
        } else if (row.tool === 'weather') {
            row.reply = '(routed to weather; weather-check covers the result)';
            rec.step('reply', { out: { text: row.reply, production: 'none' } });
        } else {
            row.reply = '(routed to ' + (row.tool || row.kind || 'chat') + ')';
            rec.step('reply', { out: { text: row.reply, production: 'none' } });
        }
    }

    runChecks(rec, item, row);
    rec.end({ ms: performance.now() - started, reply: row.reply });
    console.error(rec.verdict + ' ' + item.id + ' ' + rec.ms + 'ms');
    active = null;
    cases.push(rec);
}

const { exitCode } = finishEval(EVAL_ID, {
    startedAt,
    cases,
    models: { clef: CLEF_MODEL, clairic: CLAIRIC_MODEL },
    only: ONLY,
    secrets: secretsFrom(creds),
});
process.exit(exitCode);
