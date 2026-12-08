#!/usr/bin/env node
/**
 * Notes cleanup / update / routing evaluation.
 *
 * Runs the production prompts, production validation and production router
 * against fixtures. Nothing here is a copy of the app logic: the harness
 * requires the same modules the phone runs and only supplies credentials and
 * an XMLHttpRequest shim.
 *
 * Usage:
 *   npm run eval:notes
 *   npm run eval:notes -- --effort=low
 *   npm run eval:notes -- --model=@cf/google/gemma-4-26b-a4b-it
 *   npm run eval:notes -- --only=clean-prose-correction,edit-add-and-remove
 *   npm run eval:notes -- --dry
 *   npm run eval:notes -- --strict
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { CLEAN, EDIT, ROUTER } from './notes-cases.mjs';
import { loadCredentials, ensureOutDir, OUT_DIR, die } from './config.mjs';
import { writeJsonReport, writeTextReport } from './reports.mjs';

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

const EFFORT = argValue('effort', 'low');
const REPEATS = Math.max(1, Number(argValue('repeats', '1')) || 1);
const ONLY = argValue('only', null);
const DRY = argv.includes('--dry');
const STRICT = argv.includes('--strict');
const SKIP_ROUTER = argv.includes('--skip-router');

if (['none', 'low', 'high'].indexOf(EFFORT) === -1) {
    die('--effort must be none, low or high');
}

const { creds, source } = loadCredentials(argValue('config', null));
const models = require('../../src/pkjs/agent/models.js');
const requested = argValue('model', null);
// Bench runs cover models the app does not register, so an unknown id gets a
// minimal descriptor. models.defaultFor() never existed; resolve() would have
// silently swapped in the free default and scored the wrong model.
const wanted = requested || creds.model || models.FREE_DEFAULT;
const model = models.find(wanted) || { id: wanted, paid: false };
// A paid model needs the paid plan switch on in settings or the app would
// silently fall back to the free model. Let the API reject it instead.
const paid = !!(creds.paid || model.paid);

const clay = {
    CF_ACCOUNT_ID: creds.cloudflareAccountId,
    CF_API_TOKEN: creds.cloudflareToken,
    CF_PAID_PLAN: paid,
    CF_MODEL: model.id,
    NOTE_AI_CLEAN: true,
    BRAVE_API_KEY: creds.braveKey || '',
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

const noteTools = require('../../src/pkjs/agent/tools/notes.js');
const cloudflare = require('../../src/pkjs/agent/cloudflare.js');
const tools = require('../../src/pkjs/agent/tools/index.js');
const router = require('../../src/pkjs/agent/router.js');
const engine = require('../../src/pkjs/agent/engine.js');
const extract = require('../../src/pkjs/agent/extract.js');
const notesStore = require('../../src/pkjs/lib/notes.js');

// Force the requested effort and back off on Workers AI rate limits.
const baseChat = cloudflare.chat;
cloudflare.chat = function(modelId, messages, toolSchemas, options, callback) {
    const request = Object.assign({}, options || {}, { effort: EFFORT });
    let attempt = 0;
    function call() {
        baseChat(modelId, messages, toolSchemas, request, function(err, result) {
            const rateLimited = err && (err.status === 429 || /rate limit/i.test(err.message || ''));
            const transient = err && (err.code === 'timeout' || err.code === 'network' || err.code === 'send-failed');
            if (rateLimited && attempt < 4) {
                const wait = 15000 * Math.pow(2, attempt);
                attempt++;
                process.stdout.write('  rate limited; waiting ' + Math.round(wait / 1000) + 's\n');
                setTimeout(call, wait);
                return;
            }
            if (transient && attempt < 2) {
                attempt++;
                process.stdout.write('  ' + err.code + '; retrying\n');
                setTimeout(call, 2000);
                return;
            }
            callback(err, result);
        });
    }
    call();
};

function selected(cases, only) {
    if (!only)
        return cases;
    const ids = only.split(',');
    return cases.filter(item => ids.indexOf(item.id) !== -1);
}

function check(text, expect) {
    const failures = [];
    const lower = String(text || '').toLowerCase();
    for (const word of expect.contains || []) {
        if (lower.indexOf(word.toLowerCase()) === -1)
            failures.push('missing "' + word + '"');
    }
    for (const word of expect.excludes || []) {
        if (lower.indexOf(word.toLowerCase()) !== -1)
            failures.push('contains "' + word + '"');
    }
    if (expect.maxChars && String(text).length > expect.maxChars)
        failures.push('longer than ' + expect.maxChars + ' characters');
    if (expect.minChars && String(text).length < expect.minChars)
        failures.push('shorter than ' + expect.minChars + ' characters');
    if (expect.linesMin) {
        const lines = String(text).split('\n').filter(line => line.trim());
        if (lines.length < expect.linesMin)
            failures.push('only ' + lines.length + ' non-empty lines');
    }
    if (expect.countAtMost) {
        const needle = expect.countAtMost.text.toLowerCase();
        const count = lower.split(needle).length - 1;
        if (count > expect.countAtMost.max)
            failures.push('"' + needle + '" appears ' + count + ' times');
    }
    if (expect.indexBefore) {
        const first = lower.indexOf(expect.indexBefore[0].toLowerCase());
        const second = lower.indexOf(expect.indexBefore[1].toLowerCase());
        if (first === -1)
            failures.push('missing "' + expect.indexBefore[0] + '"');
        if (second === -1)
            failures.push('missing "' + expect.indexBefore[1] + '"');
        if (first !== -1 && second !== -1 && first > second)
            failures.push('"' + expect.indexBefore[0] + '" should come before "' + expect.indexBefore[1] + '"');
    }
    return failures;
}

function runClean(raw) {
    return new Promise(resolve => {
        const started = Date.now();
        noteTools.cleanNote(raw, (err, value) => {
            resolve({
                err,
                value: value || null,
                text: value ? notesStore.format(value) : '',
                ms: Date.now() - started,
            });
        });
    });
}

function runEdit(note, change, polish) {
    return new Promise(resolve => {
        const started = Date.now();
        noteTools.editNote(note, change, polish !== false, (err, value) => {
            resolve({
                err,
                value: value || null,
                // This suite checks the stored note, not the one-line watch
                // reply. Keep the block form so a list edit is measured as a
                // list (format() flattens titles and items for the watch).
                text: value ? notesStore.formatMultiline(value) : '',
                ms: Date.now() - started,
            });
        });
    });
}

function buildState(prompt, prior) {
    const parts = [];
    if (prior && prior.length) {
        parts.push('Previous conversation:');
        for (const turn of prior)
            parts.push((turn.role === 'user' ? 'User: ' : 'Assistant: ') + turn.content);
        parts.push('');
    }
    parts.push('Current local time: ' + engine.nowSentence());
    parts.push('Preferred units: automatic');
    parts.push('Location available: no');
    parts.push('');
    parts.push('User: ' + prompt);
    return parts.join('\n');
}

function decide(prompt, prior) {
    return new Promise(resolve => {
        router.decide(buildState(prompt, prior), tools.criteria(), (err, decision) => {
            resolve({ err, decision });
        });
    });
}

function extractArgs(tool, prompt, prior) {
    return new Promise(resolve => {
        extract.run(tool, buildState(prompt, prior), (err, result) => {
            resolve({ err, result });
        });
    });
}

function referenceMatches(noteText, find) {
    notesStore.clear();
    notesStore.add(noteText, false);
    const found = notesStore.find(find);
    notesStore.clear();
    return !!found;
}

function checkArgs(args, expected) {
    const failures = [];
    for (const field of Object.keys(expected || {})) {
        const value = String(args[field] == null ? '' : args[field]).toLowerCase();
        if (!value) {
            failures.push('missing ' + field);
            continue;
        }
        for (const word of expected[field]) {
            if (value.indexOf(word.toLowerCase()) === -1)
                failures.push(field + ' missing "' + word + '"');
        }
    }
    return failures;
}

function reportPath() {
    const safe = model.id.replace(/[^a-zA-Z0-9._-]+/g, '_');
    return path.join(OUT_DIR, 'notes-report-' + safe + '-' + EFFORT + '.md');
}

function block(text) {
    return '```\n' + String(text || '').replace(/```/g, '` ` `') + '\n```';
}

async function runRouterCase(testCase) {
    const result = await decide(testCase.prompt, testCase.prior);
    const decision = result.decision || {};
    const failures = [];
    let extracted = '';
    let answers = {};
    if (result.err) {
        failures.push('router failed: ' + (result.err.message || result.err));
    } else if (decision.kind !== 'tool') {
        failures.push('routed to ' + decision.kind + ' (' + decision.reason + ')');
    } else if (decision.tool !== testCase.tool) {
        failures.push('routed to ' + decision.tool + ', expected ' + testCase.tool);
    } else {
        const tool = tools.get(testCase.tool);
        if (tool && tool.fields) {
            const extraction = await extractArgs(tool, testCase.prompt, testCase.prior);
            if (extraction.err) {
                failures.push('extract failed: ' + (extraction.err.message || extraction.err));
            } else {
                const args = (extraction.result && extraction.result.args) || {};
                answers = (extraction.result && extraction.result.answers) || {};
                extracted = JSON.stringify(args);
                const issues = (extraction.result && extraction.result.issues) || [];
                for (const issue of issues)
                    failures.push('extract: ' + issue.field + ' ' + issue.reason);
                failures.push.apply(failures, checkArgs(args, testCase.args));
                if (testCase.note && !referenceMatches(testCase.note, args.find)) {
                    failures.push('extracted reference does not match the fixture note');
                }
            }
        }
    }
    return {
        kind: 'router',
        id: testCase.id,
        input: testCase.prompt,
        output: decision.tool || decision.kind || '',
        extracted: extracted,
        answers: answers,
        note: testCase.note || '',
        failures: failures,
        ms: 0,
    };
}

async function main() {
    const cleanCases = selected(CLEAN, ONLY);
    const editCases = selected(EDIT, ONLY);
    const routerCases = SKIP_ROUTER ? [] : selected(ROUTER, ONLY);
    if (!cleanCases.length && !editCases.length && !routerCases.length)
        die('no cases matched --only=' + ONLY);
    const total = (cleanCases.length + editCases.length + routerCases.length) * REPEATS;

    console.log('notes eval: ' + total + ' runs');
    console.log('model: ' + model.id + ' | effort: ' + EFFORT + ' | repeats: ' + REPEATS);
    console.log('credentials: ' + source);
    if (DRY) {
        console.log('clean: ' + cleanCases.map(item => item.id).join(', '));
        console.log('edit: ' + editCases.map(item => item.id).join(', '));
        console.log('router: ' + routerCases.map(item => item.id).join(', '));
        return 0;
    }

    ensureOutDir();
    const results = [];

    for (const testCase of cleanCases) {
        for (let repeat = 0; repeat < REPEATS; repeat++) {
            process.stdout.write('clean  ' + testCase.id + ' ... ');
            const result = await runClean(testCase.raw);
            const failures = result.err
                ? (testCase.expect.allowError ? [] : ['cleanup failed: ' + (result.err.message || result.err)])
                : check(result.text, testCase.expect);
            results.push({
                kind: 'clean',
                id: testCase.id,
                input: testCase.raw,
                output: result.text,
                title: result.value ? result.value.title || '' : '',
                content: result.value ? result.value.content || '' : '',
                items: result.value ? result.value.items || [] : [],
                error: result.err ? (result.err.message || String(result.err)) : '',
                failures: failures,
                ms: result.ms,
            });
            console.log(failures.length ? 'FAIL' : 'pass');
        }
    }

    for (const testCase of editCases) {
        for (let repeat = 0; repeat < REPEATS; repeat++) {
            process.stdout.write('edit   ' + testCase.id + ' ... ');
            const result = await runEdit(testCase.note, testCase.change, testCase.polish);
            const failures = result.err
                ? ['update failed: ' + (result.err.message || result.err)]
                : check(result.text, testCase.expect);
            results.push({
                kind: 'edit',
                id: testCase.id,
                input: testCase.note,
                change: testCase.change,
                polish: testCase.polish !== false,
                output: result.text,
                title: result.value ? result.value.title || '' : '',
                content: result.value ? result.value.content || '' : '',
                items: result.value ? result.value.items || [] : [],
                error: result.err ? (result.err.message || String(result.err)) : '',
                failures: failures,
                ms: result.ms,
            });
            console.log(failures.length ? 'FAIL' : 'pass');
        }
    }

    for (const testCase of routerCases) {
        for (let repeat = 0; repeat < REPEATS; repeat++) {
            process.stdout.write('router ' + testCase.id + ' ... ');
            const result = await runRouterCase(testCase);
            results.push(result);
            console.log(result.failures.length ? 'FAIL' : 'pass');
        }
    }

    const failed = results.filter(item => item.failures.length);
    const cases = results.map(item => ({
        id: item.id,
        kind: item.kind,
        ok: !item.failures.length && !item.error,
        failures: item.failures || [],
        error: item.error || null,
    }));
    // Machine-readable twin of the markdown report. It lives under raw/ so the
    // dashboard does not list these cases twice (once from the md, once from
    // the json); model-score.mjs reads it for the score card.
    const safe = model.id.replace(/[^a-zA-Z0-9._-]+/g, '_');
    const jsonFile = path.join(OUT_DIR, 'raw', 'notes-' + safe + '-' + EFFORT + '.json');
    fs.mkdirSync(path.dirname(jsonFile), { recursive: true });
    writeJsonReport(jsonFile, {
        generatedAt: new Date().toISOString(),
        credentials: source,
        model: model.id,
        effort: EFFORT,
        repeats: REPEATS,
        cases: cases,
    });
    const lines = [];
    lines.push('# Notes evaluation: ' + model.id);
    lines.push('');
    lines.push('- effort: `' + EFFORT + '`');
    lines.push('- repeats: ' + REPEATS);
    lines.push('- runs: ' + results.length + ' (' + (results.length - failed.length) + ' pass, ' + failed.length + ' fail)');
    lines.push('- generated: ' + new Date().toISOString());
    lines.push('');
    lines.push('## Failures');
    lines.push('');
    if (!failed.length) {
        lines.push('None.');
    } else {
        for (const item of failed) {
            lines.push('### ' + item.kind + ' / ' + item.id);
            lines.push('');
            lines.push('- checks: ' + item.failures.join('; '));
            if (item.error)
                lines.push('- error: ' + item.error);
            if (item.change)
                lines.push('- change: ' + JSON.stringify(item.change));
            if (item.answers && Object.keys(item.answers).length)
                lines.push('- answers: ' + JSON.stringify(item.answers));
            lines.push('');
            lines.push(block(item.input));
            lines.push('');
            lines.push(block(item.output));
            lines.push('');
        }
    }
    lines.push('## All results');
    lines.push('');
    for (const kind of ['clean', 'edit', 'router']) {
        const group = results.filter(item => item.kind === kind);
        if (!group.length)
            continue;
        lines.push('### ' + kind);
        lines.push('');
        lines.push('| case | result | note |');
        lines.push('| --- | --- | --- |');
        for (const item of group) {
            const note = item.failures.length ? item.failures.join('; ') :
                (item.error ? item.error : Math.round(item.ms / 100) / 10 + 's');
            lines.push('| ' + item.id + ' | ' + (item.failures.length ? 'FAIL' : 'pass') + ' | ' +
                String(note).replace(/\|/g, '\\|') + ' |');
        }
        lines.push('');
    }
    lines.push('## Details');
    lines.push('');
    for (const item of results) {
        lines.push('### ' + item.kind + ' / ' + item.id);
        lines.push('');
        lines.push('Before:');
        lines.push('');
        lines.push(block(item.input));
        lines.push('');
        if (item.change) {
            lines.push('Instruction: ' + JSON.stringify(item.change));
            lines.push('');
        }
        if (item.extracted) {
            lines.push('Extracted: ' + item.extracted);
            lines.push('');
        }
        if (item.note) {
            lines.push('Fixture note:');
            lines.push('');
            lines.push(block(item.note));
            lines.push('');
        }
        lines.push('After:');
        lines.push('');
        lines.push(block(item.output));
        lines.push('');
        if (item.title) {
            lines.push('Title: ' + item.title);
            lines.push('');
        }
        if (item.content) {
            lines.push('Content:');
            lines.push('');
            lines.push(block(item.content));
            lines.push('');
        }
        if (item.items && item.items.length) {
            lines.push('Items:');
            lines.push('');
            lines.push(block(item.items.join('\n')));
            lines.push('');
        }
    }

    const file = reportPath();
    writeTextReport(file, lines.join('\n'));
    console.log('');
    console.log('report: ' + path.relative(process.cwd(), file));
    console.log((results.length - failed.length) + '/' + results.length + ' passed');
    if (failed.length) {
        for (const item of failed) {
            console.log('  FAIL ' + item.kind + '/' + item.id + ': ' + item.failures.join('; '));
        }
    }
    return STRICT && failed.length ? 1 : 0;
}

main().then(code => {
    process.exitCode = code;
}).catch(error => {
    console.error('ERROR: ' + (error && error.stack ? error.stack : error));
    process.exitCode = 1;
});
