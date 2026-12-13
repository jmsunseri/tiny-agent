#!/usr/bin/env node
/**
 * End-to-end agent-loop evaluation.
 *
 * Runs the production engine (engine.runTurn) with live Clef, Clairic, chat,
 * tools and Brave, and writes one result file per eval:
 *
 *   --kind=question  web-questions        QUESTIONS, judge-graded
 *   --kind=pair      web-followups        PAIRS, two turns, both judge-graded
 *   --kind=scope     web-chains           SCOPES, three to six turns
 *   --kind=calc      calc                 CALC, answer words + the calculate tool
 *   --kind=notes     notes-conversations  SCENARIOS, the notes store
 *   --kind=multi     multi                MULTI, no machine-checked expectation
 *
 * Usage:
 *   node tools/eval/e2e.mjs --kind=calc --eval=calc
 *   npm run eval -- calc --only=calc-add            # check only, writes nothing
 *   node tools/eval/e2e.mjs --kind=notes --eval=notes-conversations --dry
 *   node tools/eval/e2e.mjs --kind=calc --eval=calc --quiet
 *
 * --notes, --scopes and --calc remain aliases for the matching --kind.
 * --wikipedia / --no-brave runs the searches on Wikipedia instead of Brave.
 */

import { createRequire } from 'node:module';
import { loadCredentials, die } from './config.mjs';
import { argValue, clayFromCreds, installEvalRuntime, makeSelected, run } from './harness.mjs';
import { QUESTIONS, PAIRS, MULTI, SCOPES, CALC } from './cases.mjs';
import { SCENARIOS } from './notes-cases.mjs';
import { judgeCases } from './clef-judge.mjs';
import {
    beginCase, callWithRetry, errorCause, errorInfo, finishEval, secretsFrom,
    JUDGE_MODEL, CLEF_MODEL, CLAIRIC_MODEL,
} from './result.mjs';

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

const QUIET = argv.includes('--quiet');
const DRY = argv.includes('--dry');
const WIKIPEDIA = argv.includes('--wikipedia') || argv.includes('--no-brave');
const ONLY = argValue('only', null);
const EVAL_ID = argValue('eval', null);

// --kind is the selector; the three old flags stay as aliases for it.
const ALIASES = { notes: 'notes', scopes: 'scope', calc: 'calc' };
const aliasKind = Object.keys(ALIASES).find(flag => argv.includes('--' + flag));
const KIND = argValue('kind', aliasKind ? ALIASES[aliasKind] : null);
const KINDS = ['question', 'pair', 'scope', 'calc', 'notes', 'multi'];

if (!KIND || KINDS.indexOf(KIND) === -1 || !EVAL_ID) {
    console.error('usage: node tools/eval/e2e.mjs --kind=<' + KINDS.join('|') + '> --eval=<eval-id>' +
        ' [--only=<ids>] [--dry] [--quiet] [--wikipedia]');
    console.error('       --notes, --scopes and --calc are aliases for --kind=notes, --kind=scope and --kind=calc');
    die(!KIND ? 'no --kind given' : (KINDS.indexOf(KIND) === -1 ? 'unknown --kind=' + KIND : 'no --eval=<id> given'));
}

const { creds, source } = loadCredentials(argValue('config', null));

const clay = clayFromCreds(creds, { BRAVE_API_KEY: WIKIPEDIA ? '' : creds.braveKey });
installEvalRuntime({
    clay,
    persistent: true,
    reseedOnClear: true,
});

// The app logs through console.log with an "[agent] " prefix. stdout carries
// only the result summary, so those lines go to stderr; --quiet drops them.
const rawLog = console.log;
console.log = function() {
    const first = String(arguments[0] || '');
    if (first.indexOf('[agent] ') === 0) {
        if (!QUIET) process.stderr.write(first + '\n');
        return;
    }
    rawLog.apply(console, arguments);
};

const engine = require('../../src/pkjs/agent/engine.js');
const replies = require('../../src/pkjs/agent/replies.js');
const history = require('../../src/pkjs/agent/history.js');
const cloudflare = require('../../src/pkjs/agent/cloudflare.js');
const tools = require('../../src/pkjs/agent/tools/index.js');
const noteTools = require('../../src/pkjs/agent/tools/notes.js');
const notesStore = require('../../src/pkjs/lib/notes.js');

// The case being recorded right now, and the turn inside it. The wrappers run
// inside the awaited flow, so exactly one case and turn are active at a time.
let active = null;
let activeTurn = 0;
// The first model call of the current turn that failed after its retries.
let turnFailure = null;

// Every recorded payload goes through fit(): the result file is JSON, so an
// undefined or a function drops out of an object and becomes null in an
// array. A payload that carries a whole fetched page would also push a chain
// step past the 100 KB finishEval reports, so an oversized one is clipped to a
// budget: long strings are cut, long arrays lose their tail, and a clipped
// object says so.
const PAYLOAD_CHARS = 30000;

function jsonSafe(value, budget) {
    if (typeof value === 'string') {
        if (value.length <= budget.left) {
            budget.left -= value.length;
            return value;
        }
        const cut = value.slice(0, Math.max(0, budget.left));
        budget.left = 0;
        budget.clipped = true;
        return cut + '…';
    }
    if (value === null || typeof value !== 'object') {
        return (value === undefined || typeof value === 'function') ? null : value;
    }
    if (value instanceof Date || value instanceof Error) return value;
    if (Array.isArray(value)) {
        const out = [];
        for (const item of value) {
            if (budget.left <= 0) {
                budget.clipped = true;
                break;
            }
            out.push(jsonSafe(item, budget));
        }
        return out;
    }
    const out = {};
    for (const key of Object.keys(value)) {
        const item = value[key];
        if (item === undefined || typeof item === 'function') continue;
        if (budget.left <= 0) {
            budget.clipped = true;
            break;
        }
        out[key] = jsonSafe(item, budget);
    }
    return out;
}

function fit(value, limit = PAYLOAD_CHARS) {
    let text = null;
    try {
        text = JSON.stringify(value);
    } catch (error) {
        return { unserializable: true };
    }
    const oversized = typeof text === 'string' && text.length > limit;
    const budget = { left: oversized ? limit : Infinity, clipped: false };
    const out = jsonSafe(value, budget);
    if (budget.clipped && out && typeof out === 'object' && !Array.isArray(out)) {
        out.clipped = true;
    }
    return out;
}

function noteFailure(err) {
    if (err && !turnFailure) turnFailure = err;
}

// A chat tool schema is either flat ({ name }) or wrapped the way the chat
// API wants it ({ function: { name } }), so the name is read from both.
function toolSchemaName(tool) {
    if (!tool) return null;
    if (tool.name) return tool.name;
    if (tool.function && tool.function.name) return tool.function.name;
    return null;
}

const originalClef = cloudflare.clef;
const originalClairic = cloudflare.clairic;
const originalChat = cloudflare.chat;
const originalExecute = tools.execute;

function clefStage(questions) {
    if (questions && questions.answer_source) return 'controller';
    if (questions && questions.needs_resolution) {
        // The second resolution pass of a turn is the router's, not the
        // preflight's; the first one of this turn was the preflight.
        const seen = !!(active && active.chain.some(step =>
            step.stage === 'clef' && step.label === 'preflight' && step.turn === activeTurn));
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
    const started = performance.now();
    const label = clefStage(questions);
    callWithRetry(() => run(cb => originalClef(state, questions, cb))).then(outcome => {
        if (active) {
            active.step('clef', {
                label,
                turn: activeTurn,
                in: fit({ state, questions: Object.keys(questions || {}) }),
                out: outcome.value ? fit({ answers: outcome.value.answers }) : null,
                ms: Math.round(performance.now() - started),
                error: errorInfo(outcome.err),
                attempts: outcome.attempts,
            });
        }
        noteFailure(outcome.err);
        callback(outcome.err, outcome.value);
    });
};

cloudflare.clairic = function(state, fields, referenceDate, callback) {
    const started = performance.now();
    const label = clairicStage(fields);
    callWithRetry(() => run(cb => originalClairic(state, fields, referenceDate, cb))).then(outcome => {
        if (active) {
            active.step('clairic', {
                label,
                turn: activeTurn,
                in: fit({ state, fields: Object.keys(fields || {}) }),
                out: outcome.value ? fit({ answers: outcome.value.answers }) : null,
                ms: Math.round(performance.now() - started),
                error: errorInfo(outcome.err),
                attempts: outcome.attempts,
            });
        }
        noteFailure(outcome.err);
        callback(outcome.err, outcome.value);
    });
};

cloudflare.chat = function(model, messages, toolSchemas, options, callback) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    }
    const started = performance.now();
    callWithRetry(() => run(cb => originalChat(model, messages, toolSchemas, options, cb))).then(outcome => {
        const response = outcome.value;
        if (active) {
            active.step('chat', {
                turn: activeTurn,
                in: fit({
                    model,
                    messages,
                    tools: (toolSchemas || []).map(toolSchemaName),
                    options: options || {},
                }),
                out: response ? fit({
                    text: response.text,
                    toolCalls: response.toolCalls,
                    usage: response.usage || null,
                }) : null,
                ms: Math.round(performance.now() - started),
                error: errorInfo(outcome.err),
                attempts: outcome.attempts,
            });
        }
        noteFailure(outcome.err);
        callback(outcome.err, response);
    });
};

tools.execute = function(name, args, ctx, callback) {
    const started = performance.now();
    originalExecute(name, args, ctx, function(result) {
        const ok = !!(result && result.ok);
        if (active) {
            active.step('tool', {
                label: name,
                turn: activeTurn,
                in: fit({ name, args }),
                out: fit({
                    ok,
                    source: result && result.data ? result.data.source : '',
                    text: result ? String(result.text || '').slice(0, 2000) : '',
                    data: result ? result.data : null,
                }),
                ms: Math.round(performance.now() - started),
                error: result && result.error ? String(result.error) : null,
            });
        }
        callback(result);
    });
};

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

const LISTS = {
    question: QUESTIONS,
    pair: PAIRS,
    scope: SCOPES,
    calc: CALC,
    notes: SCENARIOS,
    multi: MULTI,
};

// The prompt a case sends: one string, or one string per turn.
function promptFor(item) {
    if (Array.isArray(item.turns)) return item.turns.slice();
    if (typeof item.q1 === 'string') return [item.q1, item.q2].filter(Boolean);
    return typeof item.text === 'string' ? item.text : item.prompt;
}

function turnsFor(item) {
    const prompt = promptFor(item);
    return Array.isArray(prompt) ? prompt : [prompt];
}

function seed(item) {
    const threadId = history.clear();
    const seeded = [];
    for (const turn of item.prior || []) {
        history.append(turn[0], turn[1]);
        seeded.push({ role: turn[0], content: turn[1] });
    }
    for (let i = 0; i < (item.longTurns || 0); i++) {
        const question = 'Long prior question ' + i + ' ' + 'x'.repeat(440);
        const answer = 'Long prior answer ' + i + ' ' + 'y'.repeat(440);
        history.append('user', question);
        history.append('assistant', answer);
        seeded.push({ role: 'user', content: question }, { role: 'assistant', content: answer });
    }
    return { threadId, history: seeded };
}

function fixtureFor(item, seeded) {
    const fixture = { history: seeded };
    if (KIND === 'notes' || KIND === 'scope') {
        fixture.notes = notesStore.all();
    }
    if (item.ask === 'confirm') {
        fixture.confirm = true;
    }
    return fixture;
}

function runTurn(prompt, threadId, confirm) {
    const started = performance.now();
    return new Promise(resolve => engine.runTurn({
        prompt,
        threadId,
        // A case that expects a note deletion to go through opts into the
        // wearer's tap. Every other case has no watch, like a headless caller.
        ask: confirm ? function(action, callback) {
            if (active) {
                active.step('decision', {
                    label: 'confirm',
                    turn: activeTurn,
                    in: fit({ action }),
                    out: { key: 'confirm' },
                });
            }
            callback({ key: 'confirm' });
        } : null,
        done: (error, text, attribution) => resolve({
            prompt,
            error: error || null,
            reply: text || '',
            attribution: attribution || '',
            ms: Math.round(performance.now() - started),
        }),
    }));
}

function idleNotes() {
    return new Promise(resolve => noteTools.whenIdle(resolve));
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

function containsWord(text, word) {
    const value = String(text || '').toLowerCase();
    const wanted = String(word || '').toLowerCase();
    if (!wanted) return true;
    if (value.indexOf(wanted) !== -1) return true;
    // A plural expected word also matches the singular cleanup may produce.
    if (wanted.endsWith('s') && value.indexOf(wanted.slice(0, -1)) !== -1) return true;
    return false;
}

// Numbers arrive formatted either way ("12,085" or "12085"), so compare
// without thousands separators.
function replyHas(text, token) {
    const clean = String(text || '').toLowerCase().replace(/,/g, '');
    const wanted = String(token || '').toLowerCase().replace(/,/g, '');
    return !!wanted && clean.indexOf(wanted) !== -1;
}

// The counted "Deleted all N notes." acknowledgement carries a number the
// canned family cannot, so it counts as a member of the deleted kind. Built
// from string methods: the prefix, a trailing full stop, then digits and the
// word "note" or "notes".
function isCountedDeleted(reply) {
    const prefix = 'Deleted all ';
    if (reply.slice(0, prefix.length) !== prefix) return false;
    if (reply.slice(-1) !== '.') return false;
    const words = reply.slice(prefix.length, -1).split(' ');
    if (words.length !== 2) return false;
    const digits = words[0];
    if (!digits.length || !digits.split('').every(char => char >= '0' && char <= '9')) return false;
    return words[1] === 'note' || words[1] === 'notes';
}

// Reply-word expectations, one check per word or group. A turn that could not
// be completed has no reply to read, so its checks are skipped and the error
// stands in for them.
function checkChain(rec, expect, turns) {
    for (const check of expect || []) {
        const turnNumber = check.turn;
        const turn = turns[turnNumber - 1];
        if (!turn) {
            rec.check('turnRan', true, false, false, 'app', turnNumber);
            continue;
        }
        if (turn.failed) continue;
        const reply = turn.reply || '';
        for (const word of check.all || []) {
            rec.check('replyContains', word, reply, replyHas(reply, word), 'output', turnNumber);
        }
        if (check.any && check.any.length) {
            rec.check('replyContainsAny', check.any, reply,
                check.any.some(word => replyHas(reply, word)), 'output', turnNumber);
        }
        if (check.either && check.either.length) {
            rec.check('replyContainsGroup', check.either, reply,
                check.either.some(group => group.every(word => replyHas(reply, word))),
                'output', turnNumber);
        }
        for (const word of check.none || []) {
            rec.check('replyExcludes', word, reply, !replyHas(reply, word), 'output', turnNumber);
        }
    }
}

// A calculation case is chat-owned: the turn must actually call calculate.
function toolsIn(chain, turnNumber) {
    return chain
        .filter(step => step.stage === 'tool' && step.turn === turnNumber)
        .map(step => step.label);
}

function checkTools(rec, item, turns) {
    for (let i = 0; i < turns.length; i++) {
        if (turns[i].failed) continue;
        const used = toolsIn(rec.chain, i + 1);
        for (const name of item.requireTools || []) {
            rec.check('requireTools', name, used, used.indexOf(name) !== -1, 'routing', i + 1);
        }
    }
}

function checkNotes(rec, item, turns) {
    const expect = item.expect;
    const list = notesStore.all();
    const last = turns[turns.length - 1];
    const turnNumber = turns.length;
    const titles = list.map(note => note.title || '').join(' ');
    const items = list.map(note => (note.items || []).join(' ')).join(' ');
    const text = list.map(note =>
        [note.title || '', note.content || ''].concat(note.items || []).join(' ')).join(' ');
    if (typeof expect.noteCount === 'number') {
        rec.check('noteCount', expect.noteCount, list.length, list.length === expect.noteCount, 'state', turnNumber);
    }
    for (const word of expect.title || []) {
        rec.check('noteTitle', word, titles, containsWord(titles, word), 'state', turnNumber);
    }
    for (const word of expect.items || []) {
        rec.check('noteItems', word, items, containsWord(items, word), 'state', turnNumber);
    }
    for (const word of expect.missingItems || []) {
        rec.check('noteItemsAbsent', word, items, !containsWord(items, word), 'state', turnNumber);
    }
    for (const word of expect.textContains || []) {
        rec.check('noteText', word, text, containsWord(text, word), 'state', turnNumber);
    }
    if (!last || last.failed) return;
    const reply = String(last.reply || '');
    for (const word of expect.lastReply || []) {
        rec.check('replyContains', word, reply, containsWord(reply, word), 'output', turnNumber);
    }
    // A canned acknowledgement is picked from a list by the clock, so the exact
    // wording varies. Assert which family it belongs to instead of guessing the
    // line that this run will pick.
    if (expect.lastReplyKind) {
        const family = replies.lists[expect.lastReplyKind];
        const counted = expect.lastReplyKind === 'deleted' && isCountedDeleted(reply);
        rec.check('replyKind', expect.lastReplyKind, reply,
            !!family && (family.indexOf(reply) !== -1 || counted), 'output', turnNumber);
    }
}

// ---------------------------------------------------------------------------
// Judging
// ---------------------------------------------------------------------------

function judgeEntries(item, turns) {
    const last = turns.length ? turns[turns.length - 1].reply : '';
    if (KIND === 'question') {
        return [{
            id: item.id,
            caseId: item.id,
            kind: 'question',
            turn: 1,
            question: item.text,
            rubric: item.expect,
            previousTurn: '',
            answer: last,
        }];
    }
    const entries = [];
    if (item.expect1) {
        entries.push({
            id: item.id + '/1',
            caseId: item.id,
            kind: 'pair',
            turn: 1,
            question: item.q1,
            rubric: item.expect1,
            previousTurn: '',
            answer: turns.length ? turns[0].reply : '',
        });
    }
    if (item.expect) {
        entries.push({
            id: item.id + '/2',
            caseId: item.id,
            kind: 'pair',
            turn: 2,
            question: item.q2,
            rubric: item.expect,
            previousTurn: turns.length > 1 ? turns[0].reply : '',
            answer: last,
        });
    }
    return entries;
}

// judgeCases does its own retrying, so it is called as it is. A turn that
// could not be completed has no answer to grade.
async function judge(rec, item, turns, fail) {
    for (const entry of judgeEntries(item, turns)) {
        const turn = turns[entry.turn - 1];
        if (!turn || turn.failed) continue;
        const given = {
            task: 'grade-answer',
            question: entry.question,
            rubric: entry.rubric,
            previous_turn: entry.previousTurn || '',
            answer: entry.answer,
        };
        const started = performance.now();
        try {
            const verdicts = await judgeCases([entry], creds);
            const verdict = verdicts[0];
            rec.judge({
                turn: verdict.turn,
                question: verdict.question,
                rubric: verdict.rubric,
                answer: verdict.answer,
                choice: verdict.choice,
                pPass: verdict.pPass,
                confidence: verdict.confidence,
            });
            rec.step('judge', {
                turn: entry.turn,
                in: fit(given),
                out: {
                    choice: verdict.choice,
                    pPass: verdict.pPass,
                    confidence: verdict.confidence,
                },
                ms: Math.round(performance.now() - started),
            });
        } catch (error) {
            rec.step('judge', {
                turn: entry.turn,
                in: fit(given),
                ms: Math.round(performance.now() - started),
                error: errorInfo(error),
            });
            fail(error);
        }
    }
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

const selected = makeSelected(ONLY);
const selectedCases = selected(LISTS[KIND]);
if (!selectedCases.length) {
    die('no matching e2e cases: ' + (ONLY || KIND));
}

if (DRY) {
    console.log('credentials: ' + source);
    console.log('eval: ' + EVAL_ID + ' (' + KIND + ')');
    if (WIKIPEDIA)
        console.log('search: wikipedia (Brave disabled)');
    for (const item of selectedCases) {
        console.log('  ' + item.id + ' [' + KIND + '] ' + turnsFor(item).join(' -> '));
    }
    process.exit(0);
}

if (WIKIPEDIA)
    process.stderr.write('search: wikipedia (Brave disabled)\n');

const startedAt = new Date().toISOString();
const cases = [];

for (const item of selectedCases) {
    if (KIND === 'notes' || KIND === 'scope') {
        notesStore.clear();
    }
    const seeded = seed(item);
    const threadId = seeded.threadId;
    const rec = beginCase(item, { prompt: promptFor(item), fixture: fixtureFor(item, seeded.history) });
    const caseStarted = performance.now();
    active = rec;
    let errored = false;
    const fail = err => {
        if (errored || !err) return;
        errored = true;
        rec.error(errorInfo(err).message, errorCause(err));
    };

    const turns = [];
    const prompts = turnsFor(item);
    for (let index = 0; index < prompts.length; index++) {
        activeTurn = index + 1;
        turnFailure = null;
        const turn = await runTurn(prompts[index], threadId, item.ask === 'confirm');
        if (KIND === 'notes' || KIND === 'scope') {
            // Note cleanup runs after the reply. Wait for it so the next turn
            // and the assertions see the final note, and the chain includes it.
            await idleNotes();
        }
        const failure = turn.error || turnFailure;
        rec.step('reply', {
            turn: activeTurn,
            out: { text: turn.reply, attribution: turn.attribution },
            ms: turn.ms,
            error: errorInfo(failure),
        });
        if (failure) fail(failure);
        turns.push({ prompt: turn.prompt, reply: turn.reply, failed: !!failure });
    }

    if (KIND === 'notes') {
        rec.step('notes', { turn: turns.length, out: fit(notesStore.all()) });
    }

    if (item.excluded) rec.exclude(item.excluded);
    if (item.excluded1) rec.exclude(item.excluded1, 1);
    if (item.excluded2) rec.exclude(item.excluded2, 2);

    if (KIND === 'question' || KIND === 'pair') {
        await judge(rec, item, turns, fail);
    }
    if (KIND === 'scope' && item.expect) {
        checkChain(rec, item.expect, turns);
    }
    if (KIND === 'calc') {
        if (item.expect) checkChain(rec, item.expect, turns);
        checkTools(rec, item, turns);
    }
    if (KIND === 'notes' && item.expect) {
        checkNotes(rec, item, turns);
    }

    const lastReply = turns.length ? turns[turns.length - 1].reply : '';
    rec.end({ ms: performance.now() - caseStarted, reply: lastReply });
    active = null;
    activeTurn = 0;
    cases.push(rec);

    const used = [];
    for (const step of rec.chain) {
        if (step.stage === 'tool' && used.indexOf(step.label) === -1) used.push(step.label);
    }
    process.stderr.write('  ' + item.id + '  ' + rec.verdict +
        (turns.length > 1 ? '  turns=' + turns.length : '') +
        '  ' + rec.ms + 'ms' +
        (used.length ? ' tools=[' + used.join(',') + ']' : '') +
        '  ' + lastReply.split('\n').join(' ').slice(0, 80) + '\n');
}

const models = { chat: clay.CF_MODEL, clef: CLEF_MODEL, clairic: CLAIRIC_MODEL };
if (KIND === 'question' || KIND === 'pair') models.judge = JUDGE_MODEL;

const { exitCode } = finishEval(EVAL_ID, {
    startedAt,
    cases,
    models,
    only: ONLY,
    secrets: secretsFrom(creds),
});
process.exit(exitCode);
