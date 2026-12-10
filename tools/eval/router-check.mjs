/**
 * Ask the production router (Clef) where each follow-up actually goes.
 *
 * Runs the real tools.criteria() and router.decide() with a state built the
 * same way engine.buildState() builds it, so the answer reflects production.
 *
 * Usage:
 *   node tools/eval/router-check.mjs                        # newest pairs report
 *   node tools/eval/router-check.mjs --report=<path>
 *   node tools/eval/router-check.mjs --config=<path>
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { loadCredentials, ensureOutDir, OUT_DIR, die } from './config.mjs';
import { argValue, clayFromCreds, installEvalRuntime } from './harness.mjs';
import { writeJsonReport } from './reports.mjs';
import { MULTI } from './cases.mjs';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);

function newestPairsReport() {
    if (!fs.existsSync(OUT_DIR)) return null;
    const files = fs.readdirSync(OUT_DIR)
        .filter(f => /^eval-report-pairs-.*\.json$/.test(f))
        .map(f => ({ file: path.join(OUT_DIR, f), at: fs.statSync(path.join(OUT_DIR, f)).mtimeMs }))
        .sort((a, b) => b.at - a.at);
    return files.length ? files[0].file : null;
}

const { creds, source } = loadCredentials(argValue('config', null));
const MULTI_MODE = args.includes('--multi');
const reportPath = MULTI_MODE ? null : argValue('report', newestPairsReport());
if (!MULTI_MODE && (!reportPath || !fs.existsSync(reportPath))) {
    die('no pairs report. Run "node tools/eval/pairs.mjs" first.');
}
const report = reportPath ? JSON.parse(fs.readFileSync(reportPath, 'utf8')) : null;

// settings.readSettings() JSON.parses localStorage; hand it the real values
// (never printed) so tools.criteria() matches production.
const clay = clayFromCreds(creds);
installEvalRuntime({
    clay,
    persistent: false,
});

const tools = require('../../src/pkjs/agent/tools/index.js');
const router = require('../../src/pkjs/agent/router.js');
const engine = require('../../src/pkjs/agent/engine.js');

// Use the production builder so this probe cannot drift from the state the
// router actually sees (the units line alone used to differ).
function buildState(prompt, priorContext) {
    return engine.buildState(prompt, priorContext, null);
}

const criteria = tools.criteria();
console.log('credentials: ' + source);
console.log('report: ' + (reportPath || '(multi probes)'));
console.log('router criteria: ' + Object.keys(criteria).join(', '));
console.log('');

const probes = MULTI_MODE
    ? MULTI.map(item => ({
        id: item.id,
        prompt: item.prompt,
        prior: null,
        expect: item.expect,
    }))
    : report.perPair.map(pair => ({
        id: pair.id,
        prompt: pair.q2,
        prior: 'User: ' + pair.q1 + '\nAssistant: ' + String(pair.turn1.text || '').trim(),
        expect: null,
    }));

let multiCount = 0;
const rows = [];
for (const probe of probes) {
    const state = buildState(probe.prompt, probe.prior);
    const decision = await new Promise(resolve => {
        router.decide(state, criteria, (err, result) => resolve({ err, result }));
    });
    if (decision.err) {
        rows.push({
            id: probe.id,
            prompt: probe.prompt,
            prior: probe.prior || '',
            expect: probe.expect || '',
            error: decision.err.message || JSON.stringify(decision.err),
        });
        console.log(probe.id + '  ERROR ' + (decision.err.message || JSON.stringify(decision.err)));
        continue;
    }
    const d = decision.result;
    if (d.kind === 'multi') multiCount++;
    rows.push({
        id: probe.id,
        prompt: probe.prompt,
        prior: probe.prior || '',
        expect: probe.expect || '',
        decision: d,
    });
    console.log(probe.id + '  "' + probe.prompt + '"');
    if (probe.expect) console.log('    expect: ' + probe.expect);
    console.log('    kind=' + d.kind + '  tool=' + (d.tool || '-') +
        '  needsSynthesis=' + d.needsSynthesis +
        '  via=' + (d.via || '-') +
        '  top=' + (d.topProbability != null ? Number(d.topProbability).toFixed(3) : '-') +
        '  margin=' + (d.margin != null ? Number(d.margin).toFixed(3) : '-'));
    const probs = d.probabilities || {};
    const ranked = Object.keys(probs).sort((a, b) => probs[b] - probs[a]).slice(0, 3)
        .map(k => k + '=' + Number(probs[k]).toFixed(2));
    console.log('    top3: ' + ranked.join('  '));
    console.log(d.kind === 'tool'
        ? '    -> fast path: synthesis gets the previous exchange (current behaviour)'
        : '    -> chat path: history.recentMessages(4) is included');
}

if (MULTI_MODE) {
    console.log('');
    console.log('multi route: ' + multiCount + '/' + probes.length);
}

ensureOutDir();
const reportFile = MULTI_MODE ? 'router-multi-report.json' : 'router-report.json';
const outputPath = path.join(OUT_DIR, reportFile);
writeJsonReport(outputPath, {
    generatedAt: new Date().toISOString(),
    credentials: source,
    mode: MULTI_MODE ? 'multi' : 'pairs',
    sourceReport: MULTI_MODE ? null : reportPath,
    multiCount: multiCount,
    rows: rows,
});
console.log('report: ' + outputPath);
