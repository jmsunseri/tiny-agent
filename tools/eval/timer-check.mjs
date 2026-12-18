#!/usr/bin/env node
/**
 * Timer evaluation.
 *
 * Runs the production resolver and router with live Clef, extracts the timer
 * or alarm fields with live Clairic, then executes the deterministic tool.
 * Clock-time cases must produce structured ends_at/minute values and the timer
 * tool must compute the next occurrence minus the 2-second scheduling delay.
 * Duration cases must use duration_seconds unchanged. Every case may set the
 * Clay defaults and assert that a spoken watch/phone destination, or the
 * default when none is spoken, reaches the matching watch or phone path, and
 * an `expectReply` case asserts the exact acknowledgement, which names a
 * device only when the item went somewhere other than the default.
 *
 * Writes docs/eval/results/timer.json.
 *
 * Usage:
 *   npm run eval -- timer
 *   npm run eval -- timer --only=t-clock-8am,t-duration-10m   # check only
 *   npm run eval -- timer --dry
 *   npm run eval -- timer --config=<path>
 *
 * Exit codes:
 *   0  every case passed
 *   1  a case failed, errored or was uncertain
 */

import { createRequire } from 'node:module';
import { loadCredentials, die } from './config.mjs';
import { argValue, clayFromCreds, installEvalRuntime, makeSelected, run } from './harness.mjs';
import { TIMER } from './cases.mjs';
import {
    beginCase, callWithRetry, errorCause, errorInfo, finishEval, secretsFrom,
    CLAIRIC_MODEL, CLEF_MODEL,
} from './result.mjs';

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

const EVAL_ID = argValue('eval', 'timer');
const ONLY = argValue('only', null);
const DRY = argv.includes('--dry');
const { creds } = loadCredentials(argValue('config', null));

// The case being recorded right now. The model wrappers and the stubs run
// inside the awaited flow, so exactly one case is active at a time.
let active = null;
// The router's question set carries the resolution questions, so the first
// Clef call of a case is the resolver's pass and a later one is a re-route.
let preflightSeen = false;
let phoneCapture = [];

const clay = clayFromCreds(creds, { TIMER_ON_PHONE: false, ALARM_ON_PHONE: false });
const store = installEvalRuntime({
    clay,
    persistent: true,
    quiet: true,
    pebbleExtra: {
        invokeAction(request) {
            phoneCapture.push(request);
            if (active) {
                active.step('tool', { label: 'phone.invokeAction', in: request, out: { ok: true } });
            }
            return Promise.resolve({ ok: true });
        },
    },
});

const cloudflare = require('../../src/pkjs/agent/cloudflare.js');
const resolver = require('../../src/pkjs/agent/resolver.js');
const router = require('../../src/pkjs/agent/router.js');
const engine = require('../../src/pkjs/agent/engine.js');
const tools = require('../../src/pkjs/agent/tools/index.js');
const extract = require('../../src/pkjs/agent/extract.js');
const alarmTools = require('../../src/pkjs/agent/tools/alarms.js');
const setTimerTool = alarmTools.setTimer;
const setAlarmTool = alarmTools.setAlarm;
const settings = require('../../src/pkjs/agent/settings.js');
const watch = require('../../src/pkjs/lib/watch.js');

let timerCapture = null;
let alarmCapture = null;
// The watch bridge exposes one entry point, `set(kind, target, title, sub)`,
// since timer bookkeeping moved to the phone. Stub that shape, not the old
// setTimer/setAlarm pair, or every watch case waits for a reply that never
// comes and reports "The watch did not answer."
watch.set = function(kind, target, title, sub, callback) {
    const capture = { kind: kind, target: target, title: title || '', sub: sub || '' };
    if (kind === 'timer') {
        timerCapture = capture;
    } else {
        alarmCapture = capture;
    }
    const result = { ok: true, data: { id: 'eval-' + kind } };
    if (active) {
        active.step('tool', { label: 'watch.set', in: capture, out: result });
    }
    callback(result);
};

function setCaseSettings(item) {
    const next = Object.assign({}, clay, item.settings || {});
    store.set('clay-settings', JSON.stringify(next));
}

const selected = makeSelected(ONLY);

// tools.execute uses the single-argument (result) callback shape, unlike the
// Cloudflare calls that use (err, value).
function runTool(fn) {
    return new Promise(resolve => fn(result => resolve(result)));
}

const baseClef = cloudflare.clef;
const baseClairic = cloudflare.clairic;

function clefStage(questions) {
    if (questions && questions.answer_source) {
        return 'controller';
    }
    if (questions && questions.needs_resolution) {
        if (preflightSeen) {
            return 'router';
        }
        preflightSeen = true;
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
    if (fields && (fields.ends_at || fields.duration_seconds || fields.minute || fields.time)) {
        return 'timer-extract';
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
        const criteria = tools.criteria();
        const routerStarted = performance.now();
        const routed = await run(callback => router.decide(state, criteria, callback));
        if (routed.err) {
            active.step('router', {
                in: { state, criteria: Object.keys(criteria) },
                ms: Math.round(performance.now() - routerStarted),
                error: errorInfo(routed.err),
            });
            return { error: routed.err, resolution, ctx };
        }
        decision = routed.value;
    }
    active.step('decision', {
        out: decision ? {
            tool: decision.tool || null,
            kind: decision.kind || null,
            reason: decision.reason || null,
            via: decision.via || null,
            needsSynthesis: typeof decision.needsSynthesis === 'boolean' ? decision.needsSynthesis : null,
            usesPrior: !!decision.usesPrior,
            topProbability: typeof decision.topProbability === 'number' ? decision.topProbability : null,
        } : null,
    });
    return { resolution, ctx, decision };
}

function extractStateFor(decision, ctx) {
    return decision.usesPrior
        ? engine.buildTurnState(ctx.resolvedPrompt, ctx.relevantContext, ctx)
        : engine.buildTurnState(ctx.resolvedPrompt, '', ctx);
}

function localClock(value) {
    const date = new Date(value);
    if (isNaN(date.getTime())) {
        return null;
    }
    return { hour: date.getHours(), minute: date.getMinutes() };
}

function expectedClock(item) {
    return {
        hour: item.expectClock.hour,
        minute: typeof item.expectMinute === 'number' ? item.expectMinute : 0,
    };
}

function clockOf(value) {
    const clock = value ? localClock(value) : null;
    return { hour: clock ? clock.hour : null, minute: clock ? clock.minute : null };
}

// The extracted datetime only has to carry the hour: the minute arrives in its
// own field and the tool applies it.
function checkExtractedClock(rec, expected, raw) {
    const extracted = raw ? localClock(raw) : null;
    rec.check('expectClock', { hour: expected.hour }, { hour: extracted ? extracted.hour : null },
        !!extracted && extracted.hour === expected.hour);
}

function checkMinute(rec, item, args) {
    if (typeof item.expectMinute === 'number') {
        rec.check('expectMinute', item.expectMinute, args.minute == null ? null : args.minute,
            Number(args.minute) === item.expectMinute);
    } else if (args.minute != null) {
        rec.check('expectMinute', 0, args.minute, Number(args.minute) === 0);
    }
}

// The tool's own result must land on the expected clock time.
function checkResultClock(rec, expected, endsAt, item) {
    const target = clockOf(endsAt);
    rec.check('resultClock', { hour: expected.hour, minute: expected.minute }, target,
        target.hour === expected.hour && target.minute === expected.minute, 'app');
    if (item && typeof item.expectDayOffset === 'number') {
        const expectedDay = new Date();
        expectedDay.setDate(expectedDay.getDate() + item.expectDayOffset);
        const when = endsAt ? new Date(endsAt) : null;
        const sameDay = !!when && !isNaN(when.getTime()) &&
            when.getFullYear() === expectedDay.getFullYear() &&
            when.getMonth() === expectedDay.getMonth() &&
            when.getDate() === expectedDay.getDate();
        rec.check('expectResultDay',
            expectedDay.getFullYear() + '-' + (expectedDay.getMonth() + 1) + '-' + expectedDay.getDate(),
            when ? when.getFullYear() + '-' + (when.getMonth() + 1) + '-' + when.getDate() : null,
            sameDay, 'app');
    }
}

function checkTimer(rec, item, row) {
    const args = row.extracted && row.extracted.args ? row.extracted.args : {};

    if (item.expectMode) {
        const mode = String(args.mode || '').toLowerCase();
        rec.check('expectMode', item.expectMode, mode, mode === item.expectMode);
    }

    if (typeof item.expectDuration === 'number') {
        rec.check('expectDuration', item.expectDuration,
            args.duration_seconds == null ? null : args.duration_seconds,
            Number(args.duration_seconds) === item.expectDuration);
        rec.check('timerSeconds', item.expectDuration, row.seconds,
            row.seconds === item.expectDuration, 'app');
        return;
    }

    if (!item.expectClock) {
        return;
    }
    const expected = expectedClock(item);
    checkExtractedClock(rec, expected, args.ends_at);
    checkMinute(rec, item, args);
    checkResultClock(rec, expected, row.endsAt, item);

    // The clock timer counts down to the next occurrence minus the two-second
    // scheduling delay, so the seconds must match that arithmetic.
    if (row.endsAt && row.now) {
        const target = new Date(row.endsAt);
        if (!isNaN(target.getTime())) {
            const expectedSeconds = Math.max(
                1,
                Math.ceil((target.getTime() - new Date(row.now).getTime()) / 1000) - 2
            );
            rec.check('timerSeconds', expectedSeconds, row.seconds,
                typeof row.seconds === 'number' && Math.abs(row.seconds - expectedSeconds) <= 2, 'app');
        }
    }
}

function checkAlarm(rec, item, row) {
    const args = row.extracted && row.extracted.args ? row.extracted.args : {};
    if (!item.expectClock) {
        return;
    }
    const expected = expectedClock(item);
    checkExtractedClock(rec, expected, args.time);
    checkMinute(rec, item, args);
    checkResultClock(rec, expected, row.endsAt, item);
}

function checkDestination(rec, item, row) {
    if (!item.expectDestination) {
        return;
    }
    rec.check('expectDestination', item.expectDestination, row.destination,
        row.destination === item.expectDestination);
    // The item must land on exactly one path: the stubbed watch bridge or the
    // stubbed phone action, never both and never neither.
    const wantsPhone = item.expectDestination === 'phone';
    rec.check('phonePath', wantsPhone, !!row.phoneCall, !!row.phoneCall === wantsPhone, 'app');
    rec.check('watchPath', !wantsPhone, row.wroteWatch, row.wroteWatch === !wantsPhone, 'app');
}

function runChecks(rec, item, row) {
    if (item.expectTool !== undefined) {
        rec.check('expectTool', item.expectTool, row.tool, row.tool === item.expectTool);
    }
    if (item.control || !row.ranTool) {
        return;
    }
    // The reply names a device only when the item went to the non-default one.
    // An exact string is the point: a default timer that says "on your watch"
    // must fail, not merely mention the right number of minutes.
    if (item.expectReply) {
        rec.check('expectReply', item.expectReply, row.reply, row.reply === item.expectReply);
    }
    if (row.tool === 'set_timer') {
        checkTimer(rec, item, row);
    } else if (row.tool === 'set_alarm') {
        checkAlarm(rec, item, row);
    }
    checkDestination(rec, item, row);
}

const probes = selected(TIMER);
if (!probes.length) {
    die('no matching timer cases: ' + ONLY);
}

if (DRY) {
    for (const item of probes) {
        console.log(item.id + '  "' + item.prompt + '"');
        if (item.settings) {
            console.log('    settings: ' + JSON.stringify(item.settings));
        }
        if (item.expect) {
            console.log('    expect: ' + item.expect);
        }
    }
    process.exit(0);
}

const startedAt = new Date().toISOString();
const cases = [];

for (const item of probes) {
    const prompt = item.prompt;
    const started = performance.now();
    setCaseSettings(item);
    timerCapture = null;
    alarmCapture = null;
    phoneCapture = [];
    preflightSeen = false;

    const rec = beginCase(item, {
        prompt,
        fixture: {
            now: new Date().toISOString(),
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || null,
            settings: {
                TIMER_ON_PHONE: settings.getTimerOnPhone(),
                ALARM_ON_PHONE: settings.getAlarmOnPhone(),
            },
            stubs: {
                'watch.set': { ok: true, data: { id: 'eval-<kind>' } },
                'Pebble.invokeAction': { ok: true },
            },
        },
    });
    active = rec;

    const row = {
        tool: null,
        kind: null,
        extracted: null,
        seconds: null,
        endsAt: null,
        destination: null,
        phoneCall: null,
        wroteWatch: false,
        now: null,
        reply: '',
        ranTool: false,
    };

    const routed = await route(prompt);
    if (routed.error) {
        rec.error(errorInfo(routed.error).message, errorCause(routed.error));
    } else {
        const decision = routed.decision || {};
        const ctx = routed.ctx;
        row.tool = decision.tool || null;
        row.kind = decision.kind || null;

        if (item.control) {
            // Route-only control; no tool execution.
        } else if (row.tool === 'set_timer' || row.tool === 'set_alarm') {
            const tool = row.tool === 'set_timer' ? setTimerTool : setAlarmTool;
            const extractStarted = performance.now();
            const extracted = await run(callback =>
                extract.run(tool, extractStateFor(decision, ctx), callback));
            if (extracted.err) {
                rec.error(errorInfo(extracted.err).message, errorCause(extracted.err));
            } else {
                const extraction = extracted.value || {};
                const args = extraction.args || {};
                row.extracted = {
                    args: args,
                    issues: extraction.issues || [],
                    truncated: !!extraction.truncated,
                };
                rec.step('clairic', {
                    label: 'extraction',
                    out: {
                        args: row.extracted.args,
                        issues: row.extracted.issues,
                        truncated: row.extracted.truncated,
                    },
                    ms: Math.round(performance.now() - extractStarted),
                });
                if (row.tool === 'set_timer') {
                    row.now = new Date().toISOString();
                }
                const toolStarted = performance.now();
                const result = await runTool(callback =>
                    tools.execute(row.tool, args, ctx, callback));
                const ok = !!(result && result.ok);
                rec.step('tool', {
                    label: row.tool,
                    in: { name: row.tool, args: args },
                    out: {
                        ok: ok,
                        data: result ? result.data : null,
                        text: result ? result.text : null,
                        error: result ? result.error : null,
                    },
                    ms: Math.round(performance.now() - toolStarted),
                });
                if (!ok) {
                    const message = (result && result.error) || (row.tool + ' tool failed');
                    row.reply = message;
                    rec.error(message, 'app');
                } else {
                    const data = result.data || {};
                    row.destination = data.destination || null;
                    if (row.tool === 'set_timer') {
                        row.seconds = typeof data.seconds === 'number' ? data.seconds : null;
                        row.endsAt = data.ends_at || null;
                    } else {
                        row.endsAt = data.time || null;
                    }
                    row.phoneCall = phoneCapture.length ? phoneCapture[0] : null;
                    row.wroteWatch = row.tool === 'set_timer' ?
                        !!timerCapture : !!alarmCapture;
                    row.reply = result.text || '';
                    row.ranTool = true;
                    rec.step('reply', { out: { text: row.reply, source: 'tool' } });
                }
            }
        }
        // A route to any other tool runs nothing here; expectTool records it.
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
