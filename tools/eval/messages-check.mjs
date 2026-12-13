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
 * Writes docs/eval/results/messages.json.
 *
 * Usage:
 *   npm run eval -- messages
 *   npm run eval -- messages --only=msg-text-late,msg-beeper   # check only
 *   npm run eval -- messages --dry
 *   npm run eval -- messages --config=<path>
 *
 * Exit codes:
 *   0  every case passed
 *   1  a case failed, errored or was uncertain
 */

import { createRequire } from 'node:module';
import { loadCredentials, die } from './config.mjs';
import { argValue, clayFromCreds, installEvalRuntime, makeSelected, run } from './harness.mjs';
import { MESSAGES } from './cases.mjs';
import {
    beginCase, callWithRetry, errorCause, errorInfo, finishEval, secretsFrom,
    CLAIRIC_MODEL, CLEF_MODEL,
} from './result.mjs';

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

const EVAL_ID = argValue('eval', 'messages');
const ONLY = argValue('only', null);
const DRY = argv.includes('--dry');
const { creds } = loadCredentials(argValue('config', null));

const clay = clayFromCreds(creds);
installEvalRuntime({
    clay,
    persistent: true,
    quiet: true,
    pebbleExtra: {
        enumeratePlugins() {
            return [{
                uuid: BEEPER_PLUGIN,
                name: 'Beeper (Index)',
                actions: [{ name: 'send_instant_message' }],
            }];
        },
        invokeAction(request) {
            // The recorded call is the decision the app made: what it asked the
            // bridge for, and what the stub answered.
            const call = {
                plugin: request.plugin,
                action: request.action,
                args: request.args || {},
            };
            sendCalls.push(call);
            const name = request.args.contact_name || request.args.contactName || '';
            call.result = { ok: true, text: 'Sent to ' + name };
            return Promise.resolve(call.result);
        },
    },
});

const BEEPER_PLUGIN = '00000000-0000-0000-0002-000000000002';
let sendCalls = [];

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

const selected = makeSelected(ONLY);

// tools.execute uses the single-argument (result) callback shape, unlike the
// Cloudflare calls that use (err, value).
function runTool(fn) {
    return new Promise(resolve => fn(result => resolve(result)));
}

// The case being recorded right now. The model wrappers run inside the
// awaited flow, so exactly one case is active at a time.
let active = null;

const baseClef = cloudflare.clef;
const baseClairic = cloudflare.clairic;

function clefStage(questions) {
    if (questions && questions.answer_source) {
        return 'controller';
    }
    if (questions && questions.needs_resolution) {
        return active && active.chain.some(step => step.stage === 'clef' && step.label === 'preflight') ?
            'router' : 'preflight';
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
        const routed = await run(callback => router.decide(state, tools.criteria(), callback));
        if (routed.err) {
            return { error: routed.err, resolution, ctx };
        }
        decision = routed.value;
    }
    active.step('decision', {
        out: decision ? {
            tool: decision.tool || null,
            kind: decision.kind || null,
            reason: decision.reason || null,
            needsSynthesis: typeof decision.needsSynthesis === 'boolean' ? decision.needsSynthesis : null,
            usesPrior: !!decision.usesPrior,
        } : null,
    });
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

function runChecks(rec, item, row) {
    const routedTool = effectiveTool(row);
    if (item.expectTool) {
        rec.check('expectTool', item.expectTool, routedTool, routedTool === item.expectTool);
    }
    if (item.forbidTool) {
        rec.check('forbidTool', 'not ' + item.forbidTool, routedTool, routedTool !== item.forbidTool);
    }
    if (item.control) {
        return;
    }
    const extracted = row.extracted || {};
    const args = extracted.args || {};
    const issues = extracted.issues || [];
    rec.check('extractIssues', 'none', issues.map(issue => issue.field), issues.length === 0, 'extraction');
    if (item.expectRecipient) {
        rec.check('expectRecipient', item.expectRecipient, args.recipient,
            contains(args.recipient, item.expectRecipient));
    }
    if (item.expectTextContains) {
        rec.check('expectTextContains', item.expectTextContains, args.text,
            contains(args.text, item.expectTextContains));
    }
    if (item.expectTextExcludes) {
        rec.check('expectTextExcludes', 'no ' + item.expectTextExcludes, args.text,
            !contains(args.text, item.expectTextExcludes));
    }
    if (item.expectConnection) {
        rec.check('expectConnection', item.expectConnection, args.connection,
            contains(args.connection, item.expectConnection));
    }
    if (item.expectErrorContains) {
        const shown = row.error || row.reply;
        rec.check('expectErrorContains', item.expectErrorContains, shown,
            contains(shown, item.expectErrorContains));
    }
    if (item.expectNoSend) {
        rec.check('expectNoSend', 0, row.calls.length, row.calls.length === 0);
    } else if (!item.expectErrorContains) {
        rec.check('expectCalls', 1, row.calls.length, row.calls.length === 1);
        if (row.calls.length === 1) {
            const call = row.calls[0];
            rec.check('sendAction', 'send_instant_message', call.action,
                call.action === 'send_instant_message', 'app');
            rec.check('sendPlugin', BEEPER_PLUGIN, call.plugin, call.plugin === BEEPER_PLUGIN, 'app');
            if (item.expectContactName) {
                rec.check('expectContactName', item.expectContactName, call.args.contact_name,
                    contains(call.args.contact_name, item.expectContactName));
            }
            if (item.expectSendTextContains) {
                rec.check('expectSendTextContains', item.expectSendTextContains, call.args.text,
                    contains(call.args.text, item.expectSendTextContains));
            }
        }
    }
    if (item.expectReplyContains) {
        rec.check('expectReplyContains', item.expectReplyContains, row.reply,
            contains(row.reply, item.expectReplyContains));
    }
}

const probes = selected(MESSAGES);
if (!probes.length) {
    die('no matching message cases: ' + ONLY);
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
    messages.clearRoutes();
    sendCalls = [];
    const started = performance.now();
    const rec = beginCase(item, {
        prompt,
        fixture: {
            now: new Date().toISOString(),
            bridge: {
                plugin: BEEPER_PLUGIN,
                name: 'Beeper (Index)',
                action: 'send_instant_message',
            },
            rememberedRoutes: 'cleared',
        },
    });
    active = rec;
    const row = {
        tool: null,
        kind: null,
        calls: [],
        extracted: null,
        reply: '',
        code: null,
        error: null,
    };

    const routed = await route(prompt);
    if (routed.error) {
        // The turn never reached a routing decision: a model call failed.
        rec.error(errorInfo(routed.error).message, errorCause(routed.error));
    } else {
        const decision = routed.decision || {};
        const ctx = routed.ctx;
        row.tool = decision.tool || null;
        row.kind = decision.kind || null;

        if (item.control) {
            // Route-only control; no tool execution.
        } else if (row.kind === 'tool' && row.tool === 'send_message') {
            const extracted = await run(callback =>
                extract.run(sendMessageTool, extractStateFor(decision, ctx), callback));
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
                const toolStarted = performance.now();
                const result = await runTool(callback =>
                    tools.execute('send_message', args, ctx, callback));
                rec.step('tool', {
                    label: 'send_message',
                    in: { name: 'send_message', args },
                    out: {
                        ok: !!(result && result.ok),
                        text: result ? result.text : null,
                        data: result ? result.data : null,
                        error: result ? result.error : null,
                        code: result ? result.code : null,
                    },
                    ms: Math.round(performance.now() - toolStarted),
                });
                // What the stubbed bridge was asked for, and what it answered.
                for (const call of sendCalls) {
                    rec.step('tool', {
                        label: 'beeper',
                        in: { plugin: call.plugin, action: call.action, args: call.args },
                        out: call.result,
                    });
                }
                if (!result || !result.ok) {
                    row.error = (result && result.error) || 'send_message tool failed';
                    row.code = result && result.code;
                    row.reply = templates.errorText(result || {});
                    // A refusal the case asked for (an unsupported service) is an
                    // expectation, not a broken turn.
                    if (!item.expectErrorContains && !item.allowError) {
                        rec.error(row.error, 'app');
                    }
                } else {
                    row.reply = result.text || templates.forTool('send_message', args, result, ctx).text;
                }
                rec.step('reply', {
                    out: {
                        text: row.reply,
                        production: !result || !result.ok ? 'error-text' :
                            (result.text ? 'tool-text' : 'template'),
                    },
                });
            }
        } else {
            // The turn did not pick send_message, so the tool never ran. The
            // routing check below carries that; it is not a broken turn.
            row.error = 'routed to ' + effectiveTool(row);
        }
        row.calls = sendCalls.slice();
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
