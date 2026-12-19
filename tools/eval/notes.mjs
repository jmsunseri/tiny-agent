#!/usr/bin/env node
/**
 * Notes evaluation: dictation cleanup, note editing, and note routing.
 *
 * Runs the production prompts, production validation and production router
 * against fixtures. Nothing here is a copy of the app logic: the harness
 * requires the same modules the phone runs and only supplies credentials and
 * an XMLHttpRequest shim.
 *
 * One run is one kind, and one run writes one result file:
 *   --kind=clean   notes-cleanup   raw dictation through the cleanup prompt
 *   --kind=edit    notes-edit      an existing note plus a spoken instruction
 *   --kind=router  notes-routing   a spoken request routed by Clef, extracted
 *                                  by Clairic into the right notes tool
 *
 * Usage:
 *   node tools/eval/notes.mjs --kind=clean
 *   node tools/eval/notes.mjs --kind=edit --effort=low
 *   node tools/eval/notes.mjs --kind=router --model=@cf/google/gemma-4-26b-a4b-it
 *   node tools/eval/notes.mjs --kind=edit --repeats=3
 *   node tools/eval/notes.mjs --kind=clean --only=clean-prose-correction   # check only
 *   node tools/eval/notes.mjs --kind=clean --dry
 */

import { createRequire } from 'node:module';
import { CLEAN, EDIT, ROUTER } from './notes-cases.mjs';
import { loadCredentials, die } from './config.mjs';
import { argValue, clayFromCreds, installEvalRuntime, makeSelected, registerModel, run } from './harness.mjs';
import {
    beginCase, callWithRetry, errorCause, errorInfo, finishEval, secretsFrom,
    CLAIRIC_MODEL, CLEF_MODEL,
} from './result.mjs';

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

const KINDS = {
    clean: { eval: 'notes-cleanup', list: CLEAN },
    edit: { eval: 'notes-edit', list: EDIT },
    router: { eval: 'notes-routing', list: ROUTER },
};
const KIND_NAMES = Object.keys(KINDS);

// One run writes one file, so the kind is required rather than defaulted.
const KIND = argValue('kind', null);
if (!KIND || !Object.prototype.hasOwnProperty.call(KINDS, KIND)) {
    die('usage: node tools/eval/notes.mjs --kind=<' + KIND_NAMES.join('|') + '> ' +
        '[--eval=<id>] [--effort=none|low|high] [--model=<id>] [--repeats=<n>] [--only=<ids>] [--dry]\n' +
        '  clean   notes-cleanup   raw dictation through the cleanup prompt (chat model)\n' +
        '  edit    notes-edit      an existing note plus a spoken instruction (chat model)\n' +
        '  router  notes-routing   a spoken request routed by Clef and extracted by Clairic');
}

const EVAL_ID = argValue('eval', KINDS[KIND].eval);
const EFFORT = argValue('effort', 'low');
const REPEATS = Math.max(1, Number(argValue('repeats', '1')) || 1);
const ONLY = argValue('only', null);
const DRY = argv.includes('--dry');

if (['none', 'low', 'high'].indexOf(EFFORT) === -1) {
    die('--effort must be none, low or high');
}

const { creds } = loadCredentials(argValue('config', null));
const models = require('../../src/pkjs/agent/models.js');
const requested = argValue('model', null);
// Bench runs cover models the app does not register, so an unknown id gets an
// eval-only descriptor in the registry cloudflare.chat resolves against.
// Otherwise resolve() would silently swap in the free default and score the
// wrong model.
const wanted = requested || creds.model || models.FREE_DEFAULT;
const model = registerModel(models, wanted, { paid: !!creds.paid });
// A paid model needs the paid plan switch on in settings or the app would
// silently fall back to the free model. Let the API reject it instead.
const paid = !!(creds.paid || model.paid);

const clay = clayFromCreds(creds, { CF_PAID_PLAN: paid, CF_MODEL: model.id, NOTE_AI_CLEAN: true, BRAVE_API_KEY: creds.braveKey || '' });
installEvalRuntime({
    clay,
    persistent: true,
    reseedOnClear: true,
    quiet: true,
});

const noteTools = require('../../src/pkjs/agent/tools/notes.js');
const cloudflare = require('../../src/pkjs/agent/cloudflare.js');
const tools = require('../../src/pkjs/agent/tools/index.js');
const router = require('../../src/pkjs/agent/router.js');
const engine = require('../../src/pkjs/agent/engine.js');
const extract = require('../../src/pkjs/agent/extract.js');
const notesStore = require('../../src/pkjs/lib/notes.js');

// The case being recorded right now. The model wrappers run inside the
// awaited flow, so exactly one case is active at a time.
let active = null;
// Which notes prompt the chat call in flight belongs to.
let chatLabel = 'chat';

// Force the requested effort and back off on Workers AI rate limits.
const baseChat = cloudflare.chat;
cloudflare.chat = function(modelId, messages, toolSchemas, options, callback) {
    const request = Object.assign({}, options || {}, { effort: EFFORT });
    const started = performance.now();
    let attempt = 0;
    function call() {
        baseChat(modelId, messages, toolSchemas, request, function(err, result) {
            const rateLimited = err && (err.status === 429 || /rate limit/i.test(err.message || ''));
            const transient = err && (err.code === 'timeout' || err.code === 'network' || err.code === 'send-failed');
            if (rateLimited && attempt < 4) {
                const wait = 15000 * Math.pow(2, attempt);
                attempt++;
                process.stderr.write('  rate limited; waiting ' + Math.round(wait / 1000) + 's\n');
                setTimeout(call, wait);
                return;
            }
            if (transient && attempt < 2) {
                attempt++;
                process.stderr.write('  ' + err.code + '; retrying\n');
                setTimeout(call, 2000);
                return;
            }
            if (active) {
                active.step('chat', {
                    label: chatLabel,
                    in: { model: modelId, effort: EFFORT, tools: toolSchemas || [], messages },
                    out: result ? {
                        text: result.text,
                        toolCalls: result.toolCalls,
                        usage: result.usage,
                        finishReason: result.finishReason,
                        truncated: result.truncated,
                    } : null,
                    ms: Math.round(performance.now() - started),
                    error: errorInfo(err),
                    attempts: attempt + 1,
                });
            }
            callback(err, result);
        });
    }
    call();
};

// Clef and Clairic are retried here; the chat wrapper above has its own
// backoff and must not be retried twice.
const baseClef = cloudflare.clef;
const baseClairic = cloudflare.clairic;

// Which question set a Clef call carries: the router's tool question, or the
// notes rename gate. Read from the question keys, never from the text.
function clefLabel(questions) {
    const keys = Object.keys(questions || {});
    if (keys.indexOf('rename') !== -1) {
        return 'rename';
    }
    if (keys.indexOf('tool') !== -1) {
        return 'router';
    }
    return 'clef';
}

function clairicLabel(fields) {
    const keys = Object.keys(fields || {});
    if (keys.indexOf('rename') !== -1) {
        return 'rename';
    }
    return 'extract';
}

cloudflare.clef = function(state, questions, callback) {
    const started = performance.now();
    const label = clefLabel(questions);
    callWithRetry(() => run(cb => baseClef(state, questions, cb))).then(outcome => {
        if (active) {
            active.step('clef', {
                label,
                in: { state, questions: Object.keys(questions || {}) },
                out: outcome.value ? { answers: outcome.value.answers } : null,
                ms: Math.round(performance.now() - started),
                error: errorInfo(outcome.err),
                attempts: outcome.attempts,
            });
        }
        callback(outcome.err, outcome.value);
    });
};

cloudflare.clairic = function(state, fields, referenceDate, callback) {
    const started = performance.now();
    const label = clairicLabel(fields);
    callWithRetry(() => run(cb => baseClairic(state, fields, referenceDate, cb))).then(outcome => {
        if (active) {
            active.step('clairic', {
                label,
                in: { state, fields: Object.keys(fields || {}), referenceDate: referenceDate || null },
                out: outcome.value ? { answers: outcome.value.answers } : null,
                ms: Math.round(performance.now() - started),
                error: errorInfo(outcome.err),
                attempts: outcome.attempts,
            });
        }
        callback(outcome.err, outcome.value);
    });
};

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

// Every expectation in a case becomes one check: what was expected, what the
// note actually holds, and whether it held. These read the note the notes tool
// produced, so they belong to the state stage. `actual` is the position or
// count found, which keeps a long note out of every check.
function runNoteChecks(rec, text, expect) {
    const lower = String(text || '').toLowerCase();
    for (const word of (expect && expect.contains) || []) {
        const index = lower.indexOf(word.toLowerCase());
        rec.check('noteContains', word, index, index !== -1, 'state');
    }
    for (const word of (expect && expect.excludes) || []) {
        const index = lower.indexOf(word.toLowerCase());
        rec.check('noteExcludes', word, index, index === -1, 'state');
    }
    if (expect && expect.maxChars) {
        const length = String(text).length;
        rec.check('maxChars', expect.maxChars, length, length <= expect.maxChars, 'state');
    }
    if (expect && expect.minChars) {
        const length = String(text).length;
        rec.check('minChars', expect.minChars, length, length >= expect.minChars, 'state');
    }
    if (expect && expect.linesMin) {
        const lines = String(text).split('\n').filter(line => line.trim()).length;
        rec.check('linesMin', expect.linesMin, lines, lines >= expect.linesMin, 'state');
    }
    if (expect && expect.countAtMost) {
        const needle = expect.countAtMost.text.toLowerCase();
        const count = lower.split(needle).length - 1;
        rec.check('countAtMost', expect.countAtMost, count, count <= expect.countAtMost.max, 'state');
    }
    if (expect && expect.indexBefore) {
        const first = lower.indexOf(expect.indexBefore[0].toLowerCase());
        const second = lower.indexOf(expect.indexBefore[1].toLowerCase());
        rec.check('indexBefore', expect.indexBefore, { first, second },
            first !== -1 && second !== -1 && first < second, 'state');
    }
}

// Each expected field either came back with the words the case names, or it
// did not come back at all. A missing field is one failed expectation and its
// word checks are skipped, exactly as before.
function runArgChecks(rec, args, expected) {
    for (const field of Object.keys(expected || {})) {
        const words = expected[field] || [];
        const value = String(args[field] == null ? '' : args[field]).toLowerCase();
        if (!value) {
            rec.check('expectArgs', { field, contains: words },
                args[field] == null ? null : args[field], false, 'extraction');
            continue;
        }
        for (const word of words) {
            rec.check('expectArgs', { field, contains: word }, args[field],
                value.indexOf(word.toLowerCase()) !== -1, 'extraction');
        }
    }
}

// The spoken instruction alone does not say which note it applies to, so the
// title carries the note's first line with it.
function editTitle(item) {
    const lines = String(item.note || '').split('\n').filter(line => line.trim());
    const first = lines.length ? lines[0] : '';
    const note = first.length > 40 ? first.slice(0, 39) + '…' : first;
    return '“' + item.change + '” → “' + note + '”';
}

// What a router case supplies beyond the prompt: the earlier turns and the
// note the extracted reference has to reach.
function routerFixture(item) {
    const fixture = {};
    if (item.prior && item.prior.length) {
        fixture.prior = item.prior;
    }
    if (item.note) {
        fixture.note = item.note;
    }
    return Object.keys(fixture).length ? fixture : null;
}

function promptOfKind(item) {
    if (KIND === 'clean') {
        return item.raw;
    }
    if (KIND === 'edit') {
        return item.change;
    }
    return item.prompt;
}

function caseOptions(item) {
    if (KIND === 'clean') {
        return { prompt: item.raw };
    }
    if (KIND === 'edit') {
        return {
            prompt: item.change,
            title: editTitle(item),
            fixture: { note: item.note, polish: item.polish !== false },
        };
    }
    const fixture = routerFixture(item);
    return fixture ? { prompt: item.prompt, fixture } : { prompt: item.prompt };
}

async function runCleanCase(rec, item) {
    chatLabel = 'cleanup';
    const result = await runClean(item.raw);
    rec.step('tool', {
        label: 'cleanNote',
        in: { raw: item.raw },
        out: result.err ? null : { note: result.value, text: result.text },
        ms: result.ms,
        error: errorInfo(result.err),
    });
    if (result.err) {
        // A case may allow the cleanup itself to refuse the dictation. That is
        // the app saying the note was not usable, not the eval failing to
        // reach the model, so a transport failure is still an error.
        if (item.expect && item.expect.allowError && errorCause(result.err) !== 'transport') {
            rec.check('allowError', true, errorInfo(result.err), true, 'app');
            return '';
        }
        rec.error(errorInfo(result.err).message, errorCause(result.err));
        return '';
    }
    runNoteChecks(rec, result.text, item.expect);
    return result.text;
}

async function runEditCase(rec, item) {
    const polish = item.polish !== false;
    chatLabel = polish ? 'reflow' : 'reflow-minimal';
    rec.step('fixture', { in: { note: item.note, polish } });
    const result = await runEdit(item.note, item.change, item.polish);
    rec.step('tool', {
        label: 'editNote',
        in: { note: item.note, change: item.change, polish },
        out: result.err ? null : { note: result.value, text: result.text },
        ms: result.ms,
        error: errorInfo(result.err),
    });
    if (result.err) {
        rec.error(errorInfo(result.err).message, errorCause(result.err));
        return '';
    }
    runNoteChecks(rec, result.text, item.expect);
    return result.text;
}

async function runRouterCase(rec, item) {
    const fixture = routerFixture(item);
    if (fixture) {
        rec.step('fixture', { in: fixture });
    }
    const criteria = tools.criteria();
    rec.step('router', {
        in: { state: buildState(item.prompt, item.prior), criteria: Object.keys(criteria || {}) },
    });
    const decidedAt = performance.now();
    const result = await decide(item.prompt, item.prior);
    const decision = result.decision || {};
    rec.step('decision', {
        out: result.err ? null : decision,
        ms: Math.round(performance.now() - decidedAt),
        error: errorInfo(result.err),
    });
    if (result.err) {
        rec.error(errorInfo(result.err).message, errorCause(result.err));
        return '';
    }

    rec.check('expectKind', 'tool', decision.kind, decision.kind === 'tool');
    rec.check('expectTool', item.tool, decision.tool, decision.tool === item.tool);
    if (decision.kind !== 'tool' || decision.tool !== item.tool) {
        return '';
    }

    const tool = tools.get(item.tool);
    if (!tool || !tool.fields) {
        return '';
    }
    const extraction = await extractArgs(tool, item.prompt, item.prior);
    if (extraction.err) {
        rec.error(errorInfo(extraction.err).message, errorCause(extraction.err));
        return '';
    }
    const outcome = extraction.result || {};
    const args = outcome.args || {};
    const issues = outcome.issues || [];
    rec.check('extractIssues', [], issues.map(issue => ({
        field: issue.field,
        reason: issue.reason,
        pNull: issue.pNull,
        confidence: issue.confidence,
    })), issues.length === 0, 'extraction');
    runArgChecks(rec, args, item.args);

    // The call the router and extractor produced. This eval stops here: the
    // notes tool is not executed, so only the deterministic reference lookup
    // below has a result.
    rec.step('tool', { label: tool.name, in: { name: tool.name, args } });
    if (item.note) {
        const find = args.find == null ? null : args.find;
        const matched = referenceMatches(item.note, find);
        rec.step('notes', {
            label: 'find',
            in: { note: item.note, find },
            out: { matched },
        });
        rec.check('referenceMatches', true, matched, matched, 'state');
    }
    return '';
}

const probes = makeSelected(ONLY)(KINDS[KIND].list);
if (!probes.length) {
    die('no matching ' + KIND + ' cases: ' + ONLY);
}

if (DRY) {
    for (const item of probes) {
        console.log(item.id + '  ' + JSON.stringify(promptOfKind(item)));
    }
    process.exit(0);
}

const startedAt = new Date().toISOString();
const cases = [];

for (const item of probes) {
    for (let repeat = 0; repeat < REPEATS; repeat++) {
        const started = performance.now();
        const rec = beginCase(item, caseOptions(item));
        active = rec;
        process.stderr.write(EVAL_ID + ' ' + item.id + (REPEATS > 1 ? ' #' + (repeat + 1) : '') + '\n');
        let reply = '';
        if (KIND === 'clean') {
            reply = await runCleanCase(rec, item);
        } else if (KIND === 'edit') {
            reply = await runEditCase(rec, item);
        } else {
            reply = await runRouterCase(rec, item);
        }
        rec.end({ ms: performance.now() - started, reply });
        active = null;
        cases.push(rec);
    }
}

const { exitCode } = finishEval(EVAL_ID, {
    startedAt,
    cases,
    models: KIND === 'router' ?
        { chat: model.id, clef: CLEF_MODEL, clairic: CLAIRIC_MODEL } :
        { chat: model.id },
    only: ONLY,
    secrets: secretsFrom(creds),
    extra: { effort: EFFORT, repeats: REPEATS },
});
process.exit(exitCode);
