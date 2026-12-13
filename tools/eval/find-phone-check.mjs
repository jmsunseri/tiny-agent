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
 * Writes docs/eval/results/find-phone.json.
 *
 * Usage:
 *   npm run eval -- find-phone
 *   npm run eval -- find-phone --only=fp-find,fp-stop   # check only
 *   npm run eval -- find-phone --dry
 *   npm run eval -- find-phone --config=<path>
 *
 * Exit codes:
 *   0  every case passed
 *   1  a case failed, errored or was uncertain
 */

import { createRequire } from 'node:module';
import { loadCredentials, die } from './config.mjs';
import { argValue, clayFromCreds, installEvalRuntime, makeSelected, run } from './harness.mjs';
import { FIND_PHONE } from './cases.mjs';
import {
    beginCase, callWithRetry, errorCause, errorInfo, finishEval, secretsFrom,
    CLAIRIC_MODEL, CLEF_MODEL,
} from './result.mjs';

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

const EVAL_ID = argValue('eval', 'find-phone');
const ONLY = argValue('only', null);
const DRY = argv.includes('--dry');
const { creds } = loadCredentials(argValue('config', null));

// The case being recorded right now. The model wrappers and the stubs run
// inside the awaited flow, so exactly one case is active at a time.
let active = null;
// The router's question set carries the resolution questions, so the first
// Clef call of a case is the resolver's pass and a later one is a re-route.
let preflightSeen = false;
let phoneCapture = [];

const clay = clayFromCreds(creds);
installEvalRuntime({
    clay,
    persistent: true,
    quiet: true,
    pebbleExtra: {
        subscribeToSource(options) {
            phoneCapture.push({ kind: 'subscribe', category: options.category, item: options.item });
            // Subscribing is what starts the ring, so the stub reports the
            // phone as ringing straight away.
            const envelope = {
                instances: [{
                    properties: { ringing: { boolean: { value: true } } }
                }]
            };
            if (active) {
                active.step('tool', {
                    label: 'phone.subscribeToSource',
                    in: { category: options.category, item: options.item },
                    out: envelope,
                });
            }
            if (options.onData) {
                options.onData(envelope);
            }
            return {};
        },
        invokeAction(request) {
            phoneCapture.push({ kind: 'action', action: request.action, plugin: request.plugin });
            if (active) {
                active.step('tool', { label: 'phone.invokeAction', in: request, out: { ok: true } });
            }
            return Promise.resolve({ ok: true });
        },
    },
});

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

const selected = makeSelected(ONLY);

// tools.execute uses the single-argument (result) callback shape, unlike the
// Cloudflare calls that use (err, value).
function runTool(fn) {
    return new Promise(resolve => fn(result => resolve(result)));
}

const baseClef = cloudflare.clef;
const baseClairic = cloudflare.clairic;

function clefStage(questions) {
    if (questions && questions.answer_source) {
        return 'controller';
    }
    if (questions && questions.needs_resolution) {
        if (preflightSeen) {
            return 'router';
        }
        preflightSeen = true;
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
    const label = clefStage(questions);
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
    const label = clairicStage(fields);
    callWithRetry(() => run(cb => baseClairic(state, fields, referenceDate, cb))).then(outcome => {
        if (active) {
            active.step('clairic', {
                label,
                in: { state, fields: Object.keys(fields || {}) },
                out: outcome.value ? { answers: outcome.value.answers } : null,
                ms: Math.round(performance.now() - started),
                error: errorInfo(outcome.err),
                attempts: outcome.attempts,
            });
        }
        callback(outcome.err, outcome.value);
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
    const resolverStarted = performance.now();
    const resolved = await run(callback => resolver.resolve(prompt, [], callback));
    if (resolved.err) {
        active.step('resolver', {
            in: { prompt },
            ms: Math.round(performance.now() - resolverStarted),
            error: errorInfo(resolved.err),
        });
        return { error: resolved.err };
    }
    const resolution = resolved.value || {};
    active.step('resolver', {
        in: { prompt },
        out: resolution,
        ms: Math.round(performance.now() - resolverStarted),
    });
    const ctx = contextFor(prompt, resolution);
    let decision = resolution.decision;
    if (!decision && resolution.needed) {
        const state = engine.buildTurnState(ctx.resolvedPrompt, ctx.relevantContext, ctx);
        const criteria = tools.criteria();
        const routerStarted = performance.now();
        const routed = await run(callback => router.decide(state, criteria, callback));
        if (routed.err) {
            active.step('router', {
                in: { state, criteria: Object.keys(criteria) },
                ms: Math.round(performance.now() - routerStarted),
                error: errorInfo(routed.err),
            });
            return { error: routed.err, resolution, ctx };
        }
        decision = routed.value;
    }
    active.step('decision', {
        out: decision ? {
            tool: decision.tool || null,
            kind: decision.kind || null,
            reason: decision.reason || null,
            via: decision.via || null,
            needsSynthesis: typeof decision.needsSynthesis === 'boolean' ? decision.needsSynthesis : null,
            usesPrior: !!decision.usesPrior,
            topProbability: typeof decision.topProbability === 'number' ? decision.topProbability : null,
        } : null,
    });
    return { resolution, ctx, decision };
}

function extractStateFor(decision, ctx) {
    return decision.usesPrior
        ? engine.buildTurnState(ctx.resolvedPrompt, ctx.relevantContext, ctx)
        : engine.buildTurnState(ctx.resolvedPrompt, '', ctx);
}

function runChecks(rec, item, row) {
    if (item.expectTool !== undefined) {
        rec.check('expectTool', item.expectTool, row.tool, row.tool === item.expectTool);
    }
    if (item.control || !row.ranTool) {
        return;
    }
    if (item.expectAction) {
        rec.check('expectAction', item.expectAction, row.action, row.action === item.expectAction);
    }
    // The stubbed phone bridge is the evidence: a ring must subscribe to the
    // phone source and call the ring action, a stop must call the stop action.
    const subscribe = row.calls.find(call => call.kind === 'subscribe');
    const action = row.calls.find(call => call.kind === 'action');
    if (item.expectAction === 'ring') {
        rec.check('sourceSubscription', true, !!subscribe, !!subscribe, 'app');
        rec.check('ringAction', 'ring', action ? action.action : null,
            !!action && action.action === 'ring', 'app');
    } else if (item.expectAction === 'stop') {
        rec.check('stopAction', 'stop', action ? action.action : null,
            !!action && action.action === 'stop', 'app');
    }
    const needles = item.expectReplyContains == null ? [] :
        (Array.isArray(item.expectReplyContains) ? item.expectReplyContains : [item.expectReplyContains]);
    for (const needle of needles) {
        rec.check('expectReplyContains', needle, row.reply,
            String(row.reply || '').indexOf(needle) !== -1);
    }
}

const probes = selected(FIND_PHONE);
if (!probes.length) {
    die('no matching find-phone cases: ' + ONLY);
}

if (DRY) {
    for (const item of probes) {
        console.log(item.id + '  "' + item.prompt + '"');
        if (item.expect) {
            console.log('    expect: ' + item.expect);
        }
    }
    process.exit(0);
}

const startedAt = new Date().toISOString();
const cases = [];

for (const item of probes) {
    const prompt = item.prompt;
    const started = performance.now();
    findPhone.reset();
    phoneCapture = [];
    preflightSeen = false;

    const rec = beginCase(item, {
        prompt,
        fixture: {
            now: new Date().toISOString(),
            phone: {
                subscribed: findPhone.isSubscribed(),
                ringing: findPhone.isRinging(),
            },
            stubs: {
                'Pebble.subscribeToSource': { instances: [{ properties: { ringing: { boolean: { value: true } } } }] },
                'Pebble.invokeAction': { ok: true },
            },
        },
    });
    active = rec;

    const row = {
        tool: null,
        kind: null,
        action: null,
        calls: [],
        extracted: null,
        reply: '',
        ranTool: false,
    };

    const routed = await route(prompt);
    if (routed.error) {
        rec.error(errorInfo(routed.error).message, errorCause(routed.error));
    } else {
        const decision = routed.decision || {};
        const ctx = routed.ctx;
        row.tool = decision.tool || null;
        row.kind = decision.kind || null;

        if (item.control) {
            // Route-only control; no tool execution.
        } else if (row.tool === 'find_phone') {
            const extractStarted = performance.now();
            const extracted = await run(callback =>
                extract.run(findPhoneTool, extractStateFor(decision, ctx), callback));
            if (extracted.err) {
                rec.error(errorInfo(extracted.err).message, errorCause(extracted.err));
            } else {
                const extraction = extracted.value || {};
                const args = extraction.args || {};
                row.extracted = {
                    args: args,
                    issues: extraction.issues || [],
                    truncated: !!extraction.truncated,
                };
                rec.step('clairic', {
                    label: 'extraction',
                    out: {
                        args: row.extracted.args,
                        issues: row.extracted.issues,
                        truncated: row.extracted.truncated,
                    },
                    ms: Math.round(performance.now() - extractStarted),
                });
                const toolStarted = performance.now();
                const result = await runTool(callback =>
                    tools.execute('find_phone', args, ctx, callback));
                const ok = !!(result && result.ok);
                rec.step('tool', {
                    label: 'find_phone',
                    in: { name: 'find_phone', args: args },
                    out: {
                        ok: ok,
                        data: result ? result.data : null,
                        text: result ? result.text : null,
                        error: result ? result.error : null,
                    },
                    ms: Math.round(performance.now() - toolStarted),
                });
                if (!ok) {
                    const message = (result && result.error) || 'find_phone tool failed';
                    row.reply = templates.errorText(result || {});
                    rec.error(message, 'app');
                } else {
                    const data = result.data || {};
                    row.action = data.action || null;
                    row.reply = result.text || templates.forTool('find_phone', args, result, ctx).text;
                    row.ranTool = true;
                    rec.step('reply', {
                        out: { text: row.reply, source: result.text ? 'tool' : 'template' },
                    });
                }
            }
        }
        // A route to any other tool runs nothing here; expectTool records it.
        row.calls = phoneCapture.map(call => call.kind === 'subscribe' ?
            { kind: 'subscribe', category: call.category } :
            { kind: 'action', action: call.action });
        runChecks(rec, item, row);
    }

    rec.end({ ms: performance.now() - started, reply: row.reply });
    active = null;
    cases.push(rec);
}

const { exitCode } = finishEval(EVAL_ID, {
    startedAt,
    cases,
    models: { clef: CLEF_MODEL, clairic: CLAIRIC_MODEL },
    only: ONLY,
    secrets: secretsFrom(creds),
});
process.exit(exitCode);
