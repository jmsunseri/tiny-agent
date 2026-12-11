#!/usr/bin/env node
/**
 * Score one model on the chat-dependent slice of the eval suite.
 *
 * Runs the search, math and note-tidying cases against a single model at a
 * single effort level (low, the production default) and writes a comparable
 * record to tools/eval/out/model-scores/<slug>.json. The dashboard renders
 * those records as the model score card, and the candidate watcher uses the
 * same file to report a new model without a second code path.
 *
 * Only the chat-dependent families run here. Router, preflight, weather,
 * nearby, directions, convert and timer exercise Clef/Clairic and never reach
 * the model under test, so they cannot discriminate between models.
 *
 * Determinism: cases, prompts, effort, temperature, the seeded location and
 * the commit are fixed. Search results are live Brave calls, so runs compared
 * against each other should be made in the same sitting; the report records
 * the commit and timestamp so a stale row is visible.
 *
 * Usage:
 *   node tools/eval/model-score.mjs --model=@cf/google/gemma-4-26b-a4b-it
 *   node tools/eval/model-score.mjs --model=... --effort=low --dry
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { OUT_DIR, REPO_ROOT, HERE, loadCredentials, ensureOutDir } from './config.mjs';
import { argValue } from './harness.mjs';
import { writeJsonReport } from './reports.mjs';
import * as cases from './cases.mjs';
import * as notesCases from './notes-cases.mjs';
import { casesFromReport, judgeCases } from './clef-judge.mjs';

const require = createRequire(import.meta.url);

const argv = process.argv.slice(2);


const DRY = argv.includes('--dry');
const EFFORT = argValue('effort', 'low');
if (['none', 'low', 'high'].indexOf(EFFORT) === -1) {
    console.error('ERROR: --effort must be none, low or high');
    process.exit(1);
}

const { creds, source } = loadCredentials(argValue('config', null));
const modelId = argValue('model', null) || creds.model;

function slug(value) {
    return String(value).replace(/[^a-zA-Z0-9._-]+/g, '_');
}

function gitCommit() {
    const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trim() : null;
}

function median(values) {
    if (!values.length) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

const NODE = process.execPath;
const SLUG = slug(modelId);
const RAW_DIR = path.join(OUT_DIR, 'raw');
const SCORE_DIR = path.join(OUT_DIR, 'model-scores');
const E2E_OUT = path.join(RAW_DIR, SLUG + '-e2e.json');
const NOTES_OUT = path.join(RAW_DIR, SLUG + '-notes.json');
// Credential-bearing temp config lives in a private mkdtemp dir under
// os.tmpdir(), never in the repo tree; the finally block removes it. An
// interrupted run can strand an empty dir in /tmp, but no credentials.
const CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tiny-agent-eval-'));
const CONFIG = path.join(CONFIG_DIR, 'config.json');

const searchIds = cases.QUESTIONS.map(item => item.id).concat(cases.PAIRS.map(item => item.id));
const scopeIds = cases.SCOPES.map(item => item.id);
const mathIds = cases.CALC.map(item => item.id);
const noteIds = notesCases.CLEAN.map(item => item.id).concat(notesCases.EDIT.map(item => item.id));

const e2eArgs = [
    path.join(HERE, 'e2e.mjs'),
    '--config=' + CONFIG,
    '--only=' + searchIds.concat(scopeIds, mathIds).join(','),
    '--out=' + E2E_OUT,
    '--quiet',
];
const notesArgs = [
    path.join(HERE, 'notes.mjs'),
    '--config=' + CONFIG,
    '--only=' + noteIds.join(','),
    '--effort=' + EFFORT,
    '--skip-router',
];

if (DRY) {
    console.log('model: ' + modelId + '  effort: ' + EFFORT + '  credentials: ' + source);
    console.log('cases: search ' + searchIds.length + ', reference ' + scopeIds.length + ', math ' + mathIds.length + ', notes ' + noteIds.length);
    console.log('e2e:   ' + NODE + ' ' + e2eArgs.join(' '));
    console.log('notes: ' + NODE + ' ' + notesArgs.join(' '));
    process.exit(0);
}

ensureOutDir();
fs.mkdirSync(RAW_DIR, { recursive: true });
fs.mkdirSync(SCORE_DIR, { recursive: true });

// The eval scripts read model and effort from the config file, so the run gets
// a temporary copy instead of mutating the user's eval.json.
const tempConfig = {
    braveKey: creds.braveKey,
    cloudflareAccountId: creds.cloudflareAccountId,
    cloudflareToken: creds.cloudflareToken,
    model: modelId,
    effort: EFFORT,
    repeats: 1,
    paid: !!creds.paid,
};
fs.writeFileSync(CONFIG, JSON.stringify(tempConfig, null, 2), { mode: 0o600 });
fs.chmodSync(CONFIG, 0o600);

function run(args, label) {
    console.log('');
    console.log('== ' + label + ' ==');
    const result = spawnSync(NODE, args, { cwd: REPO_ROOT, stdio: 'inherit' });
    if (result.error) {
        throw new Error(label + ' failed to start: ' + result.error.message);
    }
    if (result.status !== 0) {
        throw new Error(label + ' exited ' + result.status);
    }
}

function readJson(file) {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function familyOf(kind) {
    if (kind === 'question' || kind === 'pair') return 'search';
    if (kind === 'scope') return 'reference';
    if (kind === 'calc') return 'math';
    if (kind === 'clean' || kind === 'edit') return 'notes';
    return null;
}

function emptyFamily() {
    return { pass: 0, total: 0, turns: 0, promptTokens: 0, completionTokens: 0, times: [] };
}

// Every chat call the case made, with the exact messages sent. The URL-free
// search payload that production builds is visible here, which is the only way
// to tell "the model got it wrong" from "the model was never told".
function llmCalls(item) {
    const calls = [];
    for (const turn of item.turns || []) {
        for (const step of turn.trace || []) {
            if (step.step !== 'chat') continue;
            calls.push({
                turn: turn.prompt,
                model: step.model || null,
                effort: (step.options && step.options.effort) || null,
                messages: (step.messages || []).map(message => ({
                    role: message.role,
                    content: message.content,
                })),
                reply: step.text || null,
            });
        }
    }
    return calls;
}

// A case can be excluded from the index when the failure is not the model's to
// make: the harness fed it a projection that cannot contain the answer, or the
// app has no path to the value. The reason is stored per case so the exclusion
// is auditable instead of a silently dropped row.
function exclusionFor(id) {
    const slash = String(id).indexOf('/');
    const baseId = slash === -1 ? String(id) : String(id).slice(0, slash);
    const turn = slash === -1 ? 1 : Number(String(id).slice(slash + 1));
    const question = cases.QUESTIONS.find(entry => entry.id === baseId);
    if (question && question.excluded) return question.excluded;
    const pair = cases.PAIRS.find(entry => entry.id === baseId);
    if (pair) {
        if (turn === 2 && pair.excluded2) return pair.excluded2;
        if (turn === 1 && pair.excluded1) return pair.excluded1;
    }
    return null;
}

// Human-readable expectation for an asserted case, so the dashboard can show
// what the case wanted next to what the model said. Returns null when the case
// has no definition (an old report, or a kind we no longer run).
function expectationText(item) {
    let def = null;
    if (item.kind === 'scope') def = cases.SCOPES.find(entry => entry.id === item.id);
    else if (item.kind === 'calc') def = cases.CALC.find(entry => entry.id === item.id);
    else if (item.kind === 'clean') def = notesCases.CLEAN.find(entry => entry.id === item.id);
    else if (item.kind === 'edit') def = notesCases.EDIT.find(entry => entry.id === item.id);
    if (!def || !def.expect) return null;
    const parts = [];
    if (Array.isArray(def.expect)) {
        for (const check of def.expect) {
            const bits = [];
            if (check.all) bits.push('all of ' + check.all.join(' / '));
            if (check.any) bits.push('any of ' + check.any.join(' / '));
            if (check.none) bits.push('none of ' + check.none.join(' / '));
            parts.push('turn ' + check.turn + ': ' + bits.join('; '));
        }
        if (def.requireTools) parts.push('must call ' + def.requireTools.join(', '));
    } else {
        if (def.expect.contains) parts.push('must contain: ' + def.expect.contains.join(', '));
        if (def.expect.excludes) parts.push('must not contain: ' + def.expect.excludes.join(', '));
    }
    return parts.join(' · ');
}

try {
    run(e2eArgs, 'search + math: ' + modelId + ' @ ' + EFFORT);
    run(notesArgs, 'notes: ' + modelId + ' @ ' + EFFORT);

    const e2e = readJson(E2E_OUT);
    if (!e2e) throw new Error('missing e2e report at ' + E2E_OUT);
    const notesPath = path.join(RAW_DIR, 'notes-' + SLUG + '-' + EFFORT + '.json');
    const notesRaw = readJson(notesPath);
    if (!notesRaw) throw new Error('missing notes report at ' + notesPath);
    fs.copyFileSync(notesPath, NOTES_OUT);

    const families = { search: emptyFamily(), reference: emptyFamily(), math: emptyFamily(), notes: emptyFamily() };
    const summary = [];

    const e2eById = {};
    for (const item of e2e.cases || []) e2eById[item.id] = item;

    for (const item of e2e.cases || []) {
        const family = families[familyOf(item.kind)];
        if (!family) continue;
        family.total++;
        let ok = !(item.failures && item.failures.length);
        for (const turn of item.turns || []) {
            family.turns++;
            family.promptTokens += Number(turn.calls && turn.calls.promptTokens) || 0;
            family.completionTokens += Number(turn.calls && turn.calls.completionTokens) || 0;
            if (Number.isFinite(turn.ms)) family.times.push(turn.ms);
            if (turn.error) ok = false;
            // The app reports a transport failure as the reply text, not as a
            // thrown error. A slow model that blows the request budget is a
            // real result, so score it as a failure instead of a pass.
            if (/Network request (timed out|failed)\./.test(turn.reply || '')) ok = false;
        }
        // Questions and pairs have no keyword assertions; Clef grades them
        // against the rubric further down, so the loop only collects their
        // turns, tokens and timing.
        if (familyOf(item.kind) !== 'search') {
            if (ok) family.pass++;
            summary.push({
                id: item.id,
                kind: item.kind,
                family: familyOf(item.kind),
                ok: ok,
                ms: item.turns && item.turns.length ? item.turns[item.turns.length - 1].ms : null,
                failures: item.failures || [],
                expect: expectationText(item),
                calls: llmCalls(item),
                turns: (item.turns || []).map(turn => ({
                    prompt: turn.prompt,
                    reply: turn.reply,
                    ms: turn.ms,
                    tools: (turn.calls && turn.calls.tools) || [],
                })),
            });
        }
    }

    for (const item of notesRaw.cases || []) {
        const family = families[familyOf(item.kind)];
        if (!family) continue;
        family.total++;
        family.turns++;
        if (item.ok) family.pass++;
        summary.push({
            id: item.id,
            kind: item.kind,
            family: familyOf(item.kind),
            ok: !!item.ok,
            ms: null,
            failures: item.failures || [],
            expect: expectationText(item),
            turns: [],
        });
    }

    // Free-form answers are graded by Clef against the value-bearing rubric, then
    // shrunk toward neutral by the judge's confidence:
    //   case score = 0.5 + (p(pass) - 0.5) * confidence
    // A confident verdict keeps its full weight; a coin-flip verdict lands at 0.5
    // instead of counting as a pass or a fail.
    const judged = await judgeCases(casesFromReport(e2e), creds);
    const scored = judged.filter(item => !exclusionFor(item.id));
    const judgedScores = scored.map(item => {
        const c = item.confidence == null ? 1 : Math.max(0, Math.min(1, item.confidence));
        return 0.5 + (item.pPass - 0.5) * c;
    });
    const judgedSum = judgedScores.reduce((total, value) => total + value, 0);
    families.search.pass = scored.filter(item => item.pPass >= 0.5).length;
    families.search.total = scored.length;
    families.search.score = judgedScores.length ? judgedSum / judgedScores.length : null;
    families.search.review = scored.filter(item => item.confidence != null && item.confidence < 0.85).length;
    families.search.excluded = judged.length - scored.length;
    for (const item of judged) {
        const c = item.confidence == null ? 1 : Math.max(0, Math.min(1, item.confidence));
        const source = e2eById[item.caseId || item.id];
        summary.push({
            id: item.id,
            caseId: item.caseId || item.id,
            turn: item.turn || 1,
            kind: item.kind,
            family: 'search',
            ok: item.pPass >= 0.5,
            excluded: exclusionFor(item.id),
            ms: null,
            failures: [],
            question: item.question,
            rubric: item.rubric,
            answer: item.answer,
            calls: source ? llmCalls(source) : [],
            turns: ((source && source.turns) || []).map(turn => ({
                prompt: turn.prompt,
                reply: turn.reply,
                ms: turn.ms,
                tools: (turn.calls && turn.calls.tools) || [],
            })),
            pPass: item.pPass,
            confidence: item.confidence,
            score: 0.5 + (item.pPass - 0.5) * c,
        });
    }

    const hardTotal = families.reference.total + families.math.total + families.notes.total;
    const hardPass = families.reference.pass + families.math.pass + families.notes.pass;
    const denominator = hardTotal + judgedScores.length;
    const index = denominator ? Math.round(100 * (hardPass + judgedSum) / denominator) : null;

    const timing = families.search.times.concat(families.reference.times, families.math.times);
    const turns = families.search.turns + families.reference.turns + families.math.turns + families.notes.turns;
    const promptTokens = families.search.promptTokens + families.reference.promptTokens + families.math.promptTokens;
    const completionTokens = families.search.completionTokens + families.reference.completionTokens + families.math.completionTokens;

    const catalogReport = readJson(path.join(OUT_DIR, 'catalog-report.json'));
    const row = catalogReport && (catalogReport.rows || []).find(entry => entry.id === modelId);
    const priceIn = row ? row.priceIn : null;
    const priceOut = row ? row.priceOut : null;

    const perTurnPrompt = timing.length ? promptTokens / timing.length : 0;
    const perTurnCompletion = timing.length ? completionTokens / timing.length : 0;
    const costPer1kTurns = (priceIn == null || priceOut == null)
        ? null
        : Math.round(1000 * (perTurnPrompt * priceIn + perTurnCompletion * priceOut) / 1e6 * 100) / 100;

    const record = {
        model: modelId,
        effort: EFFORT,
        generatedAt: new Date().toISOString(),
        commit: gitCommit(),
        credentials: source,
        catalog: row ? {
            tier: row.free ? 'free' : 'paid',
            priceIn: priceIn,
            priceOut: priceOut,
            contextTokens: row.contextTokens,
            deprecated: !!row.deprecated,
            deprecatedOn: row.deprecatedOn || null,
            inRegistry: !!row.inRegistry,
        } : null,
        index: index,
        families: {
            search: {
                pass: families.search.pass, total: families.search.total, turns: families.search.turns,
                promptTokens: families.search.promptTokens, completionTokens: families.search.completionTokens,
                graded: true,
                judged: true,
                score: families.search.score,
                review: families.search.review,
                excluded: families.search.excluded,
            },
            reference: {
                pass: families.reference.pass, total: families.reference.total, turns: families.reference.turns,
                promptTokens: families.reference.promptTokens, completionTokens: families.reference.completionTokens,
                graded: true,
            },
            math: {
                pass: families.math.pass, total: families.math.total, turns: families.math.turns,
                promptTokens: families.math.promptTokens, completionTokens: families.math.completionTokens,
                graded: true,
            },
            notes: {
                pass: families.notes.pass, total: families.notes.total, turns: families.notes.turns,
                graded: true,
            },
        },
        latency: {
            p50Ms: median(timing),
            samples: timing.length,
            // Wall clock from question to final reply, including Brave and
            // Workers AI latency. Indicative, not a benchmark.
            note: 'p50 over turns; live network in the path',
        },
        tokens: {
            prompt: promptTokens,
            completion: completionTokens,
            perTurn: {
                prompt: Math.round(perTurnPrompt),
                completion: Math.round(perTurnCompletion),
            },
        },
        costPer1kTurns: costPer1kTurns,
        judge: {
            model: '@cf/cloudflare/clef-2',
            cases: judged.map(item => ({
                id: item.id,
                caseId: item.caseId || item.id,
                turn: item.turn || 1,
                kind: item.kind,
                choice: item.choice,
                pPass: item.pPass,
                confidence: item.confidence,
                question: item.question,
                rubric: item.rubric,
                answer: item.answer,
            })),
        },
        cases: summary,
        raw: {
            e2e: path.relative(OUT_DIR, E2E_OUT),
            notes: path.relative(OUT_DIR, NOTES_OUT),
        },
    };

    const outFile = path.join(SCORE_DIR, SLUG + '.json');
    writeJsonReport(outFile, record);

    const pct = (value, total) => total ? Math.round(100 * value / total) + '%' : '—';
    console.log('');
    console.log('score card: ' + modelId + ' @ ' + EFFORT);
    console.log('index ' + (index == null ? '—' : index) + '/100   ' +
        'search ' + families.search.pass + '/' + families.search.total +
        ' (score ' + (families.search.score == null ? '—' : Math.round(100 * families.search.score)) +
        ', ' + families.search.review + ' review)' +
        '   reference ' + families.reference.pass + '/' + families.reference.total +
        '   math ' + families.math.pass + '/' + families.math.total +
        '   notes ' + families.notes.pass + '/' + families.notes.total);
    console.log('p50 ' + (median(timing) == null ? '—' : median(timing) + 'ms') + ' over ' + timing.length + ' turns' +
        '   cost/1k turns ' + (costPer1kTurns == null ? 'price missing' : '$' + costPer1kTurns.toFixed(2)));
    console.log('score: ' + outFile);
} finally {
    try { fs.rmSync(CONFIG_DIR, { recursive: true, force: true }); } catch (error) { /* already gone */ }
}
