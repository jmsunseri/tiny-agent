/**
 * Compare the old two-call preflight with the combined preflight.
 *
 * Old: a standalone resolution-signal Clef + router.decide (Clef) for a
 * clean request. (resolver.detect was removed from production; the old
 * arm below reconstructs it from cloudflare.clef + router helpers.)
 * New: resolver.preflight (one Clef call) for a clean request.
 *
 * Both arms use the same state and credentials. The point is to show the
 * structural cost: Clef calls, input tokens, and summed Clef wall clock. It
 * also flags any prompt where the routing decision changed.
 *
 * Writes docs/eval/results/preflight.json.
 *
 * Usage:
 *   npm run eval -- preflight
 *   npm run eval -- preflight --ids=q02,q04,q05,q08 --config=<path>
 *   npm run eval -- preflight --only=q02                # check only
 */

import path from 'node:path';
import { createRequire } from 'node:module';
import { loadCredentials, REPO_ROOT, die } from './config.mjs';
import { argValue, clayFromCreds, installEvalRuntime, run } from './harness.mjs';
import { QUESTIONS } from './cases.mjs';
import {
    beginCase, callWithRetry, errorCause, errorInfo, finishEval, secretsFrom,
    CLAIRIC_MODEL, CLEF_MODEL,
} from './result.mjs';

const require = createRequire(import.meta.url);

const EVAL_ID = argValue('eval', 'preflight');
const ONLY = argValue('only', null);
const { creds } = loadCredentials(argValue('config', null));

// --only wins over --ids: it is the check run, and it selects from every
// question rather than the default four.
const DEFAULT_IDS = 'q02,q04,q05,q08';
const wanted = (ONLY || argValue('ids', null) || DEFAULT_IDS).split(',').filter(Boolean);
const probes = QUESTIONS.filter(q => wanted.indexOf(q.id) !== -1);
if (!probes.length) {
    die('no matching question ids: ' + wanted.join(', '));
}

// settings.readSettings() JSON.parses localStorage; hand it the real values
// (never printed) so tools.criteria() matches production.
const clay = clayFromCreds(creds);
installEvalRuntime({
    clay,
    persistent: false,
    quiet: true,
});

const app = name => require(path.join(REPO_ROOT, 'src/pkjs/agent', name));
const cloudflare = app('cloudflare.js');
const router = app('router.js');
const resolver = app('resolver.js');
const engine = app('engine.js');
const tools = app('tools/index.js');

const stats = { clef: 0, clairic: 0, input: 0, ms: 0 };
const originalClef = cloudflare.clef;
const originalClairic = cloudflare.clairic;

// The case being recorded right now, and which arm of the comparison is
// running, so every captured call is labelled with both.
let active = null;
let arm = 'old';

function clefStage(questions) {
    if (questions && questions.tool) return 'router';
    if (questions && questions.needs_resolution) return 'resolution';
    return 'clef';
}

function instrument() {
    cloudflare.clef = function(state, questions, callback) {
        const started = performance.now();
        stats.clef++;
        callWithRetry(() => run(cb => originalClef(state, questions, cb))).then(outcome => {
            const ms = performance.now() - started;
            stats.ms += ms;
            const usage = outcome.value && outcome.value.usage;
            if (usage && typeof usage.input_tokens === 'number') {
                stats.input += usage.input_tokens;
            }
            if (active) {
                active.step('clef', {
                    label: arm + '-' + clefStage(questions),
                    in: { state, questions: Object.keys(questions || {}) },
                    out: outcome.value ? { answers: outcome.value.answers, usage: usage || null } : null,
                    ms: Math.round(ms),
                    error: errorInfo(outcome.err),
                    attempts: outcome.attempts,
                });
            }
            callback(outcome.err, outcome.value);
        });
    };
    cloudflare.clairic = function(state, fields, referenceDate, callback) {
        const started = performance.now();
        stats.clairic++;
        callWithRetry(() => run(cb => originalClairic(state, fields, referenceDate, cb))).then(outcome => {
            const ms = performance.now() - started;
            stats.ms += ms;
            if (active) {
                active.step('clairic', {
                    label: arm + '-facts',
                    in: { state, fields: Object.keys(fields || {}), referenceDate },
                    out: outcome.value ? { answers: outcome.value.answers } : null,
                    ms: Math.round(ms),
                    error: errorInfo(outcome.err),
                    attempts: outcome.attempts,
                });
            }
            callback(outcome.err, outcome.value);
        });
    };
}

function reset() {
    stats.clef = 0;
    stats.clairic = 0;
    stats.input = 0;
    stats.ms = 0;
}


function oldSequence(prompt) {
    return run(done => {
        // Reconstructed old arm: one Clef for the resolution signal (via
        // router.resolutionQuestions/evaluateResolution), then router.decide
        // for a clean request. State uses engine.buildState; production's
        // contextState also carried a location line, which is unavailable
        // in this harness either way.
        cloudflare.clef(engine.buildState(prompt, '', null), router.resolutionQuestions(), (err, response) => {
            const signal = err ? null : router.evaluateResolution(response.answers || {});
            if (!signal || !signal.needed) {
                router.decide(engine.buildState(prompt, '', null), tools.criteria(), done);
                return;
            }
            done(null, signal);
        });
    });
}

function newSequence(prompt) {
    return run(done => resolver.preflight(prompt, [], done));
}

function decisionOf(value) {
    return value && value.decision ? value.decision : value;
}

function shape(decision) {
    return decision ? `${decision.kind}/${decision.tool || '-'}` : '?';
}

instrument();

const startedAt = new Date().toISOString();
const cases = [];
const rows = [];

for (const probe of probes) {
    const started = performance.now();
    const prompt = probe.text;
    // The question's own `expect` is the answer rubric, not a routing one, so
    // the title is the prompt alone.
    const rec = beginCase(probe, {
        prompt,
        title: '“' + prompt + '”',
        fixture: {
            promptSource: 'tools/eval/cases/questions.mjs',
            probe: probe.probe,
        },
    });
    active = rec;

    reset();
    arm = 'old';
    const oldResult = await oldSequence(prompt);
    const oldStats = { ...stats };

    reset();
    arm = 'new';
    const newResult = await newSequence(prompt);
    const newStats = { ...stats };

    const oldDecision = decisionOf(oldResult.value);
    const newDecision = decisionOf(newResult.value);
    const comparable = !!(oldDecision && newDecision && oldDecision.kind && newDecision.kind);
    const skipped = !!(oldResult.value && oldResult.value.needed) ||
        !!(newResult.value && newResult.value.needed);
    const same = comparable &&
        oldDecision.kind === newDecision.kind &&
        (oldDecision.tool || '') === (newDecision.tool || '');

    rec.step('decision', {
        label: 'old',
        out: { shape: shape(oldDecision), decision: oldDecision, stats: oldStats },
    });
    rec.step('decision', {
        label: 'new',
        out: { shape: shape(newDecision), decision: newDecision, stats: newStats },
    });

    if (oldResult.err) {
        rec.error(errorInfo(oldResult.err).message, errorCause(oldResult.err));
    } else if (newResult.err) {
        rec.error(errorInfo(newResult.err).message, errorCause(newResult.err));
    } else if (skipped) {
        rec.exclude('the prompt needs resolution, so the two arms are not comparable');
    } else if (!comparable) {
        rec.error('neither arm returned a comparable routing decision', 'app');
    } else {
        rec.check('sameDecision', shape(oldDecision), shape(newDecision), same, 'routing');
    }

    rows.push({ id: probe.id, skipped, comparable, same, old: oldStats, new: newStats });
    rec.end({ ms: performance.now() - started });
    active = null;
    cases.push(rec);
}

// The structural cost is the point of the comparison, and it belongs to the
// whole run rather than to one case.
const measured = rows.filter(row => !row.skipped);
const sum = (key, side) => measured.reduce((total, row) => total + row[side][key], 0);
const changed = measured.filter(row => row.comparable && !row.same);
const totals = {
    measured: measured.length,
    changed: changed.length,
    clef: { old: sum('clef', 'old'), new: sum('clef', 'new') },
    input: { old: sum('input', 'old'), new: sum('input', 'new') },
    ms: { old: Math.round(sum('ms', 'old')), new: Math.round(sum('ms', 'new')) },
};

const { exitCode } = finishEval(EVAL_ID, {
    startedAt,
    cases,
    models: { clef: CLEF_MODEL, clairic: CLAIRIC_MODEL },
    only: ONLY,
    secrets: secretsFrom(creds),
    extra: { totals },
});
process.exit(exitCode);
