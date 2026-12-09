#!/usr/bin/env node
/**
 * Event lookup evaluation.
 *
 * Runs the production agent turn with live Clef, Clairic, Brave and the web
 * search pipeline. Event questions must route to websearch, a structured
 * schedule page must yield a future event, and a snippet fallback must never
 * answer "next" with a date that has already passed.
 *
 * Usage:
 *   npm run eval:events
 *   npm run eval:events -- --only=ev-saints-next,ev-pearl-jam
 *   npm run eval:events -- --dry
 *   npm run eval:events -- --strict
 *   npm run eval:events -- --config=<path>
 */

import path from 'node:path';
import { createRequire } from 'node:module';
import { loadCredentials, ensureOutDir, OUT_DIR, die } from './config.mjs';
import { writeJsonReport } from './reports.mjs';
import { EVENTS } from './cases.mjs';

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
const STRICT = argv.includes('--strict');
const { creds, source } = loadCredentials(argValue('config', null));

const EVAL_LAT = 25.0330;
const EVAL_LON = 121.5654;

const clay = {
    CF_ACCOUNT_ID: creds.cloudflareAccountId,
    CF_API_TOKEN: creds.cloudflareToken,
    CF_PAID_PLAN: creds.paid,
    CF_MODEL: creds.model,
    BRAVE_API_KEY: creds.braveKey,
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
        store.set('clay-settings', JSON.stringify(clay));
    },
};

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

const engine = require('../../src/pkjs/agent/engine.js');
const history = require('../../src/pkjs/agent/history.js');
const cloudflare = require('../../src/pkjs/agent/cloudflare.js');
const tools = require('../../src/pkjs/agent/tools/index.js');

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH_PATTERN = MONTHS.join('|');

let activeStats = null;
let activeTrace = null;

const baseClef = cloudflare.clef;
const baseClairic = cloudflare.clairic;
const baseChat = cloudflare.chat;
const baseExecute = tools.execute;

function errorInfo(error) {
    if (!error) {
        return null;
    }
    return {
        message: error.message || String(error),
        code: error.code,
        status: error.status,
    };
}

function clefStage(questions) {
    if (questions && questions.answer_source) {
        return 'controller';
    }
    if (questions && questions.needs_resolution) {
        return 'preflight';
    }
    if (questions && questions.tool) {
        return 'router';
    }
    return 'clef';
}

cloudflare.clef = function(state, questions, callback) {
    if (activeStats) activeStats.clef++;
    const stage = clefStage(questions);
    return baseClef(state, questions, function(err, result) {
        if (activeTrace) {
            activeTrace.push({
                step: 'clef',
                stage: stage,
                answers: result ? result.answers : null,
                error: errorInfo(err),
            });
        }
        callback(err, result);
    });
};

cloudflare.clairic = function(state, fields, referenceDate, callback) {
    if (activeStats) activeStats.clairic++;
    return baseClairic(state, fields, referenceDate, function(err, result) {
        if (activeTrace) {
            activeTrace.push({
                step: 'clairic',
                fields: fields ? Object.keys(fields) : [],
                answers: result ? result.answers : null,
                error: errorInfo(err),
            });
        }
        callback(err, result);
    });
};

cloudflare.chat = function(model, messages, schemas, options, callback) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    }
    if (activeStats) activeStats.chat++;
    return baseChat(model, messages, schemas, options, function(err, response) {
        if (activeTrace) {
            activeTrace.push({
                step: 'chat',
                text: response ? String(response.text || '').slice(0, 800) : '',
                tools: response && response.toolCalls ? response.toolCalls.map(item => item.name) : [],
                error: errorInfo(err),
            });
        }
        callback(err, response);
    });
};

tools.execute = function(name, args, ctx, callback) {
    if (activeStats) activeStats.tools.push(name);
    const record = {
        step: 'tool',
        name: name,
        args: args,
    };
    return baseExecute(name, args, ctx, function(result) {
        record.ok = !!(result && result.ok);
        record.error = result && result.error ? String(result.error) : null;
        record.source = result && result.data ? result.data.source : '';
        record.text = result ? String(result.text || '').slice(0, 1200) : '';
        record.data = result ? result.data : null;
        if (activeTrace) activeTrace.push(record);
        callback(result);
    });
};

function selected(list) {
    if (!ONLY) {
        return list;
    }
    const ids = ONLY.split(',');
    return list.filter(item => ids.indexOf(item.id) !== -1);
}

function runTurn(prompt, threadId) {
    const stats = { clef: 0, clairic: 0, chat: 0, tools: [] };
    const trace = [];
    activeStats = stats;
    activeTrace = trace;
    const started = performance.now();
    return new Promise(resolve => engine.runTurn({
        prompt: prompt,
        threadId: threadId,
        done: (error, text) => resolve({
            prompt: prompt,
            error: error ? (error.message || String(error)) : null,
            reply: text || '',
            ms: Math.round(performance.now() - started),
            calls: stats,
            trace: trace,
        }),
    }));
}

function containsAny(text, words) {
    const value = String(text || '').toLowerCase();
    return (words || []).some(word => value.indexOf(String(word).toLowerCase()) !== -1);
}

function startOfToday() {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
}

function replyDates(text) {
    const value = String(text || '');
    const out = [];
    const monthDay = new RegExp(
        '\\b(' + MONTH_PATTERN + ')\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?' +
        '(?:,?\\s+(\\d{4}))?\\b',
        'gi'
    );
    let match;
    while ((match = monthDay.exec(value)) !== null) {
        const monthText = match[1].toLowerCase();
        const parsedMonth = MONTHS.findIndex(item =>
            item.toLowerCase() === monthText ||
            item.toLowerCase().indexOf(monthText.slice(0, 3)) === 0);
        if (parsedMonth < 0) {
            continue;
        }
        const year = Number(match[3] || new Date().getFullYear());
        const timestamp = Date.UTC(year, parsedMonth, Number(match[2]), 12);
        out.push({ text: match[0], timestamp: timestamp, dated: !!match[3] });
    }
    const iso = /\b(\d{4}-\d{2}-\d{2})\b/g;
    while ((match = iso.exec(value)) !== null) {
        const timestamp = Date.parse(match[1] + 'T12:00:00Z');
        if (!isNaN(timestamp)) {
            out.push({ text: match[1], timestamp: timestamp, dated: true });
        }
    }
    return out;
}

function eventFromTrace(trace) {
    for (const step of trace || []) {
        if (step.step === 'tool' && step.data && step.data.event) {
            return step.data.event;
        }
    }
    return null;
}

function check(item, turns) {
    const failures = [];
    const first = turns[0] || {};
    const tools = (first.calls && first.calls.tools) || [];
    if (item.expectTool && tools.indexOf(item.expectTool) === -1) {
        failures.push('tool=' + (tools.join(',') || '-'));
    }
    if (item.expectReplyAny && !containsAny(first.reply, item.expectReplyAny)) {
        failures.push('reply missing any of ' + item.expectReplyAny.join(', '));
    }
    if (item.expectReplyAbsent && containsAny(first.reply, item.expectReplyAbsent)) {
        failures.push('reply contains a later event: ' + item.expectReplyAbsent.join(', '));
    }
    if (item.expectReplyAny && /could you clarify|not sure which/i.test(first.reply || '')) {
        failures.push('reply asked for clarification');
    }
    const event = eventFromTrace(first.trace);
    if (item.expectEvent) {
        if (!event) {
            failures.push('no structured event');
        } else if (!(event.when > startOfToday())) {
            failures.push('structured event is not in the future');
        }
    }
    if (item.expectNoPastDate) {
        const past = replyDates(first.reply)
            .filter(date => date.dated && date.timestamp < startOfToday());
        if (past.length) {
            failures.push('reply used a past date: ' + past.map(date => date.text).join(', '));
        }
        if (event && event.when < startOfToday()) {
            failures.push('event data is in the past');
        }
    }
    if (item.followUp) {
        const second = turns[1] || {};
        if (item.expectFollowupAny &&
            !containsAny(second.reply, item.expectFollowupAny)) {
            failures.push('follow-up missing any of ' + item.expectFollowupAny.join(', '));
        }
        if (/could you clarify|not sure which/i.test(second.reply || '')) {
            failures.push('follow-up asked for clarification');
        }
    }
    return failures;
}

const probes = selected(EVENTS);
if (!probes.length) {
    die('no matching event cases: ' + ONLY);
}

console.log('credentials: ' + source);
console.log('chat model (used by synthesis): ' + creds.model);
console.log('cases: ' + probes.map(item => item.id).join(', '));
console.log('');

if (DRY) {
    for (const item of probes) {
        console.log(item.id + '  "' + item.prompt + '"');
        if (item.followUp) {
            console.log('    follow-up: ' + item.followUp);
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
    // The page cache is an optimization for the phone. The eval should see the
    // live page, not a result from the previous case or run.
    localStorage.removeItem('ta.pagecache');
    let threadId = history.clear();
    const turns = [];
    turns.push(await runTurn(item.prompt, threadId));
    if (item.followUp) {
        turns.push(await runTurn(item.followUp, threadId));
    }
    const row = {
        id: item.id,
        prompt: item.prompt,
        followUp: item.followUp || '',
        expect: item.expect || '',
        turns: turns,
        failures: check(item, turns),
    };
    if (row.failures.length) {
        failures++;
    }
    rows.push(row);
    const first = turns[0];
    const flag = row.failures.length ? 'FAIL' : 'ok  ';
    console.log(flag + ' ' + row.id);
    console.log('     prompt: ' + item.prompt);
    console.log('     tools=' + (first.calls.tools.join(',') || '-') +
        ' calls=' + first.calls.clef + 'c/' + first.calls.clairic + 'r/' +
        first.calls.chat + 'm ' + first.ms + 'ms');
    console.log('     reply: ' + first.reply.replace(/\s+/g, ' ').slice(0, 160));
    if (item.followUp) {
        const second = turns[1];
        console.log('     follow-up: ' + second.reply.replace(/\s+/g, ' ').slice(0, 160));
    }
    if (row.failures.length) {
        console.log('     FAIL: ' + row.failures.join(', '));
    }
}

console.log('');
console.log(failures + '/' + rows.length + ' case(s) failed.');

ensureOutDir();
const outputPath = path.join(OUT_DIR, 'events-report.json');
writeJsonReport(outputPath, {
    generatedAt: new Date().toISOString(),
    family: 'events',
    credentials: source,
    chatModel: creds.model,
    cases: rows,
    failures: failures,
});
console.log('report: ' + outputPath);

if (STRICT && failures) {
    process.exit(1);
}
