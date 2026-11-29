/**
 * Summarise every completed evaluation report into one table.
 *
 * Usage:
 *   node tools/eval/analyze.mjs                 # tools/eval/out
 *   node tools/eval/analyze.mjs --dir=<path>
 *   node tools/eval/analyze.mjs --only=glm
 */

import fs from 'node:fs';
import path from 'node:path';
import { OUT_DIR, die } from './config.mjs';

const LEVELS = ['none', 'low', 'high'];
const args = process.argv.slice(2);
const argValue = (name, fallback) => {
    const prefix = '--' + name + '=';
    const found = args.find(arg => arg.startsWith(prefix));
    return found ? found.slice(prefix.length) : fallback;
};

const DIR = argValue('dir', OUT_DIR);
const only = argValue('only', null);

if (!fs.existsSync(DIR)) {
    die('no report directory at ' + DIR + ' (run tools/eval/run.mjs first)');
}

const files = fs.readdirSync(DIR)
    .filter(f => /^eval-report-.*-q\d+r\d+\.json$/.test(f))
    .map(f => path.join(DIR, f));

const mean = values => values.length
    ? Math.round(values.reduce((a, b) => a + b, 0) / values.length)
    : null;

const rows = [];
for (const file of files) {
    let report;
    try {
        report = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        continue;
    }
    const meta = report.meta || {};
    const pick = (variant, key) => {
        const out = [];
        for (const q of report.perQuestion || []) {
            for (const run of q[variant] || []) {
                if (typeof run[key] === 'number') out.push(run[key]);
            }
        }
        return out;
    };
    const row = {
        model: (meta.model || '?').split('/').pop(),
        effort: meta.effort,
        budget: meta.maxCompletionTokens,
        questions: meta.questions,
        errors: (report.errors || []).length,
        prompt: {},
        completion: {},
        latency: {},
        empties: {},
        trunc: {},
        counts: {},
        retried: 0
    };
    for (const variant of ['A', 'B']) {
        row.counts[variant] = (report.perQuestion || [])
            .reduce((sum, q) => sum + (q[variant] || []).length, 0);
        row.prompt[variant] = mean(pick(variant, 'promptTokens'));
        row.completion[variant] = mean(pick(variant, 'completionTokens'));
        const ms = pick(variant, 'ms').slice().sort((a, b) => a - b);
        row.latency[variant] = ms.length ? ms[Math.floor((ms.length - 1) * 0.5)] : null;
        row.empties[variant] = (report.perQuestion || [])
            .reduce((sum, q) => sum + (q[variant] || []).filter(r => !String(r.text || '').trim()).length, 0);
        row.trunc[variant] = (report.perQuestion || [])
            .reduce((sum, q) => sum + (q[variant] || []).filter(r => r.finishReason === 'length').length, 0);
        row.retried += (report.perQuestion || [])
            .reduce((sum, q) => sum + (q[variant] || []).filter(r => r.retried).length, 0);
    }
    row.total = {};
    for (const variant of ['A', 'B']) {
        row.total[variant] = (row.prompt[variant] || 0) + (row.completion[variant] || 0);
    }
    rows.push(row);
}

const filtered = only ? rows.filter(r => r.model.indexOf(only) !== -1) : rows;
filtered.sort((a, b) => {
    if (a.model !== b.model) return a.model < b.model ? -1 : 1;
    return LEVELS.indexOf(a.effort) - LEVELS.indexOf(b.effort);
});

const pad = (v, w) => String(v == null ? '-' : v).padStart(w);

console.log('model'.padEnd(28) + 'eff  ' + pad('budg', 5) + pad('tokA', 6) + pad('tokB', 6) +
    pad('save', 5) + pad('outA', 5) + pad('outB', 5) + pad('totA', 5) + pad('totB', 5) +
    pad('msA', 6) + pad('msB', 6) + pad('empA', 5) + pad('empB', 5) +
    pad('trA', 4) + pad('trB', 4) + pad('err', 4) + pad('rtry', 5));

for (const r of filtered) {
    const save = r.prompt.A && r.prompt.B
        ? Math.round(100 * (r.prompt.A - r.prompt.B) / r.prompt.A) + '%'
        : '-';
    const complete = r.counts.A === r.questions && r.counts.B === r.questions && r.errors === 0;
    console.log(
        (complete ? ' ' : '!') + r.model.padEnd(27) +
        String(r.effort).padEnd(5) +
        pad(r.budget, 5) + pad(r.prompt.A, 6) + pad(r.prompt.B, 6) + pad(save, 5) +
        pad(r.completion.A, 5) + pad(r.completion.B, 5) +
        pad(r.total.A, 5) + pad(r.total.B, 5) +
        pad(r.latency.A, 6) + pad(r.latency.B, 6) +
        pad(r.empties.A, 5) + pad(r.empties.B, 5) +
        pad(r.trunc.A, 4) + pad(r.trunc.B, 4) + pad(r.errors, 4) + pad(r.retried, 5));
}

const incomplete = filtered.filter(r =>
    r.counts.A !== r.questions || r.counts.B !== r.questions || r.errors > 0);
console.log('\n' + filtered.length + ' reports from ' + DIR + ', ' + incomplete.length + ' incomplete' +
    (incomplete.length ? ' (marked !)' : ''));
console.log('save = prompt-token reduction B vs A; out = completion tokens; tot = prompt+completion; ms = p50.');

// Follow-up reports carry two synthetic shapes instead of A/B payloads.
const pairFiles = fs.readdirSync(DIR).filter(f => /^eval-report-pairs-.*\.json$/.test(f));
const pairRows = [];
for (const file of pairFiles) {
    let report;
    try {
        report = JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8'));
    } catch (e) {
        continue;
    }
    const meta = report.meta || {};
    const shapes = report.shapes || {};
    if (!shapes.fast || !shapes.history) continue;
    pairRows.push({
        model: (meta.model || '?').split('/').pop(),
        effort: meta.effort,
        pairs: meta.pairs,
        fast: shapes.fast,
        history: shapes.history,
        errors: (report.errors || []).length
    });
}
if (pairRows.length) {
    pairRows.sort((a, b) => {
        if (a.model !== b.model) return a.model < b.model ? -1 : 1;
        return LEVELS.indexOf(a.effort) - LEVELS.indexOf(b.effort);
    });
    console.log('\nFollow-up pairs (fast = no history control, history = current behaviour)');
    console.log('model'.padEnd(28) + 'eff  ' + pad('pairs', 6) +
        pad('fTok', 6) + pad('hTok', 6) + pad('fOut', 6) + pad('hOut', 6) +
        pad('fTot', 6) + pad('hTot', 6) + pad('fTot%', 7) + pad('fMs', 6) + pad('hMs', 6) + pad('err', 4));
    for (const r of pairRows) {
        const fTot = (r.fast.prompt.p50 || 0) + (r.fast.completion.mean || 0);
        const hTot = (r.history.prompt.p50 || 0) + (r.history.completion.mean || 0);
        const change = fTot ? Math.round(100 * (hTot - fTot) / fTot) + '%' : '-';
        console.log(' ' + r.model.padEnd(27) + String(r.effort).padEnd(5) + pad(r.pairs, 6) +
            pad(r.fast.prompt.p50, 6) + pad(r.history.prompt.p50, 6) +
            pad(r.fast.completion.mean, 6) + pad(r.history.completion.mean, 6) +
            pad(fTot, 6) + pad(hTot, 6) + pad(change, 7) +
            pad(r.fast.latency.p50, 6) + pad(r.history.latency.p50, 6) + pad(r.errors, 4));
    }
    console.log('fTot% = total-token change from adding the previous exchange.');
}
