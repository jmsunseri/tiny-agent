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
 * Usage:
 *   npm run eval:timer
 *   npm run eval:timer -- --only=t-clock-8am,t-duration-10m
 *   npm run eval:timer -- --dry
 *   npm run eval:timer -- --strict
 *   npm run eval:timer -- --config=<path>
 *
 * Exit codes:
 *   0  all cases matched (or --strict was not set)
 *   1  --strict and a case failed
 */

import path from 'node:path';
import { createRequire } from 'node:module';
import { loadCredentials, ensureOutDir, OUT_DIR, die } from './config.mjs';
import { writeJsonReport } from './reports.mjs';
import { TIMER } from './cases.mjs';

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

const clay = {
    CF_ACCOUNT_ID: creds.cloudflareAccountId,
    CF_API_TOKEN: creds.cloudflareToken,
    CF_PAID_PLAN: creds.paid,
    CF_MODEL: creds.model,
    BRAVE_API_KEY: creds.braveKey,
    TIMER_ON_PHONE: false,
    ALARM_ON_PHONE: false,
};

const store = new Map([['clay-settings', JSON.stringify(clay)]]);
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

let phoneCapture = [];
globalThis.Pebble = {
    listeners: {},
    sent: [],
    addEventListener() {},
    sendAppMessage() {},
    showSimpleNotificationOnPebble() {},
    invokeAction(request) {
        phoneCapture.push(request);
        return Promise.resolve({ ok: true });
    },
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
    const capture = { target: target, title: title || '', sub: sub || '' };
    if (kind === 'timer') {
        timerCapture = capture;
    } else {
        alarmCapture = capture;
    }
    callback({ ok: true, data: { id: 'eval-' + kind } });
};

function setCaseSettings(item) {
    const next = Object.assign({}, clay, item.settings || {});
    store.set('clay-settings', JSON.stringify(next));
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
    if (fields && (fields.ends_at || fields.duration_seconds || fields.minute || fields.time)) {
        return 'timer-extract';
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

function checkDestination(item, row, failures) {
    if (!item.expectDestination) {
        return;
    }
    if (row.destination !== item.expectDestination) {
        failures.push('destination=' + (row.destination || '-'));
    }
    if (item.expectDestination === 'phone') {
        if (row.wroteWatch) {
            failures.push('used watch path');
        }
        if (!row.phoneCall) {
            failures.push('phone path missing');
        }
    } else {
        if (row.phoneCall) {
            failures.push('used phone path');
        }
        if (!row.wroteWatch) {
            failures.push('watch path missing');
        }
    }
}

function checkTimer(item, row, failures) {
    const args = row.extracted && row.extracted.args ? row.extracted.args : {};

    if (item.expectMode) {
        const mode = String(args.mode || '').toLowerCase();
        if (mode !== item.expectMode) {
            failures.push('mode=' + (mode || '-'));
        }
    }

    if (typeof item.expectDuration === 'number') {
        if (Number(args.duration_seconds) !== item.expectDuration) {
            failures.push('duration=' + (args.duration_seconds == null ? '-' : args.duration_seconds));
        }
        if (row.seconds !== item.expectDuration) {
            failures.push('seconds=' + (row.seconds == null ? '-' : row.seconds));
        }
        return;
    }

    if (!item.expectClock) {
        return;
    }
    const expected = expectedClock(item);
    if (!args.ends_at) {
        failures.push('missing ends_at');
    } else {
        const extracted = localClock(args.ends_at);
        if (!extracted) {
            failures.push('bad ends_at');
        } else if (extracted.hour !== expected.hour) {
            failures.push('ends_at hour=' + extracted.hour);
        }
    }
    if (typeof item.expectMinute === 'number') {
        if (Number(args.minute) !== item.expectMinute) {
            failures.push('minute=' + (args.minute == null ? '-' : args.minute));
        }
    } else if (args.minute != null && Number(args.minute) !== 0) {
        failures.push('minute=' + args.minute);
    }
    if (!row.endsAt) {
        failures.push('missing result ends_at');
    } else {
        const target = new Date(row.endsAt);
        const targetClock = localClock(row.endsAt);
        if (!targetClock) {
            failures.push('bad result ends_at');
        } else if (targetClock.hour !== expected.hour || targetClock.minute !== expected.minute) {
            failures.push('result clock=' + targetClock.hour + ':' + targetClock.minute);
        }
        if (row.now && !isNaN(target.getTime())) {
            const expectedSeconds = Math.max(
                1,
                Math.ceil((target.getTime() - new Date(row.now).getTime()) / 1000) - 2
            );
            if (typeof row.seconds !== 'number' || Math.abs(row.seconds - expectedSeconds) > 2) {
                failures.push('seconds=' + (row.seconds == null ? '-' : row.seconds) +
                    ' expected~' + expectedSeconds);
            }
        }
    }
}

function checkAlarm(item, row, failures) {
    const args = row.extracted && row.extracted.args ? row.extracted.args : {};
    if (!item.expectClock) {
        return;
    }
    const expected = expectedClock(item);
    if (!args.time) {
        failures.push('missing time');
    } else {
        const extracted = localClock(args.time);
        if (!extracted) {
            failures.push('bad time');
        } else if (extracted.hour !== expected.hour) {
            failures.push('time hour=' + extracted.hour);
        }
    }
    if (typeof item.expectMinute === 'number') {
        if (Number(args.minute) !== item.expectMinute) {
            failures.push('minute=' + (args.minute == null ? '-' : args.minute));
        }
    } else if (args.minute != null && Number(args.minute) !== 0) {
        failures.push('minute=' + args.minute);
    }
    if (!row.endsAt) {
        failures.push('missing result time');
    } else {
        const targetClock = localClock(row.endsAt);
        if (!targetClock) {
            failures.push('bad result time');
        } else if (targetClock.hour !== expected.hour || targetClock.minute !== expected.minute) {
            failures.push('result clock=' + targetClock.hour + ':' + targetClock.minute);
        }
    }
}

function check(item, row) {
    const failures = [];
    if (item.expectTool && row.tool !== item.expectTool) {
        failures.push('tool=' + (row.tool || '-'));
    }
    if (item.control) {
        return failures;
    }
    if (row.error) {
        failures.push('error=' + row.error);
        return failures;
    }
    // The reply names a device only when the item went to the non-default one.
    // An exact string is the point: a default timer that says "on your watch"
    // must fail, not merely mention the right number of minutes.
    if (item.expectReply && row.reply !== item.expectReply) {
        failures.push('reply=' + JSON.stringify(row.reply || ''));
    }
    if (row.tool === 'set_timer') {
        checkTimer(item, row, failures);
    } else if (row.tool === 'set_alarm') {
        checkAlarm(item, row, failures);
    }
    checkDestination(item, row, failures);
    return failures;
}

const probes = selected(TIMER);
if (!probes.length) {
    die('no matching timer cases: ' + ONLY);
}

console.log('credentials: ' + source);
console.log('chat model (not called by this probe): ' + creds.model);
console.log('clef: production routing');
console.log('clairic: production timer/alarm extraction');
console.log('cases: ' + probes.map(item => item.id).join(', '));
console.log('');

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

const rows = [];
let failures = 0;

for (const item of probes) {
    const prompt = item.prompt;
    setCaseSettings(item);
    resetStats();
    timerCapture = null;
    alarmCapture = null;
    phoneCapture = [];
    const started = performance.now();
    const routed = await route(prompt);
    const row = {
        id: item.id,
        prompt: prompt,
        expect: item.expect || '',
        settings: item.settings || {},
        tool: null,
        kind: null,
        resolvedPrompt: prompt,
        extracted: null,
        seconds: null,
        endsAt: null,
        destination: null,
        phoneCall: null,
        wroteWatch: false,
        now: null,
        reply: '',
        clef: 0,
        clairicCalls: 0,
        ms: 0,
        traces: [],
        failures: [],
        error: null,
    };

    if (routed.error) {
        row.error = routed.error;
    } else {
        const decision = routed.decision || {};
        const ctx = routed.ctx;
        row.tool = decision.tool || null;
        row.kind = decision.kind || null;
        row.resolvedPrompt = ctx.resolvedPrompt;

        if (item.control) {
            // Route-only control; no tool execution.
        } else if (row.tool === 'set_timer' || row.tool === 'set_alarm') {
            const tool = row.tool === 'set_timer' ? setTimerTool : setAlarmTool;
            const extracted = await run(callback =>
                extract.run(tool, extractStateFor(decision, ctx), callback));
            if (extracted.err) {
                row.error = extracted.err.message || String(extracted.err);
            } else {
                const extraction = extracted.value || {};
                const args = extraction.args || {};
                row.extracted = {
                    args: args,
                    issues: extraction.issues || [],
                    truncated: !!extraction.truncated,
                };
                if (row.tool === 'set_timer') {
                    row.now = new Date().toISOString();
                }
                const result = await runTool(callback =>
                    tools.execute(row.tool, args, ctx, callback));
                if (!result || !result.ok) {
                    row.error = (result && result.error) || (row.tool + ' tool failed');
                    row.reply = row.error;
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
                }
            }
        } else {
            row.error = 'routed to ' + (row.tool || row.kind || 'chat');
        }
    }

    row.clef = stats.clef;
    row.clairicCalls = stats.clairic;
    row.ms = Math.round(performance.now() - started);
    row.traces = stats.traces;
    row.failures = check(item, row);
    if (row.failures.length) {
        failures++;
    }
    rows.push(row);

    const flag = row.failures.length ? 'FAIL' : 'ok  ';
    const reply = (row.reply || row.error || '').replace(/\s+/g, ' ').slice(0, 80);
    console.log(flag + ' ' + row.id);
    console.log('     prompt: ' + row.prompt);
    console.log('     tool=' + (row.tool || '-') +
        ' destination=' + (row.destination || '-') +
        ' seconds=' + (row.seconds == null ? '-' : row.seconds) +
        ' ends_at=' + (row.endsAt || '-') +
        ' calls=' + row.clef + 'c/' + row.clairicCalls + 'r' +
        ' ' + row.ms + 'ms');
    console.log('     reply: ' + reply);
    if (row.extracted && row.extracted.args) {
        console.log('     extracted: mode=' + (row.extracted.args.mode || '-') +
            ' duration=' + (row.extracted.args.duration_seconds || '-') +
            ' ends_at=' + (row.extracted.args.ends_at || '-') +
            ' time=' + (row.extracted.args.time || '-') +
            ' minute=' + (row.extracted.args.minute == null ? '-' : row.extracted.args.minute) +
            ' destination=' + (row.extracted.args.destination || '-'));
    }
    if (row.failures.length) {
        console.log('     FAIL: ' + row.failures.join(', '));
    }
}

console.log('');
console.log(failures + '/' + rows.length + ' case(s) failed.');
const reportPath = path.join(OUT_DIR, 'timer-report.json');
ensureOutDir();
writeJsonReport(reportPath, {
    generatedAt: new Date().toISOString(),
    family: 'timer',
    credentials: source,
    chatModel: creds.model,
    extractor: 'Clairic (production timer and alarm fields)',
    cases: rows,
    failures: failures,
});
console.log('report: ' + reportPath);

if (STRICT && failures) {
    process.exit(1);
}
