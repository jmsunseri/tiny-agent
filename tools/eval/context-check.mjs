#!/usr/bin/env node
/**
 * Context-disclosure end-to-end eval.
 *
 * Runs the production engine with real Brave, Clef, Clairic, chat and tools.
 * The only fixture is the seeded conversation history. Every captured model
 * payload is checked for a sentinel that belongs to an earlier turn, and the
 * controller/history payloads get deterministic size checks.
 *
 * Writes docs/eval/results/context.json. The two deterministic payload checks
 * belong to no single case, so they ride in the envelope under `checks`; a
 * failure there still fails the run.
 *
 * Usage:
 *   npm run eval -- context
 *   npm run eval -- context --dry
 *   npm run eval -- context --only=ctx-clean,ctx-relative   # check only
 *   npm run eval -- context --config=<path>
 */

import { createRequire } from 'node:module';
import { loadCredentials, die } from './config.mjs';
import { argValue, clayFromCreds, installEvalRuntime, makeSelected, run } from './harness.mjs';
import { CONTEXT } from './cases.mjs';
import {
    beginCase, callWithRetry, errorCause, errorInfo, finishEval, secretsFrom,
    CLAIRIC_MODEL, CLEF_MODEL,
} from './result.mjs';

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

const EVAL_ID = argValue('eval', 'context');
const ONLY = argValue('only', null);
const DRY = argv.includes('--dry');
const { creds } = loadCredentials(argValue('config', null));

const selectedCases = makeSelected(ONLY)(CONTEXT);
if (!selectedCases.length) {
    die('no matching context cases: ' + ONLY);
}

const MAX_PREFLIGHT_CHARS = 3500;
const MAX_CONTROLLER_CHARS = 3200;
const MAX_CONTROLLER_DUPLICATES = 0;

if (DRY) {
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
const clay = clayFromCreds(creds);
installEvalRuntime({
    clay,
    persistent: true,
    reseedOnClear: true,
    quiet: true,
});

const engine = require('../../src/pkjs/agent/engine.js');
const history = require('../../src/pkjs/agent/history.js');
const cloudflare = require('../../src/pkjs/agent/cloudflare.js');
const controller = require('../../src/pkjs/agent/controller.js');
const tools = require('../../src/pkjs/agent/tools/index.js');
const settings = require('../../src/pkjs/agent/settings.js');

// The case being recorded right now. The model wrappers run inside the awaited
// flow, so exactly one case is active at a time. `records` holds what the
// sentinel checks read: one entry per captured payload, in call order.
let active = null;
let records = [];
let sentinel = '';

function count(text, needle) {
    if (!needle) return 0;
    return String(text).split(needle).length - 1;
}

function capture(kind, stage, text) {
    const value = String(text || '');
    records.push({
        kind,
        stage,
        chars: value.length,
        sentinel: count(value, sentinel),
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
        const seen = records.some(entry => entry.stage === 'preflight');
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
    const label = clefStage(questions);
    capture('clef', label, state);
    const started = performance.now();
    callWithRetry(() => run(cb => originalClef(state, questions, cb))).then(outcome => {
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
    const label = clairicStage(fields);
    capture('clairic', label, state);
    const started = performance.now();
    callWithRetry(() => run(cb => originalClairic(state, fields, referenceDate, cb))).then(outcome => {
        if (active) {
            active.step('clairic', {
                label,
                in: { state, fields: Object.keys(fields || {}), referenceDate },
                out: outcome.value ? { answers: outcome.value.answers } : null,
                ms: Math.round(performance.now() - started),
                error: errorInfo(outcome.err),
                attempts: outcome.attempts,
            });
        }
        callback(outcome.err, outcome.value);
    });
};

cloudflare.chat = function(model, messages, toolSchemas, options, callback) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    }
    capture('chat', 'chat', JSON.stringify(messages || []));
    const started = performance.now();
    callWithRetry(() => run(cb => originalChat(model, messages, toolSchemas, options, cb))).then(outcome => {
        if (active) {
            active.step('chat', {
                label: 'chat',
                in: {
                    model,
                    messages,
                    // chatTools() hands over {name}, the timezone tool is
                    // wrapped as {function:{name}}; an unnamed schema would
                    // write `undefined` into the file.
                    tools: (toolSchemas || []).map(schema =>
                        (schema && (schema.name || (schema.function && schema.function.name))) || null),
                    options: options || {},
                },
                out: outcome.value ? {
                    text: outcome.value.text,
                    toolCalls: outcome.value.toolCalls,
                    usage: outcome.value.usage,
                    finishReason: outcome.value.finishReason,
                    truncated: outcome.value.truncated,
                } : null,
                ms: Math.round(performance.now() - started),
                error: errorInfo(outcome.err),
                attempts: outcome.attempts,
            });
        }
        callback(outcome.err, outcome.value);
    });
};

tools.execute = function(name, args, ctx, callback) {
    const started = performance.now();
    originalExecute(name, args, ctx, function(result) {
        const sourceName = result && result.data && result.data.source ?
            result.data.source : (result && result.ok ? 'ok' : 'error');
        records.push({
            kind: 'tool',
            stage: 'tool',
            chars: 0,
            sentinel: 0,
            name,
            source: sourceName,
        });
        if (active) {
            active.step('tool', {
                label: name,
                in: { name, args },
                out: result,
                ms: Math.round(performance.now() - started),
            });
        }
        callback(result);
    });
};

function seedCase(item) {
    const threadId = history.clear();
    const turns = [];
    if (item.prior) {
        for (const turn of item.prior) {
            history.append(turn[0], turn[1]);
            turns.push({ role: turn[0], text: turn[1] });
        }
    }
    if (item.longTurns) {
        for (let i = 0; i < item.longTurns; i++) {
            const last = i === item.longTurns - 1;
            const question = 'Long prior question ' + i + ' ' + 'x'.repeat(440);
            const answer = (last ? item.sentinel + ' ' : '') +
                'Long prior answer ' + i + ' ' + 'y'.repeat(440);
            history.append('user', question);
            history.append('assistant', answer);
            turns.push({ role: 'user', text: question });
            turns.push({ role: 'assistant', text: answer });
        }
    }
    return { threadId, turns };
}

// The filler in a long seeded turn is noise in the file; the head of each turn
// plus its length says what was seeded.
function seededTurns(turns) {
    return turns.map(turn => ({
        role: turn.role,
        chars: turn.text.length,
        text: turn.text.length > 200 ? turn.text.slice(0, 200) + '…' : turn.text,
    }));
}

function runTurn(prompt, threadId) {
    return new Promise(resolve => engine.runTurn({
        prompt,
        threadId,
        done: (error, text) => resolve({ error, text }),
    }));
}

// One check per captured payload, in the order the turn made the calls. The
// preflight is allowed to see the seeded history and a tool result is not a
// model payload, so neither can fail; both are recorded as the evidence they
// were.
function runChecks(rec, item) {
    for (const entry of records) {
        if (entry.kind === 'tool') continue;
        if (entry.stage === 'preflight') {
            rec.check('preflightMaySeeHistory', 'allowed', entry.sentinel, true, 'state');
            continue;
        }
        if (item.expectContext) {
            if (entry.stage === 'chat') {
                rec.check('chatSeesPriorTurnOnce', 1, entry.sentinel, entry.sentinel === 1, 'state');
            } else {
                rec.check('priorTurnAtMostOnce.' + entry.stage, 1, entry.sentinel,
                    entry.sentinel <= 1, 'state');
            }
        } else {
            rec.check('noPriorTurn.' + entry.stage, 0, entry.sentinel, entry.sentinel === 0, 'state');
        }
    }
    if (item.expectContext && !records.some(entry => entry.stage === 'chat')) {
        rec.check('chatReached', true, false, false, 'routing');
    }
    const preflight = records.find(entry => entry.stage === 'preflight');
    if (preflight) {
        rec.check('preflightBudget', MAX_PREFLIGHT_CHARS, preflight.chars,
            preflight.chars <= MAX_PREFLIGHT_CHARS, 'state');
    }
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

const startedAt = new Date().toISOString();
const cases = [];

for (const item of selectedCases) {
    const started = performance.now();
    const seeded = seedCase(item);
    const rec = beginCase(item, {
        prompt: item.prompt,
        fixture: {
            sentinel: item.sentinel,
            expectContext: !!item.expectContext,
            priorTurns: seededTurns(seeded.turns),
            longTurns: item.longTurns || 0,
        },
    });
    active = rec;
    records = [];
    sentinel = String(item.sentinel || '');

    const turn = await runTurn(item.prompt, seeded.threadId);
    if (turn.error) {
        rec.error(errorInfo(turn.error).message, errorCause(turn.error));
    } else {
        rec.step('reply', { out: { text: turn.text || '' } });
        runChecks(rec, item);
    }

    rec.end({ ms: performance.now() - started, reply: turn.text || '' });
    active = null;
    cases.push(rec);
}

// These two do not depend on a case: the controller payload and the history
// window are the same whatever the prompt was.
const checks = {
    controller: controllerCheck(),
    history: historyCheck(),
};
if (!checks.controller.ok) {
    console.error('controller payload over budget or duplicated');
}
if (!checks.history.ok) {
    console.error('history window over budget or lost the newest turn');
}

const { exitCode } = finishEval(EVAL_ID, {
    startedAt,
    cases,
    models: { clef: CLEF_MODEL, clairic: CLAIRIC_MODEL, chat: settings.getModelId() },
    only: ONLY,
    secrets: secretsFrom(creds),
    extra: { checks },
});
const payloadOk = checks.controller.ok && checks.history.ok;
process.exit(exitCode || (payloadOk ? 0 : 1));
