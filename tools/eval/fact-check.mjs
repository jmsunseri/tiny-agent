#!/usr/bin/env node
/**
 * Shadow fact coverage report.
 *
 * Reads an e2e report (recorded traces only, no model calls) and runs the
 * fact-check contract from docs/fact-coverage.md over each web-search turn:
 * the needs implied by the resolved facts, the evidence the turn had, and
 * whether each need was satisfied, ambiguous or missing.
 *
 * This is a measurement tool. It does not change the agent.
 *
 * Usage:
 *   npm run eval:facts
 *   node tools/eval/fact-check.mjs --report=tools/eval/out/e2e-report.json
 *   node tools/eval/fact-check.mjs --report=... --json
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { OUT_DIR, REPO_ROOT, die } from './config.mjs';

const require = createRequire(import.meta.url);
const factCheck = require(path.join(REPO_ROOT, 'src/pkjs/agent/fact-check.js'));

const argv = process.argv.slice(2);
const argValue = (name, fallback) => {
    const found = argv.find(arg => arg.startsWith('--' + name + '='));
    return found ? found.slice(found.indexOf('=') + 1) : fallback;
};
const reportPath = argValue('report', path.join(OUT_DIR, 'e2e-report.json'));
const JSON_OUT = argv.includes('--json');

if (!fs.existsSync(reportPath)) {
    die('missing report: ' + reportPath);
}

const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));

function traceValue(step, key) {
    return step && step.answers && step.answers[key] ? step.answers[key].value : '';
}

function resolvedFromRouter(trace) {
    const router = trace.find(step => step.step === 'clef' && step.stage === 'router');
    const state = router && router.state ? router.state : '';
    const line = name => {
        const match = state.match(new RegExp('(?:^|\\n)' + name + ': (.*?)\\.(?:\\n|$)'));
        return match ? match[1] : '';
    };
    return {
        reference: line('Resolved reference'),
        attribute: line('Resolved attribute'),
        compareTo: line('Compared with'),
        priorValue: line('Previous value'),
        topic: line('Resolved topic'),
        place: line('Resolved place')
    };
}

function factsFromTrace(trace) {
    const resolver = trace.find(step => step.step === 'clairic' && step.stage === 'resolver');
    if (!resolver) {
        return null;
    }
    const router = resolvedFromRouter(trace);
    return {
        reference: router.reference,
        attribute: router.attribute,
        compareTo: router.compareTo,
        priorValue: router.priorValue,
        priorSubject: traceValue(resolver, 'prior_subject'),
        topic: router.topic,
        place: router.place,
        relation: traceValue(resolver, 'relation')
    };
}

function preflightContext(trace) {
    const preflight = trace.find(step => step.step === 'clef' && step.stage === 'preflight');
    const target = preflight && preflight.answers && preflight.answers.target;
    return {
        targetKind: target && target.choice ? target.choice : '',
        timeWindow: null
    };
}

function foundFromTrace(trace) {
    let found = null;
    for (const step of trace) {
        if (step.step === 'clairic' && step.stage === 'controller-extract' &&
            step.answers && step.answers.answer && step.answers.answer.value) {
            found = {
                answer: step.answers.answer.value,
                date: step.answers.date && step.answers.date.value ? step.answers.date.value : ''
            };
        }
    }
    return found;
}

function toolResult(trace) {
    for (let i = trace.length - 1; i >= 0; i--) {
        const step = trace[i];
        if (step.step === 'tool' && step.name === 'websearch') {
            return { ok: true, data: step.data || {}, text: step.text || '' };
        }
    }
    return null;
}

function webTurn(item) {
    const turns = item.turns || [];
    for (let i = turns.length - 1; i >= 0; i--) {
        const trace = turns[i].trace || [];
        const result = toolResult(trace);
        if (result) {
            return { turn: turns[i], trace, result };
        }
    }
    return null;
}

const rows = [];
for (const item of report.cases || []) {
    const web = webTurn(item);
    if (!web) continue;
    const facts = factsFromTrace(web.trace);
    if (!facts) continue;
    const ctx = preflightContext(web.trace);
    const summary = factCheck.summarize(
        web.turn.prompt,
        facts,
        ctx,
        web.result,
        foundFromTrace(web.trace)
    );
    rows.push({
        caseId: item.id,
        prompt: web.turn.prompt,
        reply: web.turn.reply,
        summary
    });
}

if (JSON_OUT) {
    console.log(JSON.stringify({ report: reportPath, rows }, null, 2));
    process.exit(0);
}

console.log('report: ' + reportPath);
console.log('web turns with resolver facts: ' + rows.length);
console.log('');

for (const row of rows) {
    const s = row.summary;
    const needs = s.needs.map(need =>
        need.subject + (need.property ? '.' + need.property : '') +
        (need.role === 'against' ? ' (against)' : '')
    ).join(' | ') || '(none)';
    const evidence = s.evidence.length;
    const states = [];
    if (s.coverage.satisfied.length) states.push('ok=' + s.coverage.satisfied.join(','));
    if (s.coverage.ambiguous.length) states.push('ambiguous=' + s.coverage.ambiguous.join(','));
    if (s.coverage.missing.length) states.push('missing=' + s.coverage.missing.join(','));
    if (s.coverage.conflicting.length) states.push('conflict=' + s.coverage.conflicting.join(','));
    console.log(row.caseId.padEnd(20) + ' ' + needs);
    console.log(''.padEnd(21) + 'evidence=' + evidence + '  ' + (states.join('  ') || 'no needs'));
    console.log(''.padEnd(21) + '=> ' + String(row.reply || '').slice(0, 140));
    console.log('');
}

const totals = { satisfied: 0, ambiguous: 0, missing: 0, conflicting: 0 };
for (const row of rows) {
    for (const key of Object.keys(totals)) {
        totals[key] += row.summary.coverage[key].length;
    }
}
console.log('coverage totals: ' + Object.keys(totals)
    .map(key => key + '=' + totals[key]).join('  '));
