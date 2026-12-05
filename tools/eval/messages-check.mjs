#!/usr/bin/env node
/**
 * Messaging evaluation.
 *
 * Runs the production resolver, router and Clairic, then executes the
 * send_message tool against a stubbed Beeper (Index) bridge. Positive cases
 * must split the recipient from the message, make one send_instant_message
 * call, and never leak the command words into the text. Unsupported services
 * (iMessage, SMS) must be refused before the bridge is called. Controls keep
 * reminders, reading, weather, calls and email out of send_message.
 *
 * Usage:
 *   npm run eval:messages
 *   npm run eval:messages -- --only=msg-text-late,msg-beeper
 *   npm run eval:messages -- --dry
 *   npm run eval:messages -- --strict
 *   npm run eval:messages -- --config=<path>
 *
 * Exit codes:
 *   0  all cases matched (or --strict was not set)
 *   1  --strict and a case failed
 */

import path from 'node:path';
import { createRequire } from 'node:module';
import { loadCredentials, ensureOutDir, OUT_DIR, die } from './config.mjs';
import { writeJsonReport } from './reports.mjs';
import { MESSAGES } from './cases.mjs';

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

const BEEPER_PLUGIN = '00000000-0000-0000-0002-000000000002';
let sendCalls = [];
globalThis.Pebble = {
    listeners: {},
    sent: [],
    addEventListener() {},
    sendAppMessage() {},
    showSimpleNotificationOnPebble() {},
    getActiveWatchInfo() {
        return { platform: 'emery', model: 'emery', language: 'en-US' };
    },
    enumeratePlugins() {
        return [{
            uuid: BEEPER_PLUGIN,
            name: 'Beeper (Index)',
            actions: [{ name: 'send_instant_message' }],
        }];
    },
    invokeAction(request) {
        sendCalls.push({
            plugin: request.plugin,
            action: request.action,
            args: request.args || {},
        });
        const name = request.args.contact_name || request.args.contactName || '';
        return Promise.resolve({ ok: true, text: 'Sent to ' + name });
    },
};

const cloudflare = require('../../src/pkjs/agent/cloudflare.js');
const resolver = require('../../src/pkjs/agent/resolver.js');
const router = require('../../src/pkjs/agent/router.js');
const engine = require('../../src/pkjs/agent/engine.js');
const tools = require('../../src/pkjs/agent/tools/index.js');
const extract = require('../../src/pkjs/agent/extract.js');
const templates = require('../../src/pkjs/agent/templates.js');
const sendMessageTool = require('../../src/pkjs/agent/tools/messages.js').sendMessage;
const messages = require('../../src/pkjs/lib/messages.js');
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
    if (fields && (fields.recipient || fields.text)) {
        return 'send-message-extract';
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

function normalize(value) {
    return String(value == null ? '' : value).toLowerCase().replace(/\s+/g, ' ').trim();
}

function contains(value, needle) {
    return normalize(value).indexOf(normalize(needle)) !== -1;
}

// A low-confidence tool choice still routes to chat. Judge the effective
// route, not the model's unused tool field.
function effectiveTool(row) {
    if (row.kind === 'chat') {
        return 'chat';
    }
    if (row.kind === 'multi') {
        return 'multi';
    }
    return row.tool || row.kind || 'chat';
}

function check(item, row) {
    const failures = [];
    const routedTool = effectiveTool(row);
    if (item.expectTool && routedTool !== item.expectTool) {
        failures.push('tool=' + routedTool);
    }
    if (item.forbidTool && routedTool === item.forbidTool) {
        failures.push('forbidden=' + item.forbidTool);
    }
    if (item.control) {
        return failures;
    }
    const extracted = row.extracted || {};
    const args = extracted.args || {};
    if ((extracted.issues || []).length) {
        failures.push('issues=' + extracted.issues.map(issue => issue.field).join(','));
    }
    if (item.expectRecipient && !contains(args.recipient, item.expectRecipient)) {
        failures.push('recipient=' + (args.recipient || '-'));
    }
    if (item.expectTextContains && !contains(args.text, item.expectTextContains)) {
        failures.push('text=' + (args.text || '-'));
    }
    if (item.expectTextExcludes && contains(args.text, item.expectTextExcludes)) {
        failures.push('text contains ' + item.expectTextExcludes);
    }
    if (item.expectConnection && !contains(args.connection, item.expectConnection)) {
        failures.push('connection=' + (args.connection || '-'));
    }
    if (item.expectErrorContains) {
        if (!contains(row.error || row.reply, item.expectErrorContains)) {
            failures.push('error lacks "' + item.expectErrorContains + '"');
        }
    } else if (row.error && !item.allowError) {
        failures.push('error=' + row.error);
    }
    if (item.expectNoSend) {
        if (row.calls.length) {
            failures.push('sent to ' + row.calls.length + ' call(s)');
        }
    } else if (!item.expectErrorContains) {
        if (row.calls.length !== 1) {
            failures.push('sends=' + row.calls.length);
        } else {
            const call = row.calls[0];
            if (call.action !== 'send_instant_message') {
                failures.push('action=' + (call.action || '-'));
            }
            if (call.plugin !== BEEPER_PLUGIN) {
                failures.push('plugin=' + (call.plugin || '-'));
            }
            if (item.expectContactName && !contains(call.args.contact_name, item.expectContactName)) {
                failures.push('contact_name=' + (call.args.contact_name || '-'));
            }
            if (item.expectSendTextContains && !contains(call.args.text, item.expectSendTextContains)) {
                failures.push('send text=' + (call.args.text || '-'));
            }
        }
    }
    if (item.expectReplyContains && !contains(row.reply, item.expectReplyContains)) {
        failures.push('reply lacks "' + item.expectReplyContains + '"');
    }
    return failures;
}

const probes = selected(MESSAGES);
if (!probes.length) {
    die('no matching message cases: ' + ONLY);
}

console.log('credentials: ' + source);
console.log('chat model (not called by this probe): ' + creds.model);
console.log('clef: production routing');
console.log('clairic: production recipient/text/service extraction');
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
    messages.clearRoutes();
    sendCalls = [];
    const started = performance.now();
    const routed = await route(prompt);
    const row = {
        id: item.id,
        prompt: prompt,
        expect: item.expect || '',
        tool: null,
        kind: null,
        resolvedPrompt: prompt,
        calls: [],
        extracted: null,
        reply: '',
        code: null,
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
        } else if (row.kind === 'tool' && row.tool === 'send_message') {
            const extracted = await run(callback =>
                extract.run(sendMessageTool, extractStateFor(decision, ctx), callback));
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
                    tools.execute('send_message', args, ctx, callback));
                if (!result || !result.ok) {
                    row.error = (result && result.error) || 'send_message tool failed';
                    row.code = result && result.code;
                    row.reply = templates.errorText(result || {});
                } else {
                    row.reply = result.text || templates.forTool('send_message', args, result, ctx).text;
                }
            }
        } else {
            row.error = 'routed to ' + effectiveTool(row);
        }
    }

    row.calls = sendCalls.map(call => ({
        plugin: call.plugin,
        action: call.action,
        args: call.args,
    }));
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
    const reply = (row.reply || row.error || '').replace(/\s+/g, ' ').slice(0, 90);
    console.log(flag + ' ' + row.id);
    console.log('     prompt: ' + row.prompt);
    console.log('     tool=' + (row.tool || '-') +
        ' kind=' + (row.kind || '-') +
        ' calls=' + row.clef + 'c/' + row.clairicCalls + 'r' +
        ' ' + row.ms + 'ms');
    if (row.extracted && row.extracted.args) {
        console.log('     extracted: recipient=' + (row.extracted.args.recipient || '-') +
            ' connection=' + (row.extracted.args.connection || '-') +
            ' text="' + (row.extracted.args.text || '-') + '"' +
            (row.extracted.issues.length ?
                ' issues=' + row.extracted.issues.map(issue => issue.field).join(',') : ''));
    }
    if (row.calls.length) {
        const call = row.calls[0];
        console.log('     send: contact_name="' + (call.args.contact_name || '-') +
            '" text="' + (call.args.text || '-') + '"');
    }
    console.log('     reply: ' + reply);
    if (row.failures.length) {
        console.log('     FAIL: ' + row.failures.join(', '));
    }
}

console.log('');
console.log(failures + '/' + rows.length + ' case(s) failed.');
const reportPath = path.join(OUT_DIR, 'messages-report.json');
ensureOutDir();
writeJsonReport(reportPath, {
    generatedAt: new Date().toISOString(),
    family: 'messages',
    credentials: source,
    chatModel: creds.model,
    extractor: 'Clairic (production recipient/text/service)',
    cases: rows,
    failures: failures,
});
console.log('report: ' + reportPath);

if (STRICT && failures) {
    process.exit(1);
}
