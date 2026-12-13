#!/usr/bin/env node
/**
 * Every eval on one screen: what ran, when, against which commit, and how it
 * went. Evals with no result file show as "not run".
 *
 * Usage:
 *   npm run eval:status
 *   npm run eval:status -- --json
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadRegistry } from './evals.mjs';
import { EVAL_DIR, commitsSince, resultPath } from './result.mjs';

const asJson = process.argv.includes('--json');
const registry = loadRegistry();

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        return null;
    }
}

export function age(iso, now = Date.now()) {
    const ms = now - Date.parse(iso);
    if (!Number.isFinite(ms)) return '';
    const minutes = Math.floor(ms / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return minutes + 'm ago';
    const hours = Math.floor(minutes / 60);
    if (hours < 48) return hours + 'h ago';
    return Math.floor(hours / 24) + 'd ago';
}

export function collect() {
    const lines = new Map(registry.lines.map(line => [line.id, line]));
    const release = readJson(path.join(EVAL_DIR, 'release.json'));
    const rows = registry.evals.map(entry => {
        const result = readJson(resultPath(entry.id));
        const line = lines.get(entry.line);
        const row = {
            eval: entry.id,
            line: line.title + (entry.aspect ? ' › ' + entry.aspect.title : ''),
            run: result !== null,
        };
        if (!result) return row;
        const counts = { pass: 0, fail: 0, error: 0, uncertain: 0, excluded: 0 };
        for (const item of result.cases) counts[item.verdict]++;
        Object.assign(row, {
            cases: result.cases.length,
            counts,
            commit: result.commit,
            dirty: result.dirty,
            finishedAt: result.finishedAt,
            age: age(result.finishedAt),
            since: commitsSince(result.finishedAt),
            beforeRelease: release ? Date.parse(result.finishedAt) < Date.parse(release.startedAt) : false,
        });
        return row;
    });
    return { rows, release };
}

function pad(value, width) {
    return String(value).padEnd(width);
}

function number(value, width) {
    return String(value == null ? '–' : value).padStart(width);
}

const { rows, release } = collect();

if (asJson) {
    console.log(JSON.stringify({ release, evals: rows }, null, 2));
    process.exit(0);
}

console.log(pad('eval', 20) + pad('line', 24) + number('cases', 6) + number('pass', 6) + number('fail', 6) +
    number('err', 5) + number('unc', 5) + number('excl', 6) + '  ' + pad('commit', 9) + pad('age', 9) + 'since');
for (const row of rows) {
    if (!row.run) {
        console.log(pad(row.eval, 20) + pad(row.line, 24) + '  not run');
        continue;
    }
    console.log(pad(row.eval, 20) + pad(row.line, 24) + number(row.cases, 6) + number(row.counts.pass, 6) +
        number(row.counts.fail, 6) + number(row.counts.error, 5) + number(row.counts.uncertain, 5) +
        number(row.counts.excluded, 6) + '  ' + pad(row.commit || '?', 9) + pad(row.age, 9) +
        (row.since == null ? '?' : row.since) + (row.dirty ? '  +uncommitted' : '') +
        (row.beforeRelease ? '  older than release' : ''));
}

const run = rows.filter(row => row.run).length;
console.log('');
console.log(rows.length + ' evals: ' + run + ' run, ' + (rows.length - run) + ' not run.' +
    (release ? '  release ' + release.version + ' at ' + release.commit + ' (' + age(release.finishedAt) + ').'
        : '  no release run yet.'));
