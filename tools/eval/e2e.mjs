#!/usr/bin/env node
/**
 * End-to-end agent-loop timing.
 *
 * Runs every agent-facing prompt through engine.runTurn with real Clef,
 * Clairic, tools, Brave and chat, and records wall-clock time from the start of
 * the turn to the final reply. Questions, Multi, Context and both Pairs turns
 * are included; notes and catalog remain focused component checks.
 *
 * Usage:
 *   npm run eval:e2e
 *   npm run eval:e2e -- --dry
 *   npm run eval:e2e -- --only=q01,q08
 *   npm run eval:e2e -- --config=<path>
 */

import path from 'node:path';
import { createRequire } from 'node:module';
import { loadCredentials, ensureOutDir, OUT_DIR, die } from './config.mjs';
import { writeJsonReport } from './reports.mjs';
import { QUESTIONS, PAIRS, MULTI, CONTEXT } from './cases.mjs';

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

const QUIET = argv.includes('--quiet');
const rawLog = console.log;
if (QUIET) {
    console.log = function() {
        const first = String(arguments[0] || '');
        if (first.indexOf('[agent] ') === 0)
            return;
        rawLog.apply(console, arguments);
    };
}

function argValue(name, fallback) {
    const prefix = '--' + name + '=';
    const found = argv.find(arg => arg.startsWith(prefix));
    return found ? found.slice(prefix.length) : fallback;
}

const DRY = argv.includes('--dry');
const STRICT = argv.includes('--strict');
const ONLY = argValue('only', null);
const OUT_ARG = argValue('out', null);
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

globalThis.localStorage.setItem('oldLat', '25.0330');
globalThis.localStorage.setItem('oldLon', '121.5654');
globalThis.localStorage.setItem('oldLocationAt', String(Date.now()));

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

let activeStats = null;
let activeTrace = null;

const originalClef = cloudflare.clef;
const originalClairic = cloudflare.clairic;
const originalChat = cloudflare.chat;
const originalExecute = tools.execute;

function errorInfo(error) {
    if (!error) return null;
    return {
        message: error.message || String(error),
        code: error.code,
        status: error.status,
    };
}

function clefStage(questions) {
    if (questions && questions.answer_source) return 'controller';
    if (questions && questions.needs_resolution) {
        var seen = activeTrace && activeTrace.some(function(step) {
            return step.step === 'clef' && step.stage === 'preflight';
        });
        return seen ? 'router' : 'preflight';
    }
    if (questions && questions.tool) return 'router';
    return 'clef';
}

function clairicStage(fields) {
    if (fields && fields.window && fields.reference) return 'resolver';
    if (fields && fields.answer && fields.time) return 'controller-extract';
    return 'extract';
}

cloudflare.clef = function(state, questions, callback) {
    if (activeStats) activeStats.clef++;
    var stage = clefStage(questions);
    originalClef(state, questions, function(err, result) {
        if (activeTrace) {
            activeTrace.push({
                step: 'clef',
                stage: stage,
                state: state,
                questions: Object.keys(questions || {}),
                answers: result ? result.answers : null,
                error: errorInfo(err),
            });
        }
        callback(err, result);
    });
};

cloudflare.clairic = function(state, fields, referenceDate, callback) {
    if (activeStats) activeStats.clairic++;
    var stage = clairicStage(fields);
    originalClairic(state, fields, referenceDate, function(err, result) {
        if (activeTrace) {
            activeTrace.push({
                step: 'clairic',
                stage: stage,
                state: state,
                fields: Object.keys(fields || {}),
                answers: result ? result.answers : null,
                error: errorInfo(err),
            });
        }
        callback(err, result);
    });
};

cloudflare.chat = function(model, messages, toolSchemas, options, callback) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    }
    if (activeStats) activeStats.chat++;
    var record = {
        step: 'chat',
        model: model,
        messages: messages,
        tools: (toolSchemas || []).map(function(tool) { return tool.name; }),
        options: options || {},
    };
    return originalChat(model, messages, toolSchemas, options, function(err, response) {
        record.text = response ? response.text : '';
        record.toolCalls = response ? response.toolCalls : [];
        record.error = errorInfo(err);
        if (activeTrace) activeTrace.push(record);
        callback(err, response);
    });
};

tools.execute = function(name, args, ctx, callback) {
    if (activeStats) activeStats.tools.push(name);
    var record = { step: 'tool', name: name, args: args };
    originalExecute(name, args, ctx, function(result) {
        record.ok = !!(result && result.ok);
        record.error = result && result.error ? String(result.error) : null;
        record.source = result && result.data ? result.data.source : '';
        record.text = result ? String(result.text || '').slice(0, 2000) : '';
        record.data = result ? result.data : null;
        if (activeTrace) activeTrace.push(record);
        callback(result);
    });
};

function cases() {
    var out = [];
    for (const question of QUESTIONS) {
        out.push({ id: question.id, kind: 'question', prompt: question.text });
    }
    for (const item of MULTI) {
        out.push({ id: item.id, kind: 'multi', prompt: item.prompt });
    }
    for (const item of CONTEXT) {
        out.push({
            id: item.id,
            kind: 'context',
            prompt: item.prompt,
            prior: item.prior || [],
            longTurns: item.longTurns || 0,
        });
    }
    for (const pair of PAIRS) {
        out.push({
            id: pair.id,
            kind: 'pair',
            prompt: pair.q2,
            turns: [pair.q1, pair.q2],
        });
    }
    return out;
}

function selected(list) {
    if (!ONLY) return list;
    const ids = ONLY.split(',');
    return list.filter(item => ids.indexOf(item.id) !== -1);
}

function seed(item) {
    const threadId = history.clear();
    for (const turn of item.prior || []) {
        history.append(turn[0], turn[1]);
    }
    for (let i = 0; i < (item.longTurns || 0); i++) {
        history.append('user', 'Long prior question ' + i + ' ' + 'x'.repeat(440));
        history.append('assistant', 'Long prior answer ' + i + ' ' + 'y'.repeat(440));
    }
    return threadId;
}

function runTurn(prompt, threadId) {
    const stats = { clef: 0, clairic: 0, chat: 0, tools: [] };
    const trace = [];
    activeStats = stats;
    activeTrace = trace;
    const started = performance.now();
    return new Promise(resolve => engine.runTurn({
        prompt,
        threadId,
        done: (error, text) => resolve({
            prompt,
            error: error ? (error.message || String(error)) : null,
            reply: text || '',
            ms: Math.round(performance.now() - started),
            calls: stats,
            trace: trace,
        }),
    }));
}

const selectedCases = selected(cases());
if (!selectedCases.length) {
    die('no matching e2e cases: ' + ONLY);
}

if (DRY) {
    console.log('credentials: ' + source);
    for (const item of selectedCases) {
        console.log('  ' + item.id + ' [' + item.kind + '] ' +
            (item.turns ? item.turns.join(' -> ') : item.prompt));
    }
    process.exit(0);
}

const results = [];
for (const item of selectedCases) {
    const threadId = seed(item);
    const started = performance.now();
    const turns = [];
    const prompts = item.turns || [item.prompt];
    for (const prompt of prompts) {
        const turn = await runTurn(prompt, threadId);
        turns.push(turn);
        process.stdout.write('  ' + item.id + ' ' + (turn.error ? 'ERROR ' : '') +
            turn.ms + 'ms  ' + turn.reply.slice(0, 80) + '\n');
    }
    results.push({
        id: item.id,
        kind: item.kind,
        prompt: item.prompt,
        turns: turns,
        totalMs: Math.round(performance.now() - started),
    });
}

const failures = results.filter(item => item.turns.some(turn => turn.error));
console.log('');
console.log('case'.padEnd(20) + 'kind'.padEnd(10) + 'ms'.padStart(8) + '  reply');
console.log('-'.repeat(80));
for (const item of results) {
    const last = item.turns[item.turns.length - 1];
    console.log(item.id.padEnd(20) + item.kind.padEnd(10) +
        String(item.totalMs).padStart(8) + '  ' +
        last.reply.slice(0, 52));
}
console.log('');
console.log('total: ' + results.length + ' cases, ' +
    (failures.length ? failures.length + ' error(s)' : 'no errors'));

ensureOutDir();
const reportPath = OUT_ARG || path.join(OUT_DIR, 'e2e-report.json');
writeJsonReport(reportPath, {
    generatedAt: new Date().toISOString(),
    credentials: source,
    model: clay.CF_MODEL,
    cases: results,
});
console.log('report: ' + reportPath);

if (STRICT && failures.length) process.exit(1);
