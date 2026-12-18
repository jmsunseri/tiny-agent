#!/usr/bin/env node
/**
 * Agenda evaluation.
 *
 * Runs the production resolver and router with live Clef, then executes the
 * deterministic get_agenda tool against a seeded local reminder list and a
 * stubbed Calendar plugin. The cases check the scope rule (calendar questions
 * still include reminders; only an explicit reminder request filters), the
 * fused order, the calendar read/no-read decision, the calendar-failure
 * fallback, the clock time a set_reminder case lands on (the structured
 * minute, not the extracted datetime's guessed minute), and the controls
 * that keep public schedules out of get_agenda (public schedules belong to
 * web search).
 *
 * Writes docs/eval/results/agenda.json.
 *
 * Usage:
 *   npm run eval -- agenda
 *   npm run eval -- agenda --only=ag-calendar-tomorrow,ag-reminders-only   # check only
 *   npm run eval -- agenda --dry
 *   npm run eval -- agenda --retries=0
 *   npm run eval -- agenda --config=<path>
 *
 * Exit codes:
 *   0  every case passed
 *   1  a case failed, errored or was uncertain
 */

import { createRequire } from 'node:module';
import { loadCredentials, die } from './config.mjs';
import { argValue, clayFromCreds, installEvalRuntime, makeSelected, run } from './harness.mjs';
import { AGENDA } from './cases.mjs';
import {
    beginCase, errorCause, errorInfo, finishEval, secretsFrom,
    CLAIRIC_MODEL, CLEF_MODEL,
} from './result.mjs';

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

const EVAL_ID = argValue('eval', 'agenda');
const ONLY = argValue('only', null);
const DRY = argv.includes('--dry');
const RETRIES = Math.max(0, Number(argValue('retries', '1')) || 0);
const { creds } = loadCredentials(argValue('config', null));

const clay = clayFromCreds(creds);
const store = installEvalRuntime({
    clay,
    persistent: true,
    reseedOnClear: true,
    quiet: true,
    pebbleExtra: {
        subscribeToSource: calendarSubscribe,
    },
});

// The case being recorded right now. The stub and the model wrappers run
// inside the awaited flow, so exactly one case is active at a time.
let active = null;

let calendarCalls = [];
let calendarMode = 'ok';
let calendarItems = [];

function calendarSubscribe(options) {
    calendarCalls.push({ kind: 'subscribe', category: options.category, item: options.item });
    let out;
    if (calendarMode === 'denied') {
        if (options.onError) {
            options.onError({ code: 'PERMISSION_DENIED' });
        }
        out = { ok: false, error: { code: 'PERMISSION_DENIED' } };
    } else {
        if (options.onData) {
            options.onData({ pluginUuid: 'eval-calendar', instances: calendarItems });
        }
        out = { ok: true, mode: calendarMode, instances: calendarItems.length };
    }
    // What the tool asked the stubbed plugin for, and what it answered.
    if (active) {
        active.step('tool', {
            label: 'calendar',
            in: {
                category: options.category,
                item: options.item,
                properties: options.properties,
                limit: options.limit,
            },
            out: out,
        });
    }
    return {
        unsubscribe() {
            calendarCalls.push({ kind: 'unsubscribe' });
        },
    };
}

const cloudflare = require('../../src/pkjs/agent/cloudflare.js');
const resolver = require('../../src/pkjs/agent/resolver.js');
const router = require('../../src/pkjs/agent/router.js');
const engine = require('../../src/pkjs/agent/engine.js');
const tools = require('../../src/pkjs/agent/tools/index.js');
const extract = require('../../src/pkjs/agent/extract.js');
const templates = require('../../src/pkjs/agent/templates.js');
const replies = require('../../src/pkjs/agent/replies.js');
const settings = require('../../src/pkjs/agent/settings.js');
const timeline = require('../../src/pkjs/actions/timeline.js');

// Executing set_reminder inserts a timeline pin; stub the pin service so the
// case stays local (the local reminder list is the seeded store).
timeline.insertUserPin = function(pin) {
    if (active) {
        active.step('tool', { label: 'timeline.insertUserPin', in: pin, out: { ok: true } });
    }
};
timeline.deleteUserPin = function() {};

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
    if (fields && fields.type) {
        return 'agenda-extract';
    }
    return 'extract';
}

// This runner keeps its own backoff (--retries, below), so the model calls are
// not wrapped in callWithRetry as well.
cloudflare.clef = function(state, questions, callback) {
    const started = performance.now();
    const label = clefStage(questions);
    baseClef(state, questions, function(err, result) {
        if (active) {
            active.step('clef', {
                label,
                in: { state, questions: Object.keys(questions || {}) },
                out: result ? { answers: result.answers } : null,
                ms: Math.round(performance.now() - started),
                error: errorInfo(err),
            });
        }
        callback(err, result);
    });
};

cloudflare.clairic = function(state, fields, referenceDate, callback) {
    const started = performance.now();
    const label = clairicStage(fields);
    baseClairic(state, fields, referenceDate, function(err, result) {
        if (active) {
            active.step('clairic', {
                label,
                in: { state, fields: Object.keys(fields || {}) },
                out: result ? { answers: result.answers } : null,
                ms: Math.round(performance.now() - started),
                error: errorInfo(err),
            });
        }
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
    active.step('decision', {
        out: decision ? {
            tool: decision.tool || null,
            kind: decision.kind || null,
            reason: decision.reason || null,
            needsSynthesis: typeof decision.needsSynthesis === 'boolean' ? decision.needsSynthesis : null,
            usesPrior: !!decision.usesPrior,
        } : null,
    });
    return { resolution, ctx, decision };
}

function extractStateFor(decision, ctx) {
    return decision.usesPrior
        ? engine.buildTurnState(ctx.resolvedPrompt, ctx.relevantContext, ctx)
        : engine.buildTurnState(ctx.resolvedPrompt, '', ctx);
}

function tomorrowAt(hour, minute) {
    const date = new Date();
    date.setDate(date.getDate() + 1);
    date.setHours(hour, minute || 0, 0, 0);
    return date.getTime();
}

// The coming occurrence of a weekday, counting today when it matches.
function comingWeekdayAt(weekday, hour, minute) {
    const date = new Date();
    date.setDate(date.getDate() + ((weekday - date.getDay() + 7) % 7));
    date.setHours(hour, minute || 0, 0, 0);
    return date.getTime();
}

function startOf(item) {
    if (typeof item.weekdayHour === 'number') {
        return comingWeekdayAt(item.weekday || 0, item.weekdayHour, item.weekdayMinute);
    }
    if (typeof item.tomorrowHour === 'number') {
        return tomorrowAt(item.tomorrowHour, item.tomorrowMinute);
    }
    return Date.now() + (item.inMinutes || 60) * 60000;
}

function reminderFixture(item, index) {
    return {
        id: 'eval-reminder-' + index,
        what: item.what,
        time: new Date(startOf(item)).toISOString(),
    };
}

function calendarFixture(item, index) {
    const start = startOf(item);
    const end = start + (item.minutes || 60) * 60000;
    const properties = {
        name: { shortText: { text: item.title }, longText: { text: item.title } },
        starts_at: {
            timestamp: { value: Math.floor(start / 1000) },
            shortText: { text: 'eval' },
        },
        ends_at: {
            timestamp: { value: Math.floor(end / 1000) },
            shortText: { text: 'eval' },
        },
        all_day: { boolean: { value: !!item.allDay } },
        calendar: { shortText: { text: 'Eval' } },
    };
    if (item.location) {
        properties.location = { shortText: { text: item.location } };
    }
    return {
        instanceId: 'eval-calendar-' + index,
        properties: properties,
    };
}

// The same event the stub hands the plugin, in the shape a reader needs.
function calendarSummary(item) {
    const start = startOf(item);
    return {
        title: item.title,
        start: new Date(start).toISOString(),
        end: new Date(start + (item.minutes || 60) * 60000).toISOString(),
        allDay: !!item.allDay,
        location: item.location || '',
    };
}

function prepareCase(item) {
    calendarCalls = [];
    calendarMode = item.calendarMode || 'ok';
    calendarItems = (item.calendar || []).map(calendarFixture);
    if (calendarMode === 'none') {
        delete globalThis.Pebble.subscribeToSource;
    } else {
        globalThis.Pebble.subscribeToSource = calendarSubscribe;
    }
    store.set('clay-settings', JSON.stringify(clay));
    const reminders = (item.remind || []).map(reminderFixture);
    store.set('ta.reminders', JSON.stringify(reminders));
    return {
        calendarMode: calendarMode,
        reminders: reminders,
        calendar: (item.calendar || []).map(calendarSummary),
    };
}

function restoreCalendar() {
    globalThis.Pebble.subscribeToSource = calendarSubscribe;
}

// The tokens must appear in the reply, each after the previous one.
function inOrder(reply, tokens) {
    let at = -1;
    for (const token of tokens) {
        const index = reply.indexOf(token, at + 1);
        if (index === -1) {
            return false;
        }
        at = index;
    }
    return true;
}

function runChecks(rec, item, row) {
    if (item.expectTool) {
        rec.check('expectTool', item.expectTool, row.tool, row.tool === item.expectTool);
    }
    if (item.control) {
        return;
    }
    if (item.expectErrorCode) {
        rec.check('expectErrorCode', item.expectErrorCode, row.code, row.code === item.expectErrorCode);
        return;
    }
    if (row.error) {
        // The turn stopped before the tool answered. That is recorded with
        // rec.error (or by the routing check above); the rest has no answer.
        return;
    }
    if (item.expectType) {
        rec.check('expectType', item.expectType, row.type, row.type === item.expectType);
    }
    if (item.expectFocus) {
        const focus = (row.extracted && row.extracted.args && row.extracted.args.focus) || null;
        rec.check('expectFocus', 'a focus', focus, !!focus, 'extraction');
    }
    if (Object.prototype.hasOwnProperty.call(item, 'expectWindow')) {
        rec.check('expectWindow', item.expectWindow, row.windowKind, row.windowKind === item.expectWindow);
    }
    if (typeof item.expectItems === 'number') {
        rec.check('expectItems', item.expectItems, row.items.length, row.items.length === item.expectItems);
    }
    if (item.expectMode || typeof item.expectInSeconds === 'number') {
        const args = row.extracted && row.extracted.args ? row.extracted.args : {};
        if (item.expectMode) {
            rec.check('expectMode', item.expectMode, args.mode || null, args.mode === item.expectMode);
        }
        if (typeof item.expectInSeconds === 'number') {
            rec.check('expectInSeconds', item.expectInSeconds,
                args.in_seconds == null ? null : args.in_seconds,
                Number(args.in_seconds) === item.expectInSeconds);
        }
    }
    if (item.expectClock) {
        // The extracted datetime only has to carry the hour: the minute
        // arrives in its own field and the tool applies it (see
        // timer-check.mjs). The tool's own result must land on the expected
        // clock time.
        const args = row.extracted && row.extracted.args ? row.extracted.args : {};
        const rawWhen = args.when ? new Date(args.when) : null;
        const rawHour = rawWhen && !isNaN(rawWhen.getTime()) ? rawWhen.getHours() : null;
        rec.check('expectClockHour', item.expectClock.hour, rawHour, rawHour === item.expectClock.hour);
        if (typeof item.expectMinute === 'number') {
            rec.check('expectMinute', item.expectMinute, args.minute == null ? null : args.minute,
                Number(args.minute) === item.expectMinute);
        } else if (args.minute != null) {
            rec.check('expectMinute', 0, args.minute, Number(args.minute) === 0);
        }
        const when = row.when ? new Date(row.when) : null;
        const clock = when && !isNaN(when.getTime()) ?
            { hour: when.getHours(), minute: when.getMinutes() } : null;
        rec.check('resultClock', item.expectClock, clock,
            !!clock && clock.hour === item.expectClock.hour && clock.minute === item.expectClock.minute, 'app');
    }
    if (item.expectWindowArg || item.expectWeekdayArg) {
        const args = row.extracted && row.extracted.args ? row.extracted.args : {};
        if (item.expectWindowArg) {
            rec.check('expectWindowArg', item.expectWindowArg, args.window || null,
                args.window === item.expectWindowArg);
        }
        if (item.expectWeekdayArg) {
            rec.check('expectWeekdayArg', item.expectWeekdayArg, args.weekday || null,
                args.weekday === item.expectWeekdayArg);
        }
    }
    if (typeof item.expectDayOffset === 'number' || typeof item.expectWeekday === 'number') {
        const expected = new Date(typeof item.expectDayOffset === 'number' ?
            (() => { const d = new Date(); d.setDate(d.getDate() + item.expectDayOffset); return d.getTime(); })() :
            comingWeekdayAt(item.expectWeekday, 0, 0));
        const when = row.when ? new Date(row.when) : null;
        const sameDay = !!when && when.getFullYear() === expected.getFullYear() &&
            when.getMonth() === expected.getMonth() && when.getDate() === expected.getDate();
        rec.check('expectResultDay',
            expected.getFullYear() + '-' + (expected.getMonth() + 1) + '-' + expected.getDate(),
            when ? when.getFullYear() + '-' + (when.getMonth() + 1) + '-' + when.getDate() : null,
            sameDay, 'app');
    }
    if (item.expectCalendarCalls === 0 || item.expectCalendarCalls === 1) {
        const read = row.calendarSubscribed;
        rec.check('expectCalendarCalls', item.expectCalendarCalls, read ? 1 : 0,
            read === (item.expectCalendarCalls === 1));
    }
    const reply = String(row.reply || '');
    for (const needle of item.expectContains || []) {
        rec.check('expectContains', needle, reply, reply.indexOf(needle) !== -1);
    }
    for (const needle of item.expectAbsent || []) {
        rec.check('expectAbsent', 'no ' + needle, reply, reply.indexOf(needle) === -1);
    }
    if (item.expectOrder && item.expectOrder.length) {
        rec.check('expectOrder', item.expectOrder, reply, inOrder(reply, item.expectOrder));
    }
    if (item.expectReplyKind) {
        const family = replies.lists[item.expectReplyKind];
        rec.check('expectReplyKind', item.expectReplyKind, reply,
            !!family && family.indexOf(reply) !== -1);
    }
}

const probes = selected(AGENDA);
if (!probes.length) {
    die('no matching agenda cases: ' + ONLY);
}

if (DRY) {
    for (const item of probes) {
        console.log(item.id + '  "' + item.prompt + '"');
        if (item.expect) {
            console.log('    expect: ' + item.expect);
        }
    }
    process.exit(0);
}

async function runCase(item, attempt) {
    const seeded = prepareCase(item);
    const started = performance.now();
    const rec = beginCase(item, {
        prompt: item.prompt,
        fixture: {
            attempt: attempt,
            now: new Date().toISOString(),
            calendarMode: seeded.calendarMode,
            reminders: seeded.reminders,
            calendar: seeded.calendar,
        },
    });
    active = rec;
    const row = {
        tool: null,
        kind: null,
        windowKind: null,
        type: null,
        items: [],
        when: null,
        reply: '',
        code: null,
        error: null,
        errorCode: null,
        extracted: null,
        calendarSubscribed: false,
    };
    // What the retry backoff reads; the record itself carries the detail.
    const state = { error: null, errorCode: null, code: null };

    const routed = await route(item.prompt);
    if (routed.error) {
        row.error = errorInfo(routed.error).message;
        row.errorCode = routed.error.code || routed.error.status || null;
        state.error = row.error;
        state.errorCode = row.errorCode;
        rec.error(row.error, errorCause(routed.error));
    } else {
        const decision = routed.decision || {};
        const ctx = routed.ctx;
        row.tool = decision.tool || null;
        row.kind = decision.kind || null;
        row.windowKind = ctx.timeWindow ? ctx.timeWindow.kind : null;

        if (item.control) {
            // Route-only control; no tool execution.
        } else if (!row.tool) {
            // The turn did not pick a tool, so none ran. The routing check
            // carries that; it is not a broken turn.
            row.error = 'no tool chosen';
            state.error = row.error;
        } else {
            const tool = tools.get(row.tool);
            if (!tool) {
                row.error = 'tool unavailable: ' + row.tool;
                state.error = row.error;
                rec.error(row.error, 'app');
            } else {
                let args = {};
                let issues = [];
                if (typeof tool.resolveArgs === 'function') {
                    const prepared = tool.resolveArgs(ctx);
                    if (prepared && prepared.args) {
                        args = prepared.args;
                    }
                }
                if (!Object.keys(args).length && tool.fields && Object.keys(tool.fields).length) {
                    const extraction = await run(callback =>
                        extract.run(tool, extractStateFor(decision, ctx), callback));
                    if (extraction.err) {
                        row.error = errorInfo(extraction.err).message;
                        row.errorCode = extraction.err.code || extraction.err.status || null;
                        state.error = row.error;
                        state.errorCode = row.errorCode;
                        rec.error(row.error, errorCause(extraction.err));
                    } else {
                        const value = extraction.value || {};
                        args = value.args || {};
                        issues = value.issues || [];
                    }
                }
                row.extracted = { args: args, issues: issues };
                row.type = args.type || null;
                if (!row.error) {
                    const toolStarted = performance.now();
                    const result = await runTool(callback =>
                        tools.execute(row.tool, args, ctx, callback));
                    rec.step('tool', {
                        label: row.tool,
                        in: { name: row.tool, args },
                        out: {
                            ok: !!(result && result.ok),
                            text: result ? result.text : null,
                            data: result ? result.data : null,
                            error: result ? result.error : null,
                            code: result ? result.code : null,
                        },
                        ms: Math.round(performance.now() - toolStarted),
                    });
                    if (!result || !result.ok) {
                        row.error = (result && result.error) || 'agenda tool failed';
                        row.code = (result && result.code) || null;
                        row.errorCode = row.code;
                        state.error = row.error;
                        state.code = row.code;
                        state.errorCode = row.errorCode;
                        row.reply = templates.errorText(result || {});
                        // A failure the case asked for (the calendar bridge is
                        // missing) is an expectation, not a broken turn.
                        if (!item.expectErrorCode) {
                            rec.error(row.error, 'app');
                        }
                    } else {
                        const data = result.data || {};
                        row.type = data.type || args.type || null;
                        row.items = data.items || [];
                        row.when = data.when || null;
                        row.reply = result.text ||
                            templates.forTool(row.tool, args, result, ctx).text;
                    }
                    rec.step('reply', {
                        out: {
                            text: row.reply,
                            production: !result || !result.ok ? 'error-text' :
                                (result.text ? 'tool-text' : 'template'),
                        },
                    });
                }
            }
        }
        row.calendarSubscribed = calendarCalls.some(call => call.kind === 'subscribe');
        runChecks(rec, item, row);
    }

    rec.end({ ms: performance.now() - started, reply: row.reply });
    active = null;
    restoreCalendar();
    return { rec: rec, state: state };
}

// A live Clef call can miss its deadline or hit a rate limit. A monitor should
// retry that once instead of recording a transport blip as a product failure.
function isTransient(row) {
    const code = String(row.errorCode || row.code || '');
    if (code === 'deadline' || code === '429' || code === 'ETIMEDOUT' ||
        code === 'TIMEOUT' || code === 'ECONNRESET') {
        return true;
    }
    const text = String(row.error || '').toLowerCase();
    return text.indexOf('took too long') !== -1 ||
        text.indexOf('timed out') !== -1 ||
        text.indexOf('deadline') !== -1 ||
        text.indexOf('rate limit') !== -1 ||
        text.indexOf('429') !== -1 ||
        text.indexOf('network') !== -1;
}

// The case did not come out as a pass: a check failed, or the turn could not
// be completed at all.
function notPassed(rec) {
    return rec.verdict === 'error' || rec.checks.some(check => !check.ok);
}

const startedAt = new Date().toISOString();
const cases = [];

for (const item of probes) {
    let attempt = 1;
    let outcome = await runCase(item, attempt);
    while (notPassed(outcome.rec) && isTransient(outcome.state) && attempt <= RETRIES) {
        console.error('     ' + item.id + ': transient failure (' + outcome.state.error +
            '); retry ' + attempt + '/' + RETRIES);
        attempt++;
        outcome = await runCase(item, attempt);
    }
    cases.push(outcome.rec);
}

const { exitCode } = finishEval(EVAL_ID, {
    startedAt,
    cases,
    models: { clef: CLEF_MODEL, clairic: CLAIRIC_MODEL },
    only: ONLY,
    secrets: secretsFrom(creds),
});
process.exit(exitCode);
