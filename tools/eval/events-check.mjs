#!/usr/bin/env node
/**
 * Event lookup evaluation.
 *
 * Runs the production agent turn with live Clef, Clairic, Brave and the web
 * search pipeline. Event questions must route to websearch, a structured
 * schedule page must yield a future event, and a snippet fallback must never
 * answer "next" with a date that has already passed.
 *
 * Writes docs/eval/results/events.json.
 *
 * Usage:
 *   npm run eval -- events
 *   npm run eval -- events --only=ev-saints-next,ev-pearl-jam   # check only, writes nothing
 *   npm run eval -- events --dry
 *   npm run eval -- events --config=<path>
 *   npm run eval -- events --eval=<id>                          # write results/<id>.json
 */

import { createRequire } from 'node:module';
import { loadCredentials, die } from './config.mjs';
import { argValue, clayFromCreds, installEvalRuntime, makeSelected, run } from './harness.mjs';
import { EVENTS } from './cases.mjs';
import {
    beginCase, callWithRetry, errorCause, errorInfo, finishEval, secretsFrom,
    CLAIRIC_MODEL, CLEF_MODEL,
} from './result.mjs';

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

const EVAL_ID = argValue('eval', 'events');
const ONLY = argValue('only', null);
const DRY = argv.includes('--dry');
const { creds, source } = loadCredentials(argValue('config', null));

const EVAL_LAT = 25.0330;
const EVAL_LON = 121.5654;

const clay = clayFromCreds(creds);
installEvalRuntime({
    clay,
    persistent: true,
    reseedOnClear: true,
    quiet: true,
    seed: {
        oldLat: String(EVAL_LAT),
        oldLon: String(EVAL_LON),
        oldLocationAt: String(Date.now()),
    },
});

const engine = require('../../src/pkjs/agent/engine.js');
const history = require('../../src/pkjs/agent/history.js');
const cloudflare = require('../../src/pkjs/agent/cloudflare.js');
const tools = require('../../src/pkjs/agent/tools/index.js');

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH_PATTERN = MONTHS.join('|');

// The case being recorded right now, and which turn of it is running. The
// wrappers below run inside the awaited flow, so exactly one turn is active.
let active = null;
let activeTurn = 0;

const baseClef = cloudflare.clef;
const baseClairic = cloudflare.clairic;
const baseChat = cloudflare.chat;
const baseExecute = tools.execute;

// A chain step is evidence, not a transcript of the whole payload: a page read
// or a ten-result search would otherwise make one step the size of the file.
const MAX_STEP_TEXT = 6000;
const MAX_STEP_ITEMS = 12;
const MAX_MESSAGE_CHARS = 12000;

function clip(value, max) {
    const text = String(value == null ? '' : value);
    return text.length > max ? text.slice(0, max) + '… [' + text.length + ' chars]' : text;
}

function trimValue(value, depth) {
    if (typeof value === 'string') {
        return clip(value, MAX_STEP_TEXT);
    }
    if (Array.isArray(value)) {
        return value.slice(0, MAX_STEP_ITEMS).map(item => trimValue(item, depth + 1));
    }
    if (value && typeof value === 'object' && depth < 8) {
        const out = {};
        for (const key of Object.keys(value)) {
            out[key] = trimValue(value[key], depth + 1);
        }
        return out;
    }
    return value;
}

function schemaName(schema) {
    if (!schema) {
        return null;
    }
    if (schema.function && schema.function.name) {
        return schema.function.name;
    }
    return schema.name || null;
}

function chatIn(model, messages, schemas) {
    return {
        model: model || null,
        messages: (messages || []).map(message => ({
            role: message && message.role ? message.role : null,
            chars: message && message.content ? String(message.content).length : 0,
            content: clip(message && message.content, MAX_MESSAGE_CHARS),
        })),
        tools: (schemas || []).map(schemaName),
    };
}

function toolOut(result) {
    if (!result) {
        return { ok: false, error: 'the tool returned nothing', text: null, data: null };
    }
    return {
        ok: !!result.ok,
        error: result.error ? String(result.error) : null,
        text: clip(result.text, MAX_STEP_TEXT),
        data: trimValue(result.data === undefined ? null : result.data, 0),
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
    const started = performance.now();
    const label = clefStage(questions);
    callWithRetry(() => run(cb => baseClef(state, questions, cb))).then(outcome => {
        if (active) {
            active.step('clef', {
                label,
                turn: activeTurn,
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
    callWithRetry(() => run(cb => baseClairic(state, fields, referenceDate, cb))).then(outcome => {
        if (active) {
            active.step('clairic', {
                turn: activeTurn,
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

cloudflare.chat = function(model, messages, schemas, options, callback) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    }
    const started = performance.now();
    callWithRetry(() => run(cb => baseChat(model, messages, schemas, options, cb))).then(outcome => {
        const response = outcome.value;
        if (active) {
            active.step('chat', {
                turn: activeTurn,
                in: chatIn(model, messages, schemas),
                out: response ? {
                    text: clip(response.text, MAX_STEP_TEXT),
                    toolCalls: (response.toolCalls || []).map(item => item.name),
                    finishReason: response.finishReason || null,
                    truncated: !!response.truncated,
                } : null,
                ms: Math.round(performance.now() - started),
                error: errorInfo(outcome.err),
                attempts: outcome.attempts,
            });
        }
        callback(outcome.err, response);
    });
};

tools.execute = function(name, args, ctx, callback) {
    const started = performance.now();
    return baseExecute(name, args, ctx, function(result) {
        if (active) {
            active.step('tool', {
                label: name,
                turn: activeTurn,
                in: { name, args },
                out: toolOut(result),
                ms: Math.round(performance.now() - started),
            });
        }
        callback(result);
    });
};

const selected = makeSelected(ONLY);

function runTurn(prompt, threadId) {
    const started = performance.now();
    return new Promise(resolve => engine.runTurn({
        prompt: prompt,
        threadId: threadId,
        done: (error, text) => resolve({
            prompt: prompt,
            error: error || null,
            reply: text || '',
            ms: Math.round(performance.now() - started),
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

// replyDates assumes the current year for undated replies ("December 14").
// A January date answered in late December is next year's game, so roll
// occurrences that are long past forward a year; a date only days in the
// past stays past, which is the regression this check exists to catch.
function replyDateIsFuture(date) {
    const today = startOfToday();
    let timestamp = date.timestamp;
    if (timestamp >= today) {
        return true;
    }
    if (!date.dated && today - timestamp > 60 * 24 * 60 * 60 * 1000) {
        const parsed = new Date(timestamp);
        timestamp = Date.UTC(parsed.getUTCFullYear() + 1, parsed.getUTCMonth(), parsed.getUTCDate(), 12);
    }
    return timestamp >= today;
}

function isoOrNull(value) {
    const time = Number(value);
    return isFinite(time) ? new Date(time).toISOString() : null;
}

function eventTime(event) {
    return { when: event.when, at: isoOrNull(event.when) };
}

// The structured event a turn's tool result carried, read back off the chain.
function eventFromChain(rec, turn) {
    for (const step of rec.chain) {
        if (step.stage === 'tool' && step.turn === turn && step.out && step.out.data && step.out.data.event) {
            return step.out.data.event;
        }
    }
    return null;
}

function toolsFromChain(rec, turn) {
    return rec.chain
        .filter(step => step.stage === 'tool' && step.turn === turn)
        .map(step => step.label);
}

// The two phrasings the app uses when it cannot tell what the user means.
const CLARIFICATION_PHRASES = ['could you clarify', 'not sure which'];

function runChecks(rec, item, turns) {
    const first = turns[0] || {};
    const called = toolsFromChain(rec, 1);
    const event = eventFromChain(rec, 1);

    if (item.expectTool) {
        rec.check('expectTool', item.expectTool, called, called.indexOf(item.expectTool) !== -1, 'routing', 1);
    }
    if (item.expectReplyAny) {
        rec.check('expectReplyAny', item.expectReplyAny, first.reply,
            containsAny(first.reply, item.expectReplyAny), 'output', 1);
    }
    if (item.expectReplyAbsent) {
        rec.check('expectReplyAbsent', item.expectReplyAbsent, first.reply,
            !containsAny(first.reply, item.expectReplyAbsent), 'output', 1);
    }
    if (item.expectReplyAny) {
        rec.check('replyNotClarification', 'no clarification request', first.reply,
            !containsAny(first.reply, CLARIFICATION_PHRASES), 'output', 1);
    }
    if (item.expectEvent) {
        rec.check('expectEvent', 'a structured event', event, !!event, 'app', 1);
        if (event) {
            rec.check('eventInFuture', 'an event after today', eventTime(event),
                event.when > startOfToday(), 'app', 1);
        }
    }
    if (item.expectFutureReplyDate) {
        const dates = replyDates(first.reply);
        rec.check('replyHasDate', 'a date in the reply', dates.map(date => date.text),
            dates.length > 0, 'output', 1);
        if (dates.length) {
            rec.check('replyHasFutureDate', 'a date after today', dates.map(date => ({
                text: date.text,
                at: isoOrNull(date.timestamp),
                future: replyDateIsFuture(date),
            })), dates.some(replyDateIsFuture), 'output', 1);
        }
    }
    if (item.expectNoPastDate) {
        const past = replyDates(first.reply)
            .filter(date => date.dated && date.timestamp < startOfToday());
        rec.check('replyNoPastDate', 'no past date', past.map(date => date.text),
            past.length === 0, 'output', 1);
        if (event) {
            rec.check('eventNotInPast', 'an event after today', eventTime(event),
                !(event.when < startOfToday()), 'app', 1);
        }
    }
    if (item.followUp) {
        const second = turns[1] || {};
        if (item.expectFollowupAny) {
            rec.check('expectFollowupAny', item.expectFollowupAny, second.reply,
                containsAny(second.reply, item.expectFollowupAny), 'output', 2);
        }
        rec.check('followupNotClarification', 'no clarification request', second.reply,
            !containsAny(second.reply, CLARIFICATION_PHRASES), 'output', 2);
    }
}

const probes = selected(EVENTS);
if (!probes.length) {
    die('no matching event cases: ' + ONLY);
}

console.error('credentials: ' + source);
console.error('chat model (used by synthesis): ' + creds.model);
console.error('cases: ' + probes.map(item => item.id).join(', '));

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

const startedAt = new Date().toISOString();
const cases = [];

for (const item of probes) {
    // The page cache is an optimization for the phone. The eval should see the
    // live page, not a result from the previous case or run.
    localStorage.removeItem('ta.pagecache');
    const threadId = history.clear();
    const started = performance.now();
    const rec = beginCase(item, {
        prompt: item.followUp ? [item.prompt, item.followUp] : item.prompt,
        fixture: {
            location: { lat: EVAL_LAT, lon: EVAL_LON },
            thread: threadId,
            pageCacheCleared: true,
            now: new Date().toISOString(),
        },
    });
    active = rec;

    const turns = [];
    activeTurn = 1;
    turns.push(await runTurn(item.prompt, threadId));
    rec.step('reply', {
        turn: 1,
        out: { text: turns[0].reply, ms: turns[0].ms },
        error: errorInfo(turns[0].error),
    });
    if (item.followUp) {
        activeTurn = 2;
        turns.push(await runTurn(item.followUp, threadId));
        rec.step('reply', {
            turn: 2,
            out: { text: turns[1].reply, ms: turns[1].ms },
            error: errorInfo(turns[1].error),
        });
    }

    const failed = turns.findIndex(turn => turn.error);
    if (failed !== -1) {
        const error = turns[failed].error;
        rec.error('turn ' + (failed + 1) + ': ' + errorInfo(error).message, errorCause(error));
    }

    runChecks(rec, item, turns);
    rec.end({ ms: performance.now() - started, reply: turns[0].reply });
    console.error(rec.verdict + ' ' + item.id + ' ' + rec.ms + 'ms');
    active = null;
    cases.push(rec);
}

const { exitCode } = finishEval(EVAL_ID, {
    startedAt,
    cases,
    models: { clef: CLEF_MODEL, clairic: CLAIRIC_MODEL, chat: creds.model },
    only: ONLY,
    secrets: secretsFrom(creds),
});
process.exit(exitCode);
