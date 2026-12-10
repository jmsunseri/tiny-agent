#!/usr/bin/env node
/**
 * Build a static HTML dashboard from the eval artifacts in tools/eval/out.
 *
 * The output is self-contained: every report, prompt and response is embedded
 * in the HTML, so it opens from file:// with no server and no external assets.
 * By default it writes docs/eval-dashboard.html so the page can be checked in
 * and served by GitHub Pages.
 *
 * Data collection/normalization lives in dashboard-data.mjs; the page
 * template is dashboard-template.html. Published model-score records are
 * stripped of per-call messages and the duplicated judge.cases array
 * (see publishedScore) — the full records stay in tools/eval/out.
 *
 * Usage:
 *   npm run eval:dashboard
 *   node tools/eval/dashboard.mjs --out=/tmp/tiny-eval.html
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OUT_DIR, REPO_ROOT } from './config.mjs';
import { collectDashboard, reuseBenchData } from './dashboard-data.mjs';

export { collectDashboard, parseNotesReport, normalizeReport, readDashboardData, reuseBenchData, decisionText } from './dashboard-data.mjs';

var HTML = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'dashboard-template.html'), 'utf8');

// The published dashboard is checked in, so score records are stripped of
// the two heaviest duplicated fields: every LLM call's full message list
// (bench drill-down still shows call model/effort/reply) and judge.cases
// (per-case judge fields already live on cases[] items; judge.model is
// kept). Source records in out/ are untouched.
function publishedScore(score) {
    if (!score || typeof score !== 'object') {
        return score;
    }
    var copy = Object.assign({}, score);
    if (copy.judge && typeof copy.judge === 'object') {
        copy.judge = Object.assign({}, copy.judge);
        delete copy.judge.cases;
    }
    if (Array.isArray(copy.cases)) {
        copy.cases = copy.cases.map(function(item) {
            if (!item || !Array.isArray(item.calls)) {
                return item;
            }
            var stripped = Object.assign({}, item);
            stripped.calls = item.calls.map(function(call) {
                var kept = Object.assign({}, call);
                delete kept.messages;
                return kept;
            });
            return stripped;
        });
    }
    return copy;
}


export function renderDashboard(data) {
    var publish = Object.assign({}, data, {
        scores: (data.scores || []).map(publishedScore),
    });
    var json = JSON.stringify(publish).replace(/</g, '\\u003c');
    return HTML
        .replace('__ICON__', function() { return iconDataUri(); })
        .replace('__DATA__', function() {
            return json;
        });
}

function iconDataUri() {
    try {
        var svg = fs.readFileSync(path.join(REPO_ROOT, 'design', 'icon.svg'), 'utf8');
        return 'data:image/svg+xml,' + encodeURIComponent(svg);
    } catch (error) {
        return '';
    }
}

export function main() {
    var args = process.argv.slice(2);
    var out = path.join(REPO_ROOT, 'docs', 'eval-dashboard.html');
    for (var i = 0; i < args.length; i++) {
        if (args[i].indexOf('--out=') === 0) {
            out = args[i].slice('--out='.length);
        }
    }
    var data = collectDashboard(OUT_DIR);
    // Prefer the target file's own embedded bench data; for a custom --out,
    // fall back to the checked-in dashboard so a temp path cannot erase the
    // published bench.
    var fallback = fs.existsSync(out) ? out : path.join(REPO_ROOT, 'docs', 'eval-dashboard.html');
    data = reuseBenchData(data, fallback);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, renderDashboard(data));
    console.log('dashboard: ' + out);
    console.log('reports: ' + data.reports.length + ', results: ' + data.entries.length);
    if (data.skipped.length) {
        console.log('skipped: ' + data.skipped.length + ' unsupported file(s)');
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main();
}
