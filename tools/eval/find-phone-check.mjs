#!/usr/bin/env node
/**
 * Find My Phone evaluation.
 *
 * Runs the production resolver and router with live Clef, extracts the
 * ring/stop action with live Clairic, then executes the deterministic
 * find_phone tool against a stubbed phone bridge. Every ring case must
 * subscribe to the phone source and call the ring action; a stop case must
 * call the stop action. The router control keeps timers away from find_phone.
 *
 * Usage:
 *   npm run eval:find-phone
 *   npm run eval:find-phone -- --only=fp-find,fp-stop
 *   npm run eval:find-phone -- --dry
 *   npm run eval:find-phone -- --strict
 *   npm run eval:find-phone -- --config=<path>
 *
 * Exit codes:
 *   0  all cases matched (or --strict was not set)
 *   1  --strict and a case failed
 */

import path from 'node:path';
import { createRequire } from 'node:module';
import { loadCredentials, ensureOutDir, OUT_DIR, die } from './config.mjs';
import { writeJsonReport } from './reports.mjs';
import { FIND_PHONE } from './cases.mjs';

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
    getActiveWatchInfo() {
        return { platform: 'emery', model: 'emery', language: 'en-US' };
    },
    subscribeToSource(options) {
        phoneCapture.push({ kind: 'subscribe', category: options.category, item: options.item });
        // Subscribing starts the ring. The real source reports the state, so
        // deliver one ringing=true update to exercise the onData path.
        if (options.onData) {
            options.onData({
                instances: [{
                    properties: { ringing: { boolean: { value: true } } }
                }]
            });
        }
        return {};
    },
    invokeAction(request) {
        phoneCapture.push({ kind: 'action', action: request.action, plugin: request.plugin });
        return Promise.resolve({ ok: true });
    },
};

const cloudflare = require('../../src/pkjs/agent/cloudflare.js');
const resolver = require('../../src/pkjs/agent/resolver.js');
const router = require('../../src/pkjs/agent/router.js');
const engine = require('../../src/pkjs/agent/engine.js');
const tools = require('../../src/pkjs/agent/tools/index.js');
const extract = require('../../src/pkjs/agent/extract.js');
const templates = require('../../src/pkjs/agent/templates.js');
const findPhoneTool = require('../../src/pkjs/agent/tools/find-phone.js').findPhone;
const findPhone = require('../../src/pkjs/lib/find-phone.js');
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
    if (fields && fields.action) {
        return 'find-phone-extract';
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
    if (row.tool === 'find_phone') {
        if (item.expectAction && row.action !== item.expectAction) {
            failures.push('action=' + (row.action || '-'));
        }
        const subscribe = row.calls.find(call => call.kind === 'subscribe');
        const action = row.calls.find(call => call.kind === 'action');
        if (item.expectAction === 'ring') {
            if (!subscribe) {
                failures.push('missing source subscription');
            }
            if (!action || action.action !== 'ring') {
                failures.push('missing ring action');
            }
        } else if (item.expectAction === 'stop' && (!action || action.action !== 'stop')) {
            failures.push('missing stop action');
        }
        const needles = item.expectReplyContains == null ? [] :
            (Array.isArray(item.expectReplyContains) ? item.expectReplyContains : [item.expectReplyContains]);
        for (const needle of needles) {
            if (String(row.reply || '').indexOf(needle) === -1) {
                failures.push('reply lacks "' + needle + '"');
            }
        }
    }
    return failures;
}

const probes = selected(FIND_PHONE);
if (!probes.length) {
    die('no matching find-phone cases: ' + ONLY);
}

console.log('credentials: ' + source);
console.log('chat model (not called by this probe): ' + creds.model);
console.log('clef: production routing');
console.log('clairic: production extraction of the ring or stop action');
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

const rows = [];
let failures = 0;

for (const item of probes) {
    const prompt = item.prompt;
    resetStats();
    findPhone.reset();
    phoneCapture = [];
    const started = performance.now();
    const routed = await route(prompt);
    const row = {
        id: item.id,
        prompt: prompt,
        expect: item.expect || '',
        tool: null,
        kind: null,
        resolvedPrompt: prompt,
        action: null,
        calls: [],
        extracted: null,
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
        } else if (row.tool === 'find_phone') {
            const extracted = await run(callback =>
                extract.run(findPhoneTool, extractStateFor(decision, ctx), callback));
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
                const result = await runTool(callback =>
                    tools.execute('find_phone', args, ctx, callback));
                if (!result || !result.ok) {
                    row.error = (result && result.error) || 'find_phone tool failed';
                    row.reply = templates.errorText(result || {});
                } else {
                    const data = result.data || {};
                    row.action = data.action || null;
                    row.reply = result.text || templates.forTool('find_phone', args, result, ctx).text;
                }
            }
        } else {
            row.error = 'routed to ' + (row.tool || row.kind || 'chat');
        }
    }

    row.calls = phoneCapture.map(call => call.kind === 'subscribe' ?
        { kind: 'subscribe', category: call.category } :
        { kind: 'action', action: call.action });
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
        ' action=' + (row.action || '-') +
        ' calls=' + row.clef + 'c/' + row.clairicCalls + 'r' +
        ' ' + row.ms + 'ms');
    console.log('     phone: ' + row.calls.map(call =>
        call.kind === 'subscribe' ? 'subscribe(' + call.category + ')' : call.action).join(', '));
    console.log('     reply: ' + reply);
    if (row.extracted && row.extracted.args) {
        console.log('     extracted: action=' + (row.extracted.args.action || '-') +
            (row.extracted.issues.length ?
                ' issues=' + row.extracted.issues.map(issue => issue.field).join(',') : ''));
    }
    if (row.failures.length) {
        console.log('     FAIL: ' + row.failures.join(', '));
    }
}

console.log('');
console.log(failures + '/' + rows.length + ' case(s) failed.');
const reportPath = path.join(OUT_DIR, 'find-phone-report.json');
ensureOutDir();
writeJsonReport(reportPath, {
    generatedAt: new Date().toISOString(),
    family: 'find-phone',
    credentials: source,
    chatModel: creds.model,
    extractor: 'Clairic (production ring/stop action)',
    cases: rows,
    failures: failures,
});
console.log('report: ' + reportPath);

if (STRICT && failures) {
    process.exit(1);
}
