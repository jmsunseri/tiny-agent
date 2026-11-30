#!/usr/bin/env node
/**
 * One-time (and repeatable) migration for eval output files.
 *
 * Keeps the newest report per kind/model/effort under its stable filename and
 * moves every older report into tools/eval/out/archive with a creation-time
 * suffix. Safe to run again: files already in the canonical name are left in
 * place.
 *
 * Usage:
 *   npm run eval:archive
 *   node tools/eval/archive-old.mjs --dry
 */

import fs from 'node:fs';
import path from 'node:path';
import { OUT_DIR, die } from './config.mjs';
import { collectDashboard } from './dashboard.mjs';
import { archiveExisting } from './reports.mjs';

const DRY = process.argv.includes('--dry');

function slugify(value) {
    return String(value || 'unknown').replace(/[^a-zA-Z0-9._-]+/g, '_');
}

function targetFor(report) {
    const model = slugify(report.model);
    const effort = slugify(report.effort || 'default');
    if (report.kind === 'pairs') {
        return path.join(OUT_DIR, 'eval-report-pairs-' + model + '-' + effort + '.json');
    }
    if (report.kind === 'notes') {
        return path.join(OUT_DIR, 'notes-report-' + model + '-' + effort + '.md');
    }
    if (report.kind === 'wikipedia') {
        return path.join(OUT_DIR, 'wikipedia-regression-' + model + '-' + effort + '.json');
    }
    return path.join(OUT_DIR, report.file);
}

function familyOf(report) {
    if (report.kind === 'router') {
        return report.file.indexOf('multi') !== -1 ? 'router-multi' : 'router';
    }
    return report.kind;
}

function mtime(file) {
    try {
        return fs.statSync(file).mtimeMs;
    } catch (error) {
        return 0;
    }
}

function move(from, to) {
    if (DRY) {
        console.log((from === to ? 'keep   ' : 'move   ') + path.basename(from) +
            (from === to ? '' : ' -> ' + path.basename(to)));
        return;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (from !== to && fs.existsSync(to)) {
        const archived = archiveExisting(to);
        if (archived) console.log('archived: ' + path.basename(archived));
    }
    if (from !== to) {
        fs.renameSync(from, to);
    }
    console.log('current: ' + path.basename(to));
}

function archive(file) {
    if (DRY) {
        console.log('archive ' + path.basename(file));
        return;
    }
    const archived = archiveExisting(file);
    if (archived) console.log('archived: ' + path.basename(archived));
}

const data = collectDashboard(OUT_DIR);
const currentReports = data.reports.filter(function(report) {
    return !report.archived;
});
if (!currentReports.length) {
    die('no current report files found in ' + OUT_DIR);
}

const groups = {};
for (const report of currentReports) {
    const key = familyOf(report) + '\u0000' + (report.model || '') + '\u0000' + (report.effort || '');
    if (!groups[key]) groups[key] = [];
    groups[key].push(report);
}

let kept = 0;
let archived = 0;
for (const key of Object.keys(groups)) {
    const reports = groups[key].sort(function(a, b) {
        var byDate = String(b.generatedAt || '').localeCompare(String(a.generatedAt || ''));
        if (byDate) return byDate;
        return mtime(path.join(OUT_DIR, b.file)) - mtime(path.join(OUT_DIR, a.file));
    });
    const latest = reports[0];
    const target = targetFor(latest);
    const source = path.join(OUT_DIR, latest.file);
    if (source !== target) {
        move(source, target);
    } else {
        console.log('current: ' + path.basename(target));
    }
    kept++;
    for (let i = 1; i < reports.length; i++) {
        if (reports[i].file === path.basename(target)) {
            continue;
        }
        archive(path.join(OUT_DIR, reports[i].file));
        archived++;
    }
}

// Blind grading packets are not shown in the dashboard. Keep the top level
// focused on canonical reports and move the old packets into the archive.
const extras = fs.readdirSync(OUT_DIR).filter(function(file) {
    return /^eval-blind-(?:.*-q\d+r\d+|pairs-.*-n\d+|nothink)\.(md|key\.json)$/.test(file) ||
        /^wikipedia-regression-.*\.md$/.test(file);
});
for (const file of extras) {
    archive(path.join(OUT_DIR, file));
    archived++;
}

console.log('');
console.log((DRY ? 'would keep ' : 'kept ') + kept + ' current report(s), ' +
    (DRY ? 'would archive ' : 'archived ') + archived + ' old report(s).');
