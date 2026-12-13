/**
 * Ask the production router (Clef) where each follow-up actually goes.
 *
 * Runs the real tools.criteria() and router.decide() with a state built the
 * same way engine.buildState() builds it, so the answer reflects production.
 * One run holds both sets: the follow-ups from PAIRS (routed with the curated
 * turn-1 exchange as their prior context) and the two-action prompts from
 * MULTI.
 *
 * Writes docs/eval/results/routing.json.
 *
 * Usage:
 *   npm run eval -- routing
 *   npm run eval -- routing --only=p1,multi-timer-weather   # check only
 *   npm run eval -- routing --config=<path>
 *
 * --multi and --report=<path> are still accepted and do nothing: both sets run
 * in one invocation now, and the prompts come from ./cases.mjs.
 */

import { createRequire } from 'node:module';
import { loadCredentials, die } from './config.mjs';
import { argValue, clayFromCreds, installEvalRuntime, makeSelected, run } from './harness.mjs';
import { MULTI, PAIRS } from './cases.mjs';
import {
    beginCase, callWithRetry, errorCause, errorInfo, finishEval, secretsFrom,
    CLEF_MODEL,
} from './result.mjs';

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

const EVAL_ID = argValue('eval', 'routing');
const ONLY = argValue('only', null);
const { creds } = loadCredentials(argValue('config', null));

for (const arg of argv) {
    if (arg === '--multi' || arg.startsWith('--report=')) {
        console.error('note: ' + arg + ' is ignored; the prompts come from tools/eval/cases.mjs');
    }
}

// settings.readSettings() JSON.parses localStorage; hand it the real values
// (never printed) so tools.criteria() matches production.
const clay = clayFromCreds(creds);
installEvalRuntime({
    clay,
    persistent: false,
    quiet: true,
});

const cloudflare = require('../../src/pkjs/agent/cloudflare.js');
const tools = require('../../src/pkjs/agent/tools/index.js');
const router = require('../../src/pkjs/agent/router.js');
const engine = require('../../src/pkjs/agent/engine.js');

// Use the production builder so this probe cannot drift from the state the
// router actually sees (the units line alone used to differ).
function buildState(prompt, priorContext) {
    return engine.buildState(prompt, priorContext, null);
}

const criteria = tools.criteria();

// A pair probe routes the follow-up alone, so its title names the turn it
// follows; a multi probe carries its own short expectation and titles itself.
const probes = [
    ...PAIRS.map(pair => ({
        id: pair.id,
        item: pair,
        prompt: pair.q2,
        title: '“' + pair.q2 + '” after “' + pair.q1 + '”',
        prior: 'User: ' + pair.q1 + '\nAssistant: ' + String(pair.expect1 || '').trim(),
        priorAnswer: pair.expect1 || '',
        expect: null,
        promptSource: 'tools/eval/cases/pairs.mjs',
        note: 'the prior exchange is the curated turn-1 answer (expect1), not a live turn-1 run',
    })),
    ...MULTI.map(entry => ({
        id: entry.id,
        item: entry,
        prompt: entry.prompt,
        title: undefined,
        prior: null,
        priorAnswer: null,
        expect: entry.expect,
        promptSource: 'tools/eval/cases/multi.mjs',
        note: 'no prior exchange',
    })),
];

const selectedProbes = makeSelected(ONLY)(probes);
if (!selectedProbes.length) {
    die('no matching routing cases: ' + ONLY);
}

// The case being recorded right now. The model wrapper runs inside the awaited
// flow, so exactly one case is active at a time.
let active = null;
const originalClef = cloudflare.clef;

cloudflare.clef = function(state, questions, callback) {
    const started = performance.now();
    callWithRetry(() => run(cb => originalClef(state, questions, cb))).then(outcome => {
        if (active) {
            active.step('clef', {
                label: 'router',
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

const startedAt = new Date().toISOString();
const cases = [];

for (const probe of selectedProbes) {
    const started = performance.now();
    const state = buildState(probe.prompt, probe.prior);
    const rec = beginCase(probe.item, {
        prompt: probe.prompt,
        title: probe.title,
        fixture: {
            promptSource: probe.promptSource,
            prior: probe.prior,
            priorAnswer: probe.priorAnswer,
            note: probe.note,
        },
    });
    active = rec;

    const routed = await run(callback => router.decide(state, criteria, callback));
    if (routed.err) {
        rec.error(errorInfo(routed.err).message, errorCause(routed.err));
    } else {
        const decision = routed.value || {};
        rec.step('router', {
            label: 'decide',
            in: { criteria: Object.keys(criteria) },
            out: decision,
        });
        // Only the multi probes carry an expectation; a pair probe records
        // where the follow-up went and has nothing to fail.
        if (probe.expect) {
            rec.check('expectKind', 'multi', decision.kind, decision.kind === 'multi');
        }
    }

    rec.end({ ms: performance.now() - started });
    active = null;
    cases.push(rec);
}

const { exitCode } = finishEval(EVAL_ID, {
    startedAt,
    cases,
    models: { clef: CLEF_MODEL },
    only: ONLY,
    secrets: secretsFrom(creds),
});
process.exit(exitCode);
