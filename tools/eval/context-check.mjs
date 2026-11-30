#!/usr/bin/env node
/**
 * Context-disclosure end-to-end eval.
 *
 * Runs the production engine with real Brave, Clef, Clairic, chat and tools.
 * The only fixture is the seeded conversation history. Every captured model
 * payload is checked for a sentinel that belongs to an earlier turn, and the
 * controller/history payloads get deterministic size checks.
 *
 * Usage:
 *   npm run eval:context
 *   npm run eval:context -- --dry
 *   npm run eval:context -- --only=ctx-clean,ctx-relative
 *   npm run eval:context -- --strict
 *   npm run eval:context -- --config=<path>
 */

import path from 'node:path';
import { createRequire } from 'node:module';
import { loadCredentials, ensureOutDir, OUT_DIR, die } from './config.mjs';
import { writeJsonReport } from './reports.mjs';
import { CONTEXT } from './cases.mjs';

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

const DRY = argv.includes('--dry');
const STRICT = argv.includes('--strict');
const ONLY = argValue('only', null);
const { creds, source } = loadCredentials(argValue('config', null));

const selectedCases = ONLY ?
    CONTEXT.filter(item => ONLY.split(',').indexOf(item.id) !== -1) :
    CONTEXT;
if (!selectedCases.length) {
    die('no matching context cases: ' + ONLY);
}

const MAX_PREFLIGHT_CHARS = 3500;
const MAX_CONTROLLER_CHARS = 3200;
const MAX_CONTROLLER_DUPLICATES = 0;

if (DRY) {
    console.log('credentials: ' + source);
    console.log('cases: ' + selectedCases.map(item => item.id).join(', '));
    console.log('preflight budget: ' + MAX_PREFLIGHT_CHARS + ' chars');
    console.log('controller budget: ' + MAX_CONTROLLER_CHARS + ' chars');
    for (const item of selectedCases) {
        console.log('  ' + item.id + '  "' + item.prompt + '"');
        console.log('    ' + item.expect);
    }
    process.exit(0);
}

// The app reads credentials from Clay settings, so give it the same values
// the eval config holds. Nothing is printed.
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

// A cached location makes engine.runTurn skip its geolocation request.
globalThis.localStorage.setItem('oldLat', '25.0330');
globalThis.localStorage.setItem('oldLon', '121.5654');
globalThis.localStorage.setItem('oldLocationAt', String(Date.now()));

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
const controller = require('../../src/pkjs/agent/controller.js');
const tools = require('../../src/pkjs/agent/tools/index.js');

let activeCase = null;
const records = [];

function count(text, needle) {
    if (!needle) return 0;
    return String(text).split(needle).length - 1;
}

function record(kind, stage, text) {
    const value = String(text || '');
    records.push({
        case: activeCase,
        kind,
        stage,
        chars: value.length,
        sentinel: count(value, activeCase ? String(activeCase.sentinel || '') : ''),
        preview: value.slice(0, 240),
    });
}

const originalClef = cloudflare.clef;
const originalClairic = cloudflare.clairic;
const originalChat = cloudflare.chat;
const originalExecute = tools.execute;

function clefStage(questions) {
    if (questions && questions.answer_source) return 'controller';
    if (questions && questions.needs_resolution) {
        // The first combined call is the preflight; later calls with the same
        // resolution questions are the second router pass.
        const seen = records.some(entry => entry.case === activeCase && entry.stage === 'preflight');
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
    record('clef', clefStage(questions), state);
    originalClef(state, questions, callback);
};

cloudflare.clairic = function(state, fields, referenceDate, callback) {
    record('clairic', clairicStage(fields), state);
    originalClairic(state, fields, referenceDate, callback);
};

cloudflare.chat = function(model, messages, toolSchemas, options, callback) {
    const text = JSON.stringify(messages || []);
    record('chat', 'chat', text);
    return originalChat.apply(null, arguments);
};

tools.execute = function(name, args, ctx, callback) {
    originalExecute(name, args, ctx, function(result) {
        const sourceName = result && result.data && result.data.source ?
            result.data.source : (result && result.ok ? 'ok' : 'error');
        records.push({
            case: activeCase,
            kind: 'tool',
            stage: 'tool',
            chars: 0,
            sentinel: 0,
            preview: name + ':' + sourceName,
        });
        callback(result);
    });
};

function seedCase(item) {
    const threadId = history.clear();
    if (item.prior) {
        for (const turn of item.prior) {
            history.append(turn[0], turn[1]);
        }
    }
    if (item.longTurns) {
        for (let i = 0; i < item.longTurns; i++) {
            const last = i === item.longTurns - 1;
            history.append('user', 'Long prior question ' + i + ' ' + 'x'.repeat(440));
            history.append('assistant',
                (last ? item.sentinel + ' ' : '') +
                'Long prior answer ' + i + ' ' + 'y'.repeat(440));
        }
    }
    return threadId;
}

function runTurn(prompt, threadId) {
    return new Promise(resolve => engine.runTurn({
        prompt,
        threadId,
        done: (error, text) => resolve({ error, text }),
    }));
}

function verdict(item, entry) {
    if (entry.stage === 'preflight') return 'ALLOW';
    if (entry.stage === 'tool') return 'INFO';
    if (item.expectContext) {
        if (entry.stage === 'chat' && entry.sentinel !== 1) return 'DUP';
        if (entry.sentinel > 1) return 'DUP';
        return entry.sentinel === 1 ? 'OK' : 'PASS';
    }
    return entry.sentinel === 0 ? 'PASS' : 'LEAK';
}

function controllerCheck() {
    const results = [];
    for (let i = 1; i <= 10; i++) {
        const token = 'T' + String(i).padStart(2, '0');
        results.push({
            title: 'Result ' + i,
            description: token + ' ' + 'z'.repeat(600),
        });
    }
    const payload = { results };
    const state = controller.stateFor(
        { prompt: 'Do they play today?' },
        { name: 'websearch' },
        payload
    );
    const questions = controller.buildQuestions(payload);
    const combined = state + JSON.stringify(questions);
    let duplicates = 0;
    for (let i = 1; i <= 10; i++) {
        const token = 'T' + String(i).padStart(2, '0');
        if (combined.split(token).length - 1 > 1) duplicates++;
    }
    return {
        chars: combined.length,
        duplicates,
        budget: MAX_CONTROLLER_CHARS,
        ok: combined.length <= MAX_CONTROLLER_CHARS && duplicates <= MAX_CONTROLLER_DUPLICATES,
    };
}

function historyCheck() {
    history.clear();
    for (let i = 0; i < 8; i++) {
        history.append('user', 'u' + i + ' ' + 'x'.repeat(480));
        history.append('assistant', 'a' + i + ' ' + 'y'.repeat(480));
    }
    const recent = history.recentMessages(8, history.RESOLVER_CONTEXT_CHARS);
    const chars = recent.reduce((sum, message) => sum + message.content.length, 0);
    return {
        messages: recent.length,
        chars,
        budget: history.RESOLVER_CONTEXT_CHARS,
        ok: chars <= history.RESOLVER_CONTEXT_CHARS &&
            recent.length > 0 &&
            recent[recent.length - 1].content.indexOf('a7') !== -1,
    };
}

const results = [];
for (const item of selectedCases) {
    activeCase = item;
    records.length = 0;
    const threadId = seedCase(item);
    const started = Date.now();
    const turn = await runTurn(item.prompt, threadId);
    results.push({
        id: item.id,
        prompt: item.prompt,
        expect: item.expect,
        expectContext: item.expectContext,
        elapsedMs: Date.now() - started,
        turn,
        records: records.slice(),
    });
}

const checks = {
    controller: controllerCheck(),
    history: historyCheck(),
};

const failures = [];
console.log('credentials: ' + source);
console.log('');
console.log('case'.padEnd(16) + 'stage'.padEnd(20) + 'chars'.padStart(7) +
    'sentinel'.padStart(10) + '  verdict');
console.log('-'.repeat(68));

for (const result of results) {
    if (result.turn.error) {
        failures.push(result.id + ': ' + (result.turn.error.message || result.turn.error));
        console.log(result.id.padEnd(16) + 'ERROR'.padEnd(20) +
            '-'.padStart(7) + '-'.padStart(10) + '  ERROR');
        continue;
    }
    for (const entry of result.records) {
        const state = verdict(result, entry);
        const label = entry.stage === 'tool' ? entry.preview : entry.stage;
        if (state === 'LEAK' || state === 'DUP' || state === 'MISSING') {
            failures.push(result.id + ' ' + entry.stage + ': ' + state);
        }
        console.log(result.id.padEnd(16) +
            label.padEnd(20) +
            String(entry.chars).padStart(7) +
            String(entry.sentinel).padStart(10) +
            '  ' + state);
    }
    if (result.expectContext && !result.records.some(entry => entry.stage === 'chat')) {
        failures.push(result.id + ': chat stage was not reached');
        console.log(result.id.padEnd(16) + 'chat'.padEnd(20) +
            '-'.padStart(7) + '-'.padStart(10) + '  MISSING');
    }
    const preflight = result.records.find(entry => entry.stage === 'preflight');
    if (preflight && preflight.chars > MAX_PREFLIGHT_CHARS) {
        failures.push(result.id + ': preflight over budget');
        console.log(result.id.padEnd(16) + 'preflight-budget'.padEnd(20) +
            String(preflight.chars).padStart(7) + '-'.padStart(10) + '  BUDGET');
    }
    console.log(result.id.padEnd(16) + 'prompt'.padEnd(20) +
        String(result.prompt.length).padStart(7) +
        '-'.padStart(10) + '  INFO');
}

console.log('');
console.log('controller payload: ' + checks.controller.chars + ' chars, ' +
    checks.controller.duplicates + ' duplicate result(s), budget ' +
    checks.controller.budget + ' -> ' + (checks.controller.ok ? 'PASS' : 'BUDGET'));
console.log('history window: ' + checks.history.messages + ' messages, ' +
    checks.history.chars + ' chars, budget ' + checks.history.budget +
    ' -> ' + (checks.history.ok ? 'PASS' : 'BUDGET'));
if (!checks.controller.ok) failures.push('controller payload over budget or duplicated');
if (!checks.history.ok) failures.push('history window over budget or lost the newest turn');

ensureOutDir();
const reportPath = path.join(OUT_DIR, 'context-report.json');
writeJsonReport(reportPath, {
    generatedAt: new Date().toISOString(),
    credentials: source,
    cases: results,
    checks,
    failures,
});

console.log('');
console.log('report: ' + reportPath);
if (failures.length) {
    console.log('failures: ' + failures.length);
    for (const failure of failures) console.log('  ' + failure);
    if (STRICT) process.exit(1);
}
if (STRICT && !failures.length) {
    console.log('strict: PASS');
}
