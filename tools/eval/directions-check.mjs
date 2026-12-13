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
 * Writes docs/eval/results/directions.json.
 *
 * Usage:
 *   npm run eval -- directions
 *   npm run eval -- directions --offline
 *   npm run eval -- directions --only=d-starbucks-drive,d-followup-drive   # check only
 *   npm run eval -- directions --dry
 *   npm run eval -- directions --config=<path>
 *   npm run eval -- directions --eval=<id>                # write results/<id>.json
 */

import dns from 'node:dns';
import net from 'node:net';
import { createRequire } from 'node:module';
import { loadCredentials, die } from './config.mjs';
import { argValue, clayFromCreds, installEvalRuntime, makeSelected, run } from './harness.mjs';
import { DIRECTIONS } from './cases.mjs';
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

const EVAL_ID = argValue('eval', 'directions');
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
const route = require('../../src/pkjs/agent/route.js');
const places = require('../../src/pkjs/agent/tools/places.js');
const history = require('../../src/pkjs/agent/history.js');
const location = require('../../src/pkjs/location.js');
const settings = require('../../src/pkjs/agent/settings.js');

location.request = function(callback) {
    callback(null, { lat: EVAL_LAT, lon: EVAL_LON });
};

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

async function routeRequest(prompt, recent) {
    const resolverStarted = performance.now();
    const resolved = await run(callback => resolver.resolve(prompt, recent || [], callback));
    if (resolved.err) {
        active.step('resolver', {
            in: { prompt, recent: recent || [] },
            ms: Math.round(performance.now() - resolverStarted),
            error: errorInfo(resolved.err),
        });
        return { error: resolved.err };
    }
    const resolution = resolved.value || {};
    active.step('resolver', {
        in: { prompt, recent: recent || [] },
        out: resolution,
        ms: Math.round(performance.now() - resolverStarted),
    });
    const ctx = contextFor(prompt, resolution);
    let decision = resolution.decision;
    let from = decision ? 'resolver' : null;
    if (!decision) {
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

// How the tool's failure maps onto the outcomes this runner knows. The tool
// answers with fixed strings, so the classification reads those; an
// unclassified failure is a tool error, not an accepted outcome.
function classifyToolError(message) {
    const value = String(message || '');
    if (value === route.UNAVAILABLE || value === places.UNAVAILABLE) {
        return 'unavailable';
    }
    const lower = value.toLowerCase();
    if (lower.indexOf('can only give directions') !== -1 ||
        lower.indexOf('don\'t know which place') !== -1) {
        return 'refusal';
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
    if (item.expectQueryEmpty && row.args) {
        rec.check('expectQueryEmpty', '', row.args.query, !row.args.query, 'extraction');
    }
    if (item.expectTravel) {
        rec.check('expectTravel', item.expectTravel, row.travelMode, row.travelMode === item.expectTravel);
    }
    if (item.expectRefusal && row.tool === 'directions') {
        rec.check('expectRefusal', true, row.refusal, !!row.refusal, 'app');
    }
    if (item.expectAddress && row.reply && !row.refusal && !row.unavailable) {
        rec.check('expectAddress', ' @ ', row.reply, row.reply.includes(' @ '), 'output');
    }
    if (item.expectAttribution && row.reply && !row.refusal && !row.unavailable) {
        rec.check('expectAttribution', 'a Google Maps and OpenStreetMap attribution', row.attribution,
            !!row.attribution);
    }
    if (item.expectTravel === 'walking' && row.reply && !row.refusal && !row.unavailable) {
        rec.check('walkLabel', 'walk.', row.reply, hasWord(row.reply, ['walk'], '.'), 'output');
    }
    if (item.expectTravel === 'driving' && row.reply && !row.refusal && !row.unavailable) {
        rec.check('driveLabel', 'drive.', row.reply, hasWord(row.reply, ['drive'], '.'), 'output');
    }
    if (REQUIRE_LIVE && !OFFLINE && item.expectTool === 'directions' && !row.refusal && !row.unavailable) {
        rec.check('requireLiveCall', 'a live provider call', row.live, !!row.live, 'app');
        if (row.live) {
            rec.check('requireLiveResult', 'no live provider error', row.liveError,
                !row.liveError, 'transport');
        }
    }
}

const probes = selected(DIRECTIONS);
if (!probes.length) {
    die('no matching directions cases: ' + ONLY);
}

console.error('credentials: ' + source);
console.error('chat model (not called by this probe): ' + creds.model);
console.error('location fixture: ' + EVAL_LAT + ', ' + EVAL_LON);
console.error('cases: ' + probes.map(item => item.id).join(', '));
console.error('live route calls: ' + (OFFLINE ? 'off' : 'on'));

if (DRY) {
    for (const item of probes) {
        console.log(item.id + '  "' + item.prompt + '"');
        console.log('    enabled=' + (item.enabled === false ? 'no' : 'yes') +
            ' expect=' + (item.expect || '-'));
    }
    process.exit(0);
}

const startedAt = new Date().toISOString();
const cases = [];

for (const item of probes) {
    setSettings(item.enabled !== false, item.units);
    history.clearPlaceFact();
    if (item.seedPlace) {
        history.setPlaceFact(item.seedPlace);
    }
    const started = performance.now();
    const rec = beginCase(item, {
        prompt: item.prompt,
        fixture: {
            location: { lat: EVAL_LAT, lon: EVAL_LON },
            enabled: item.enabled !== false,
            units: item.units || null,
            seedPlace: item.seedPlace || null,
            recent: item.recent || null,
            toolAvailable: !!tools.get('directions'),
            live: !OFFLINE,
            requireLive: REQUIRE_LIVE,
            now: new Date().toISOString(),
        },
    });
    active = rec;
    const row = {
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
    };

    const routed = await routeRequest(item.prompt, item.recent);

    if (routed.error) {
        rec.error(errorInfo(routed.error).message, errorCause(routed.error));
    } else {
        const decision = routed.decision || {};
        const ctx = routed.ctx;
        row.tool = decision.tool || null;
        row.kind = decision.kind || null;
        row.needsSynthesis = typeof decision.needsSynthesis === 'boolean' ? decision.needsSynthesis : null;

        if (row.tool === 'directions') {
            const tool = tools.get('directions');
            if (!tool) {
                rec.error('directions tool unavailable despite enabled case', 'state');
            } else {
                const extracted = await run(callback =>
                    extract.run(tool, extractionState(decision, ctx), callback));
                if (extracted.err) {
                    rec.error(errorInfo(extracted.err).message, errorCause(extracted.err));
                } else {
                    const value = extracted.value || {};
                    row.args = value.args || {};
                    row.travelMode = row.args.travel_mode || 'walking';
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
                    } else if (!OFFLINE || row.args.scope === 'named_place') {
                        row.live = !OFFLINE;
                        const toolStarted = performance.now();
                        const result = await runTool(callback =>
                            tools.execute('directions', row.args, ctx, callback));
                        const ok = !!(result && result.ok);
                        rec.step('tool', {
                            label: 'directions',
                            in: { name: 'directions', args: row.args },
                            out: { ok, data: result ? result.data : null, error: result ? result.error : null },
                            ms: Math.round(performance.now() - toolStarted),
                        });
                        if (!ok) {
                            row.liveError = (result && result.error) || 'directions tool failed';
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
                                        note: 'the live route provider answered unavailable; this runner ' +
                                            'accepts that outcome, so the case is not a failure',
                                    },
                                });
                            } else if (outcome === 'refusal') {
                                row.refusal = true;
                            } else {
                                rec.error(row.liveError, 'app');
                            }
                            rec.step('reply', { out: { text: row.reply, production: 'tool-error' } });
                        } else {
                            row.data = result.data;
                            row.travelMode = result.data.travel_mode;
                            const rendered = templates.forTool('directions', row.args, result, ctx);
                            row.reply = rendered.text;
                            row.attribution = rendered.attribution || '';
                            rec.step('reply', {
                                out: { text: row.reply, attribution: row.attribution, production: 'template' },
                            });
                        }
                    } else {
                        rec.step('decision', {
                            label: 'offline',
                            out: { skipped: 'the live directions call', offline: true },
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
