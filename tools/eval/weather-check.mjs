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
 * Writes docs/eval/results/weather.json.
 *
 * Usage:
 *   npm run eval -- weather
 *   npm run eval -- weather --only=w-now-outside,w-paris-tomorrow   # check only
 *   npm run eval -- weather --dry
 */

import dns from 'node:dns';
import net from 'node:net';
import { createRequire } from 'node:module';
import { loadCredentials, die } from './config.mjs';
import { WEATHER } from './cases.mjs';
import { argValue, clayFromCreds, installEvalRuntime, makeSelected, run } from './harness.mjs';
import {
    beginCase, callWithRetry, errorCause, errorInfo, finishEval, secretsFrom,
    CLAIRIC_MODEL, CLEF_MODEL,
} from './result.mjs';

// The Open-Meteo geocoding host has an IPv6 route that can blackhole Node's
// fetch while curl succeeds over IPv4. Pin the harness to IPv4 so a named-place
// case does not fail with "Network request failed" on one machine.
dns.setDefaultResultOrder('ipv4first');
if (typeof net.setDefaultAutoSelectFamily === 'function') {
    net.setDefaultAutoSelectFamily(false);
}

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

const EVAL_ID = argValue('eval', 'weather');
const ONLY = argValue('only', null);
const DRY = argv.includes('--dry');
const { creds } = loadCredentials(argValue('config', null));

// The same position the end-to-end eval seeds, so "here" questions work
// without a phone. The exact coordinates only change the forecast values,
// never the day-selection logic.
const EVAL_LAT = 25.0330;
const EVAL_LON = 121.5654;

const clay = clayFromCreds(creds);
installEvalRuntime({
    clay,
    quiet: true,
    persistent: true,
    seed: {
        oldLat: String(EVAL_LAT),
        oldLon: String(EVAL_LON),
        oldLocationAt: String(Date.now()),
    },
});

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
    if (fields && fields.location) {
        return 'weather-extract';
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
                in: { state, fields: Object.keys(fields || {}) },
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
            in: { prompt },
            ms: Math.round(performance.now() - resolverStarted),
            error: errorInfo(resolved.err),
        });
        return { error: resolved.err };
    }
    const resolution = resolved.value || {};
    active.step('resolver', {
        in: { prompt },
        out: resolution,
        ms: Math.round(performance.now() - resolverStarted),
    });
    const ctx = contextFor(prompt, resolution);
    let decision = resolution.decision;
    if (!decision && resolution.needed) {
        const state = engine.buildTurnState(ctx.resolvedPrompt, ctx.relevantContext, ctx);
        const routed = await run(callback => router.decide(state, tools.criteria(), callback));
        if (routed.err) {
            return { error: routed.err, resolution, ctx };
        }
        decision = routed.value;
    }
    // Mirror engine.proceed/applyDecision: the resolution signal is used when
    // there is one, and a true routing decision also wins.
    ctx.polar = resolution.needed ? !!resolution.polar : !!(decision && decision.polar);
    if (decision && decision.polar) {
        ctx.polar = true;
    }
    active.step('decision', {
        out: decision ? {
            tool: decision.tool || null,
            kind: decision.kind || null,
            needsSynthesis: typeof decision.needsSynthesis === 'boolean' ? decision.needsSynthesis : null,
            usesPrior: !!decision.usesPrior,
            polar: ctx.polar,
        } : null,
    });
    return { resolution, ctx, decision };
}

function extractStateFor(decision, ctx) {
    return decision.usesPrior ?
        engine.buildTurnState(ctx.resolvedPrompt, ctx.relevantContext, ctx) :
        engine.buildTurnState(ctx.resolvedPrompt, '', ctx);
}

function mentionsTomorrow(reply) {
    return String(reply || '').toLowerCase().indexOf('tomorrow') !== -1;
}

function runChecks(rec, item, row) {
    if (item.expectTool !== undefined) {
        rec.check('expectTool', item.expectTool, row.tool, row.tool === item.expectTool);
    }
    if (item.expectMode !== undefined) {
        rec.check('expectMode', item.expectMode, row.mode, row.mode === item.expectMode);
    }
    if (typeof item.expectIndex === 'number') {
        rec.check('expectIndex', item.expectIndex, row.index, row.index === item.expectIndex);
    }
    if (item.expectLocation) {
        rec.check('expectLocation', item.expectLocation, row.location,
            String(row.location || '').toLowerCase() === item.expectLocation.toLowerCase());
    }
    if (typeof item.expectSynthesis === 'boolean') {
        rec.check('expectSynthesis', item.expectSynthesis, row.needsSynthesis,
            row.needsSynthesis === item.expectSynthesis);
    }
    if (typeof item.expectPolar === 'boolean') {
        rec.check('expectPolar', item.expectPolar, row.polar, row.polar === item.expectPolar);
    }
    if (item.expectNoTomorrow) {
        rec.check('expectNoTomorrow', false, mentionsTomorrow(row.reply), !mentionsTomorrow(row.reply));
    }
    if (row.tool === 'weather' && row.mode) {
        // Every weather result should carry a rain chance. A non-zero chance
        // must be stated, and a yes/no rain question must state it even when
        // it is 0.
        rec.check('rainChance', 'a number', row.rainChance, typeof row.rainChance === 'number', 'app');
        const rainExpected = row.maxRainChance > 0 || item.expectRainMention;
        if (rainExpected) {
            rec.check('replyMentionsRainChance', '%', row.reply,
                String(row.reply || '').indexOf('%') !== -1, 'output');
        }
    }
}

const probes = selected(WEATHER);
if (!probes.length) {
    die('no matching weather cases: ' + ONLY);
}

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

const startedAt = new Date().toISOString();
const cases = [];

for (const item of probes) {
    const prompt = promptFor(item);
    const started = performance.now();
    const rec = beginCase(item, {
        prompt,
        fixture: { location: { lat: EVAL_LAT, lon: EVAL_LON }, now: new Date().toISOString() },
    });
    active = rec;
    const row = { tool: null, mode: null, index: null, location: null, needsSynthesis: null, polar: false, maxRainChance: 0, reply: '' };

    const routed = await route(prompt);
    if (routed.error) {
        rec.error(errorInfo(routed.error).message, errorCause(routed.error));
    } else {
        const decision = routed.decision || {};
        const ctx = routed.ctx;
        const resolution = routed.resolution || {};
        row.tool = decision.tool || null;
        row.polar = !!ctx.polar;
        row.needsSynthesis = typeof decision.needsSynthesis === 'boolean' ? decision.needsSynthesis : null;

        if (row.tool === 'weather') {
            const extracted = await run(callback =>
                extract.run(weather.weather, extractStateFor(decision, ctx), callback));
            if (extracted.err) {
                rec.error(errorInfo(extracted.err).message, errorCause(extracted.err));
            } else {
                const args = (extracted.value && extracted.value.args) || {};
                const toolStarted = performance.now();
                const result = await runTool(callback => tools.execute('weather', args, ctx, callback));
                const ok = !!(result && result.ok);
                rec.step('tool', {
                    label: 'weather',
                    in: { name: 'weather', args },
                    out: { ok, data: result ? result.data : null, error: result ? result.error : null },
                    ms: Math.round(performance.now() - toolStarted),
                });
                if (!ok) {
                    rec.error((result && result.error) || 'weather tool failed', 'app');
                } else {
                    const data = result.data || {};
                    row.mode = data.mode || null;
                    row.index = typeof data.index === 'number' ? data.index : null;
                    row.location = data.location || null;
                    const day = data.days && data.days[row.index];
                    row.rainChance = day && typeof day.rainChance === 'number' ? day.rainChance : null;
                    const chanceDays = data.mode === 'multi' ? (data.days || []).slice(0, 3) : [day];
                    row.maxRainChance = chanceDays.reduce((max, entry) =>
                        entry && typeof entry.rainChance === 'number' ? Math.max(max, entry.rainChance) : max, 0);
                    row.reply = templates.forTool('weather', args, result, ctx).text;
                    const production = row.needsSynthesis ? 'synthesis' : 'template';
                    rec.step('reply', { out: { text: row.reply, production } });
                    if (row.needsSynthesis) {
                        rec.step('synthesis', { out: { payload: weather.weather.synthesisData(result) } });
                    }
                }
            }
        }
        runChecks(rec, item, row);
    }

    rec.end({ ms: performance.now() - started, reply: row.reply });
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
