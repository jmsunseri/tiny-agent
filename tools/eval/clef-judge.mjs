#!/usr/bin/env node
/**
 * Judge free-form answers with Clef against the rubrics in cases.mjs.
 *
 * Clef is a decision model, not a fact source: it can only check what the
 * rubric states. Every QUESTION and PAIR rubric therefore carries the expected
 * fact, number or range, plus the source it was verified against.
 *
 * Usage:
 *   node tools/eval/clef-judge.mjs --report=tools/eval/out/raw/<slug>-e2e.json
 *   node tools/eval/clef-judge.mjs --report=... --ids=q01,p2 --out=/tmp/j.json
 *
 * The reply keeps the judge's probability, not just its choice, so a later pass
 * can re-threshold without spending the calls again.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCredentials } from './config.mjs';
import { QUESTIONS, PAIRS } from './cases.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENDPOINT = 'https://api.cloudflare.com/client/v4/accounts/';
const MODEL = '@cf/cloudflare/clef-2';

// One question, fixed wording. Changing it changes every historical score, so
// it lives here as a constant.
const QUESTIONS_SCHEMA = {
    satisfies: {
        type: 'choice',
        instructions:
            'You are grading one answer against a rubric. The rubric lists the facts a ' +
            'correct answer must contain. Choose "pass" only when every required fact is ' +
            'present and correct in the answer. Choose "fail" when a required fact is ' +
            'missing, contradicted, or replaced with a different value, or when the answer ' +
            'is vague about the thing the rubric names. Judge the answer text alone; do not ' +
            'reward extra detail that is not in the rubric.',
        criteria: {
            pass: 'Every fact the rubric requires is present and correct in the answer.',
            fail: 'A required fact is missing, contradicted, replaced with a different value, or the answer is vague about it.',
        },
    },
};

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function callClef(creds, state, attempt = 0) {
    const url = ENDPOINT + encodeURIComponent(creds.cloudflareAccountId) + '/ai/run/' + MODEL;
    const response = await fetch(url, {
        method: 'POST',
        headers: {
            'Authorization': 'Bearer ' + creds.cloudflareToken,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'clef-2', state: state, questions: QUESTIONS_SCHEMA }),
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch (error) { /* keep text */ }
    const retryable = response.status === 429 || (json && json.errors && json.errors.some(e => e.code === 3040));
    if (retryable && attempt < 4) {
        const wait = 15000 * Math.pow(2, attempt);
        process.stderr.write('  rate limited; waiting ' + Math.round(wait / 1000) + 's\n');
        await sleep(wait);
        return callClef(creds, state, attempt + 1);
    }
    if (response.status !== 200 || (json && json.success === false)) {
        throw new Error('clef ' + response.status + ': ' + text.slice(0, 300));
    }
    const answer = json.result && json.result.answers && json.result.answers.satisfies;
    if (!answer) throw new Error('clef returned no satisfies answer');
    return {
        choice: answer.choice,
        probabilities: answer.probabilities || null,
        confidence: answer.confidence == null ? null : answer.confidence,
        usage: (json.result && json.result.usage) || null,
    };
}

export function casesFromReport(report) {
    const out = [];
    for (const item of report.cases || []) {
        if (item.kind === 'question') {
            const source = QUESTIONS.find(entry => entry.id === item.id);
            if (!source || !source.expect) continue;
            const turns = item.turns || [];
            out.push({
                id: item.id,
                caseId: item.id,
                kind: 'question',
                turn: 1,
                question: source.text,
                rubric: source.expect,
                previousTurn: '',
                answer: turns.length ? turns[turns.length - 1].reply : '',
            });
        }
        if (item.kind === 'pair') {
            const source = PAIRS.find(entry => entry.id === item.id);
            if (!source) continue;
            const turns = item.turns || [];
            // A pair is two graded answers: the initial question and the
            // follow-up. Grading only the follow-up threw away credit for the
            // first answer, which is the part the model actually got right.
            if (source.expect1) {
                out.push({
                    id: item.id + '/1',
                    caseId: item.id,
                    kind: 'pair',
                    turn: 1,
                    question: source.q1,
                    rubric: source.expect1,
                    previousTurn: '',
                    answer: turns.length ? turns[0].reply : '',
                });
            }
            if (source.expect) {
                out.push({
                    id: item.id + '/2',
                    caseId: item.id,
                    kind: 'pair',
                    turn: 2,
                    question: source.q2,
                    rubric: source.expect,
                    previousTurn: turns.length > 1 ? turns[0].reply : '',
                    answer: turns.length ? turns[turns.length - 1].reply : '',
                });
            }
        }
    }
    return out;
}

export async function judgeCases(list, creds) {
    const results = [];
    for (const item of list) {
        const verdict = await callClef(creds, {
            task: 'grade-answer',
            question: item.question,
            rubric: item.rubric,
            previous_turn: item.previousTurn || '',
            answer: item.answer,
        });
        const pPass = verdict.probabilities && verdict.probabilities.pass != null
            ? Number(verdict.probabilities.pass)
            : (verdict.choice === 'pass' ? 1 : 0);
        results.push({
            id: item.id,
            caseId: item.caseId || item.id,
            kind: item.kind,
            turn: item.turn || 1,
            question: item.question,
            rubric: item.rubric,
            answer: item.answer,
            choice: verdict.choice,
            pPass: pPass,
            confidence: verdict.confidence,
            probabilities: verdict.probabilities,
            usage: verdict.usage,
        });
    }
    return results;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const argv = process.argv.slice(2);
    const argValue = (name, fallback) => {
        const found = argv.find(arg => arg.startsWith('--' + name + '='));
        return found ? found.slice(found.indexOf('=') + 1) : fallback;
    };
    const reportPath = argValue('report', null);
    if (!reportPath) {
        console.error('usage: node tools/eval/clef-judge.mjs --report=<e2e report> [--ids=a,b] [--out=<path>]');
        process.exit(1);
    }
    const { creds } = loadCredentials(argValue('config', null));
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    const only = argValue('ids', null);
    let list = casesFromReport(report);
    if (only) {
        const ids = only.split(',');
        list = list.filter(item => ids.indexOf(item.id) !== -1);
    }
    const results = await judgeCases(list, creds);
    for (const result of results) {
        console.log(result.id + '  ' + String(result.choice).padEnd(5) +
            ' p(pass)=' + result.pPass.toFixed(3) +
            ' confidence=' + (result.confidence == null ? '?' : result.confidence.toFixed(3)));
    }
    const outPath = argValue('out', path.join(path.dirname(reportPath), 'judge-' + path.basename(reportPath)));
    fs.writeFileSync(outPath, JSON.stringify({
        judgedAt: new Date().toISOString(),
        judge: MODEL,
        report: reportPath,
        results: results,
    }, null, 2));
    console.log('judgements: ' + outPath);
}
