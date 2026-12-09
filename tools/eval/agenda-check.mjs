#!/usr/bin/env node
/**
 * Agenda evaluation.
 *
 * Runs the production resolver and router with live Clef, then executes the
 * deterministic get_agenda tool against a seeded local reminder list and a
 * stubbed Calendar plugin. The cases check the scope rule (calendar questions
 * still include reminders; only an explicit reminder request filters), the
 * fused order, the calendar read/no-read decision, the calendar-failure
 * fallback, and the controls that keep public schedules and reminder creation
 * out of get_agenda (public schedules belong to web search).
 *
 * Usage:
 *   npm run eval:agenda
 *   npm run eval:agenda -- --only=ag-calendar-tomorrow,ag-reminders-only
 *   npm run eval:agenda -- --dry
 *   npm run eval:agenda -- --strict
 *   npm run eval:agenda -- --retries=0
 *   npm run eval:agenda -- --config=<path>
 *
 * Exit codes:
 *   0  all cases matched (or --strict was not set)
 *   1  --strict and a case failed
 */

import path from 'node:path';
import { createRequire } from 'node:module';
import { loadCredentials, ensureOutDir, OUT_DIR, die } from './config.mjs';
import { writeJsonReport } from './reports.mjs';
import { AGENDA } from './cases.mjs';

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
const RETRIES = Math.max(0, Number(argValue('retries', '1')) || 0);
const { creds, source } = loadCredentials(argValue('config', null));

const clay = {
    CF_ACCOUNT_ID: creds.cloudflareAccountId,
    CF_API_TOKEN: creds.cloudflareToken,
    CF_PAID_PLAN: creds.paid,
    CF_MODEL: creds.model,
    BRAVE_API_KEY: creds.braveKey,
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
        store.set('clay-settings', JSON.stringify(clay));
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

let calendarCalls = [];
let calendarMode = 'ok';
let calendarItems = [];

function calendarSubscribe(options) {
    calendarCalls.push({ kind: 'subscribe', category: options.category, item: options.item });
    if (calendarMode === 'denied') {
        if (options.onError) {
            options.onError({ code: 'PERMISSION_DENIED' });
        }
        return { unsubscribe() {} };
    }
    if (options.onData) {
        options.onData({ pluginUuid: 'eval-calendar', instances: calendarItems });
    }
    return {
        unsubscribe() {
            calendarCalls.push({ kind: 'unsubscribe' });
        },
    };
}

globalThis.Pebble = {
    listeners: {},
    sent: [],
    addEventListener() {},
    sendAppMessage() {},
    showSimpleNotificationOnPebble() {},
    subscribeToSource: calendarSubscribe,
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
const replies = require('../../src/pkjs/agent/replies.js');
const settings = require('../../src/pkjs/agent/settings.js');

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
    if (fields && fields.type) {
        return 'agenda-extract';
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
        return {
            error: resolved.err.message || String(resolved.err),
            errorCode: resolved.err.code || resolved.err.status || null,
        };
    }
    const resolution = resolved.value || {};
    const ctx = contextFor(prompt, resolution);
    let decision = resolution.decision;
    if (!decision && resolution.needed) {
        const state = engine.buildTurnState(ctx.resolvedPrompt, ctx.relevantContext, ctx);
        const routed = await run(callback => router.decide(state, tools.criteria(), callback));
        if (routed.err) {
            return {
                error: routed.err.message || String(routed.err),
                errorCode: routed.err.code || routed.err.status || null,
                resolution,
                ctx,
            };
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

function tomorrowAt(hour, minute) {
    const date = new Date();
    date.setDate(date.getDate() + 1);
    date.setHours(hour, minute || 0, 0, 0);
    return date.getTime();
}

function startOf(item) {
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
    store.set('ta.reminders', JSON.stringify((item.remind || []).map(reminderFixture)));
}

function restoreCalendar() {
    globalThis.Pebble.subscribeToSource = calendarSubscribe;
}

function check(item, row) {
    const failures = [];
    if (item.expectTool && row.tool !== item.expectTool) {
        failures.push('tool=' + (row.tool || '-'));
    }
    if (item.control) {
        return failures;
    }
    if (row.error && !item.expectErrorCode) {
        failures.push('error=' + row.error);
        return failures;
    }
    if (item.expectErrorCode) {
        if (row.code !== item.expectErrorCode) {
            failures.push('code=' + (row.code || '-'));
        }
        return failures;
    }
    if (item.expectType && row.type !== item.expectType) {
        failures.push('type=' + (row.type || '-'));
    }
    if (item.expectFocus &&
        !(row.extracted && row.extracted.args && row.extracted.args.focus)) {
        failures.push('focus missing');
    }
    if (Object.prototype.hasOwnProperty.call(item, 'expectWindow') &&
        row.windowKind !== item.expectWindow) {
        failures.push('window=' + (row.windowKind || '-'));
    }
    if (typeof item.expectItems === 'number' && row.items.length !== item.expectItems) {
        failures.push('items=' + row.items.length);
    }
    if (item.expectCalendarCalls === 0 && row.calendarSubscribed) {
        failures.push('read the calendar');
    }
    if (item.expectCalendarCalls === 1 && !row.calendarSubscribed) {
        failures.push('did not read the calendar');
    }
    const reply = String(row.reply || '');
    for (const needle of item.expectContains || []) {
        if (reply.indexOf(needle) === -1) {
            failures.push('reply lacks "' + needle + '"');
        }
    }
    for (const needle of item.expectAbsent || []) {
        if (reply.indexOf(needle) !== -1) {
            failures.push('reply has "' + needle + '"');
        }
    }
    if (item.expectOrder && item.expectOrder.length) {
        let at = -1;
        for (const token of item.expectOrder) {
            const index = reply.indexOf(token, at + 1);
            if (index === -1) {
                failures.push('order missing "' + token + '"');
                break;
            }
            at = index;
        }
    }
    if (item.expectReplyKind) {
        const family = replies.lists[item.expectReplyKind];
        if (!family || family.indexOf(reply) === -1) {
            failures.push('reply is not a ' + item.expectReplyKind + ' acknowledgement');
        }
    }
    return failures;
}

function itemLine(item) {
    return [
        item.kind,
        item.allDay ? 'all-day' : '',
        item.title,
        new Date(item.start).toISOString(),
        item.location || '',
    ].filter(Boolean).join(' | ');
}

const probes = selected(AGENDA);
if (!probes.length) {
    die('no matching agenda cases: ' + ONLY);
}

console.log('credentials: ' + source);
console.log('chat model (not called by this probe): ' + creds.model);
console.log('clef: production routing and window resolution');
console.log('clairic: fills type/focus for calendar questions; reminder-only queries use the prompt');
console.log('cases: ' + probes.map(item => item.id).join(', '));
console.log('');

if (DRY) {
    for (const item of probes) {
        console.log(item.id + '  "' + item.prompt + '"');
        if (item.expect) {
            console.log('    expect: ' + item.expect);
        }
    }
    process.exit(0);
}

async function runCase(item) {
    prepareCase(item);
    resetStats();
    const started = performance.now();
    const routed = await route(item.prompt);
    const row = {
        id: item.id,
        prompt: item.prompt,
        expect: item.expect || '',
        tool: null,
        kind: null,
        resolvedPrompt: item.prompt,
        windowKind: null,
        reference: null,
        type: null,
        items: [],
        reply: '',
        code: null,
        error: null,
        errorCode: null,
        extracted: null,
        calendarCalls: [],
        calendarSubscribed: false,
        clef: 0,
        clairicCalls: 0,
        ms: 0,
        traces: [],
        failures: [],
    };

    if (routed.error) {
        row.error = routed.error;
        row.errorCode = routed.errorCode || null;
    } else {
        const decision = routed.decision || {};
        const ctx = routed.ctx;
        row.tool = decision.tool || null;
        row.kind = decision.kind || null;
        row.resolvedPrompt = ctx.resolvedPrompt;
        row.windowKind = ctx.timeWindow ? ctx.timeWindow.kind : null;
        row.reference = ctx.resolvedFacts ? (ctx.resolvedFacts.reference || null) : null;

        if (item.control) {
            // Route-only control; no tool execution.
        } else if (!row.tool) {
            row.error = 'no tool chosen';
        } else {
            const tool = tools.get(row.tool);
            if (!tool) {
                row.error = 'tool unavailable: ' + row.tool;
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
                    const extracted = await run(callback =>
                        extract.run(tool, extractStateFor(decision, ctx), callback));
                    if (extracted.err) {
                        row.error = extracted.err.message || String(extracted.err);
                        row.errorCode = extracted.err.code || extracted.err.status || null;
                    } else {
                        const extraction = extracted.value || {};
                        args = extraction.args || {};
                        issues = extraction.issues || [];
                    }
                }
                row.extracted = { args: args, issues: issues };
                row.type = args.type || null;
                if (!row.error) {
                    const result = await runTool(callback =>
                        tools.execute(row.tool, args, ctx, callback));
                    if (!result || !result.ok) {
                        row.error = (result && result.error) || 'agenda tool failed';
                        row.code = (result && result.code) || null;
                        row.errorCode = row.code;
                        row.reply = templates.errorText(result || {});
                    } else {
                        const data = result.data || {};
                        row.type = data.type || args.type || null;
                        row.items = data.items || [];
                        row.reply = result.text ||
                            templates.forTool(row.tool, args, result, ctx).text;
                    }
                }
            }
        }
    }

    row.calendarCalls = calendarCalls.slice();
    row.calendarSubscribed = calendarCalls.some(call => call.kind === 'subscribe');
    row.clef = stats.clef;
    row.clairicCalls = stats.clairic;
    row.ms = Math.round(performance.now() - started);
    row.traces = stats.traces;
    row.failures = check(item, row);
    restoreCalendar();
    return row;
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

const rows = [];
let failures = 0;

for (const item of probes) {
    let row = await runCase(item);
    let attempt = 1;
    while (row.failures.length && isTransient(row) && attempt <= RETRIES) {
        console.log('     ' + item.id + ': transient failure (' + row.error +
            '); retry ' + attempt + '/' + RETRIES);
        row = await runCase(item);
        attempt++;
    }
    row.attempts = attempt;
    if (row.failures.length) {
        failures++;
    }
    rows.push(row);

    const flag = row.failures.length ? 'FAIL' : 'ok  ';
    const reply = (row.reply || row.error || '').replace(/\s+/g, ' ').slice(0, 90);
    console.log(flag + ' ' + row.id + (attempt > 1 ? ' (attempt ' + attempt + ')' : ''));
    console.log('     prompt: ' + row.prompt);
    console.log('     tool=' + (row.tool || '-') +
        ' type=' + (row.type || '-') +
        ' window=' + (row.windowKind || '-') +
        ' ref=' + (row.reference || '-') +
        ' items=' + row.items.length +
        ' calendar=' + (row.calendarSubscribed ? 'read' : 'skipped') +
        ' calls=' + row.clef + 'c/' + row.clairicCalls + 'r' +
        ' ' + row.ms + 'ms');
    console.log('     reply: ' + reply);
    if (row.extracted && row.extracted.args) {
        console.log('     args: ' + JSON.stringify(row.extracted.args) +
            (row.extracted.issues.length ?
                ' issues=' + row.extracted.issues.map(issue => issue.field).join(',') : ''));
    }
    if (row.items.length) {
        console.log('     items: ' + row.items.map(itemLine).join(' || '));
    }
    if (row.failures.length) {
        console.log('     FAIL: ' + row.failures.join(', '));
    }
}

console.log('');
console.log(failures + '/' + rows.length + ' case(s) failed.');
const reportPath = path.join(OUT_DIR, 'agenda-report.json');
ensureOutDir();
writeJsonReport(reportPath, {
    generatedAt: new Date().toISOString(),
    family: 'agenda',
    credentials: source,
    chatModel: creds.model,
    extractor: 'deterministic type from the prompt; Clairic fallback',
    cases: rows,
    failures: failures,
});
console.log('report: ' + reportPath);

if (STRICT && failures) {
    process.exit(1);
}
