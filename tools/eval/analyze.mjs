/**
 * Summarise follow-up pair reports.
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
    die('no report directory at ' + DIR + ' (run tools/eval/pairs.mjs first)');
}

const pairFiles = fs.readdirSync(DIR).filter(f => /^eval-report-pairs-.*\.json$/.test(f));
if (!pairFiles.length) {
    die('no follow-up pair reports in ' + DIR + ' (run tools/eval/pairs.mjs first)');
}

const pad = (v, w) => String(v == null ? '-' : v).padStart(w);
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

const filtered = only ? pairRows.filter(r => r.model.indexOf(only) !== -1) : pairRows;
if (!filtered.length) {
    die('no pair reports matched' + (only ? ' "' + only + '"' : ''));
}

filtered.sort((a, b) => {
    if (a.model !== b.model) return a.model < b.model ? -1 : 1;
    return LEVELS.indexOf(a.effort) - LEVELS.indexOf(b.effort);
});

console.log('Follow-up pairs (fast = no history control, history = current behaviour)');
console.log('model'.padEnd(28) + 'eff  ' + pad('pairs', 6) +
    pad('fTok', 6) + pad('hTok', 6) + pad('fOut', 6) + pad('hOut', 6) +
    pad('fTot', 6) + pad('hTot', 6) + pad('fTot%', 7) + pad('fMs', 6) + pad('hMs', 6) + pad('err', 4));

for (const r of filtered) {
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
console.log('\n' + filtered.length + ' reports from ' + DIR);
