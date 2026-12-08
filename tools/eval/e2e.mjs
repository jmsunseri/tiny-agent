#!/usr/bin/env node
/**
 * End-to-end agent-loop timing.
 *
 * Runs every agent-facing prompt through engine.runTurn with real Clef,
 * Clairic, tools, Brave and chat, and records wall-clock time from the start of
 * the turn to the final reply. Questions, Multi, Context, both Pairs turns, the
 * qualitative scope conversations, the simple calculation probes and the note
 * scenarios are included; the catalog remains a focused component check.
 *
 * Usage:
 *   npm run eval:e2e
 *   npm run eval:scopes          # only the 1-5 questions-back scope suite
 *   npm run eval:calc            # simple arithmetic hot-path probes
 *   npm run eval:e2e -- --dry
 *   npm run eval:e2e -- --only=q01,q08
 *   npm run eval:e2e -- --config=<path>
 */

import path from 'node:path';
import { createRequire } from 'node:module';
import { loadCredentials, ensureOutDir, OUT_DIR, die } from './config.mjs';
import { writeJsonReport } from './reports.mjs';
import { QUESTIONS, PAIRS, MULTI, CONTEXT, SCOPES, CALC } from './cases.mjs';
import { SCENARIOS } from './notes-cases.mjs';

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
const WIKIPEDIA = argv.includes('--wikipedia') || argv.includes('--no-brave');
const NOTES_ONLY = argv.includes('--notes');
const SCOPES_ONLY = argv.includes('--scopes');
const CALC_ONLY = argv.includes('--calc');
const ONLY = argValue('only', null);
const OUT_ARG = argValue('out', null);
const { creds, source } = loadCredentials(argValue('config', null));

const clay = {
    CF_ACCOUNT_ID: creds.cloudflareAccountId,
    CF_API_TOKEN: creds.cloudflareToken,
    CF_PAID_PLAN: creds.paid,
    CF_MODEL: creds.model,
    BRAVE_API_KEY: WIKIPEDIA ? '' : creds.braveKey,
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
const replies = require('../../src/pkjs/agent/replies.js');
const history = require('../../src/pkjs/agent/history.js');
const cloudflare = require('../../src/pkjs/agent/cloudflare.js');
const tools = require('../../src/pkjs/agent/tools/index.js');
const noteTools = require('../../src/pkjs/agent/tools/notes.js');
const notesStore = require('../../src/pkjs/lib/notes.js');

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
        record.usage = response && response.usage ? response.usage : null;
        record.error = errorInfo(err);
        if (activeStats && record.usage) {
            activeStats.promptTokens += Number(record.usage.prompt_tokens) || 0;
            activeStats.completionTokens += Number(record.usage.completion_tokens) || 0;
        }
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
    for (const scope of SCOPES) {
        out.push({
            id: scope.id,
            kind: 'scope',
            prompt: scope.turns[scope.turns.length - 1],
            turns: scope.turns,
            expect: scope.expect,
            depth: scope.depth,
            note: scope.note,
        });
    }
    for (const calc of CALC) {
        out.push({
            id: calc.id,
            kind: 'calc',
            prompt: calc.prompt,
            turns: [calc.prompt],
            expect: calc.expect,
            requireTools: calc.requireTools,
            note: calc.note,
        });
    }
    for (const scenario of SCENARIOS) {
        out.push({
            id: scenario.id,
            kind: 'notes',
            prompt: scenario.turns[scenario.turns.length - 1],
            turns: scenario.turns,
            expect: scenario.expect,
            ask: scenario.ask,
        });
    }
    return out;
}

function selected(list) {
    if (!ONLY) return list;
    const ids = ONLY.split(',');
    return list.filter(item => ids.indexOf(item.id) !== -1);
}

function containsWord(text, word) {
    const value = String(text || '').toLowerCase();
    const wanted = String(word || '').toLowerCase();
    if (!wanted) return true;
    if (value.indexOf(wanted) !== -1) return true;
    // A plural expected word also matches the singular cleanup may produce.
    if (/s$/.test(wanted) && value.indexOf(wanted.slice(0, -1)) !== -1) return true;
    return false;
}

function idleNotes() {
    return new Promise(resolve => noteTools.whenIdle(resolve));
}

function expectNotes(expect, turns) {
    const failures = [];
    const list = notesStore.all();
    if (typeof expect.noteCount === 'number' && list.length !== expect.noteCount) {
        failures.push('expected ' + expect.noteCount + ' note(s), found ' + list.length);
    }
    const titles = list.map(note => note.title || '').join(' ');
    const items = list.map(note => (note.items || []).join(' ')).join(' ');
    const text = list.map(note =>
        [note.title || '', note.content || ''].concat(note.items || []).join(' ')).join(' ');
    for (const word of expect.title || []) {
        if (!containsWord(titles, word)) failures.push('title missing "' + word + '"');
    }
    for (const word of expect.items || []) {
        if (!containsWord(items, word)) failures.push('items missing "' + word + '"');
    }
    for (const word of expect.missingItems || []) {
        if (containsWord(items, word)) failures.push('items still contain "' + word + '"');
    }
    for (const word of expect.textContains || []) {
        if (!containsWord(text, word)) failures.push('note missing "' + word + '"');
    }
    if (turns.length && expect.lastReply) {
        const reply = turns[turns.length - 1].reply;
        for (const word of expect.lastReply) {
            if (!containsWord(reply, word)) failures.push('reply missing "' + word + '"');
        }
    }
    // A canned acknowledgement is picked from a list by the clock, so the exact
    // wording varies. Assert which family it belongs to instead of guessing the
    // line that this run will pick.
    if (turns.length && expect.lastReplyKind) {
        const family = replies.lists[expect.lastReplyKind];
        const reply = String(turns[turns.length - 1].reply || '');
        // A counted reply ("Deleted all 2 notes.") carries a number the family
        // cannot, so it is a valid member of the deleted kind.
        const counted = expect.lastReplyKind === 'deleted' && /^Deleted all \d+ notes?\.$/.test(reply);
        if (!family)
            failures.push('unknown reply kind "' + expect.lastReplyKind + '"');
        else if (!family.includes(reply) && !counted)
            failures.push('reply "' + reply + '" is not a ' + expect.lastReplyKind + ' acknowledgement');
    }
    return failures;
}

// Numbers arrive formatted either way ("12,085" or "12085"), so compare
// without thousands separators.
function replyHas(text, token) {
    const clean = String(text || '').toLowerCase().replace(/,/g, '');
    const wanted = String(token || '').toLowerCase().replace(/,/g, '');
    return !!wanted && clean.indexOf(wanted) !== -1;
}

function expectChain(expect, turns) {
    const failures = [];
    for (const check of expect || []) {
        const turn = turns[check.turn - 1];
        if (!turn) {
            failures.push('turn ' + check.turn + ' missing');
            continue;
        }
        const reply = turn.reply || '';
        for (const word of check.all || []) {
            if (!replyHas(reply, word)) {
                failures.push('turn ' + check.turn + ' missing "' + word + '"');
            }
        }
        if (check.any && check.any.length &&
            !check.any.some(word => replyHas(reply, word))) {
            failures.push('turn ' + check.turn + ' missing any of ' + check.any.join(', '));
        }
        if (check.either && check.either.length &&
            !check.either.some(group => group.every(word => replyHas(reply, word)))) {
            failures.push('turn ' + check.turn + ' missing every word in one of ' +
                check.either.map(group => group.join('+')).join(' or '));
        }
        for (const word of check.none || []) {
            if (replyHas(reply, word)) {
                failures.push('turn ' + check.turn + ' should not contain "' + word + '"');
            }
        }
    }
    return failures;
}

// A calculation case is chat-owned: the turn must actually call calculate.
function expectTools(item, turns) {
    const failures = [];
    if (!item.requireTools || !item.requireTools.length) {
        return failures;
    }
    for (let i = 0; i < turns.length; i++) {
        const used = (turns[i].calls && turns[i].calls.tools) || [];
        for (const name of item.requireTools) {
            if (used.indexOf(name) === -1) {
                failures.push('turn ' + (i + 1) + ' did not use ' + name);
            }
        }
    }
    return failures;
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

function runTurn(prompt, threadId, confirm) {
    const stats = { clef: 0, clairic: 0, chat: 0, tools: [], promptTokens: 0, completionTokens: 0 };
    const trace = [];
    activeStats = stats;
    activeTrace = trace;
    const started = performance.now();
    return new Promise(resolve => engine.runTurn({
        prompt,
        threadId,
        // A case that expects a note deletion to go through opts into the
        // wearer's tap. Every other case has no watch, like a headless caller.
        ask: confirm ? function(action, callback) {
            callback({ key: 'confirm' });
        } : null,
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

const allCases = cases();
const KIND_FILTER = NOTES_ONLY ? 'notes' : SCOPES_ONLY ? 'scope' : CALC_ONLY ? 'calc' : null;
const selectedCases = selected(KIND_FILTER ? allCases.filter(item => item.kind === KIND_FILTER) : allCases);
if (!selectedCases.length) {
    die('no matching e2e cases: ' + (ONLY || KIND_FILTER || 'all'));
}

if (DRY) {
    console.log('credentials: ' + source);
    if (WIKIPEDIA)
        console.log('search: wikipedia (Brave disabled)');
    for (const item of selectedCases) {
        console.log('  ' + item.id + ' [' + item.kind + '] ' +
            (item.turns ? item.turns.join(' -> ') : item.prompt));
    }
    process.exit(0);
}

if (WIKIPEDIA)
    console.log('search: wikipedia (Brave disabled)');

const results = [];
for (const item of selectedCases) {
    if (item.kind === 'notes' || item.kind === 'scope') {
        notesStore.clear();
    }
    const threadId = seed(item);
    const started = performance.now();
    const turns = [];
    const prompts = item.turns || [item.prompt];
    for (const prompt of prompts) {
        const turn = await runTurn(prompt, threadId, item.ask === 'confirm');
        if (item.kind === 'notes' || item.kind === 'scope') {
            // Note cleanup runs after the reply. Wait for it so the next turn
            // and the assertions see the final note, and the trace includes it.
            await idleNotes();
        }
        turns.push(turn);
        const pathNote = (item.kind === 'scope' || item.kind === 'calc') ?
            ' tools=[' + turn.calls.tools.join(',') + ']' +
            (item.kind === 'calc' ? ' chat=' + turn.calls.chat : '') : '';
        process.stdout.write('  ' + item.id + ' ' + (turn.error ? 'ERROR ' : '') +
            turn.ms + 'ms' + pathNote + '  ' + turn.reply.slice(0, 80) + '\n');
    }
    let failures = [];
    if (item.kind === 'notes' && item.expect) {
        failures = expectNotes(item.expect, turns);
    }
    if (item.kind === 'scope' && item.expect) {
        failures = expectChain(item.expect, turns);
    }
    if (item.kind === 'calc') {
        if (item.expect) {
            failures = expectChain(item.expect, turns);
        }
        failures = failures.concat(expectTools(item, turns));
    }
    results.push({
        id: item.id,
        kind: item.kind,
        prompt: item.prompt,
        turns: turns,
        failures: failures,
        notes: item.kind === 'notes' ? notesStore.all() : [],
        totalMs: Math.round(performance.now() - started),
    });
    if (failures.length) {
        process.stdout.write('    FAIL ' + failures.join('; ') + '\n');
    }
}

const errors = results.filter(item => item.turns.some(turn => turn.error));
const failed = results.filter(item =>
    item.turns.some(turn => turn.error) || (item.failures && item.failures.length));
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
    (failed.length ? failed.length + ' failed (' + errors.length + ' error)' : 'no errors'));

ensureOutDir();
const reportPath = OUT_ARG || path.join(OUT_DIR, 'e2e-report.json');
writeJsonReport(reportPath, {
    generatedAt: new Date().toISOString(),
    credentials: source,
    model: clay.CF_MODEL,
    cases: results,
});
console.log('report: ' + reportPath);

if (STRICT && failed.length) process.exit(1);
