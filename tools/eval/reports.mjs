/**
 * Canonical eval report files with timestamped archives.
 *
 * Every eval writes the same stable filename so the dashboard always has one
 * "current" report per family. When a report already exists, it is moved to
 * tools/eval/out/archive/<name>-<created-at>.<ext> first. The archive
 * timestamp comes from the old file's creation time (birthtime when the
 * filesystem provides it, otherwise mtime). Only the newest
 * ARCHIVE_KEEP archived runs per report family are kept; older
 * archives are pruned on each new archive. `npm run eval:clean`
 * previews/applies the same pruning on demand.
 */

import fs from 'node:fs';
import path from 'node:path';

export const ARCHIVE_DIR = 'archive';
export const ARCHIVE_KEEP = 5;

function stamp(date) {
    var value = date instanceof Date && !isNaN(date.getTime()) ? date : new Date();
    return value.toISOString()
        .replace(/[-:]/g, '')
        .replace(/\.\d{3}Z$/, 'Z');
}

function created(file) {
    try {
        var stat = fs.statSync(file);
        if (stat.birthtime && stat.birthtime.getTime() > 0) {
            return stat.birthtime;
        }
        return stat.mtime;
    } catch (error) {
        return new Date();
    }
}

function archiveName(file) {
    var dir = path.dirname(file);
    var ext = path.extname(file);
    var base = path.basename(file, ext);
    var archiveDir = path.join(dir, ARCHIVE_DIR);
    fs.mkdirSync(archiveDir, { recursive: true });
    var candidate = path.join(archiveDir, base + '-' + stamp(created(file)) + ext);
    var index = 1;
    while (fs.existsSync(candidate)) {
        candidate = path.join(archiveDir, base + '-' + stamp(created(file)) + '-' + index + ext);
        index++;
    }
    return candidate;
}

// Archived files past the newest `keep` per report family. With
// apply=false nothing is deleted (preview mode for clean.mjs).
export function pruneArchiveDir(dir, { keep = ARCHIVE_KEEP, apply = true } = {}) {
    var groups = new Map();
    var names;
    try {
        names = fs.readdirSync(dir);
    } catch (error) {
        return { victims: [], removed: 0, bytes: 0 };
    }
    for (const name of names) {
        const match = name.match(/^(.*)-\d{8}T\d{6}Z(-\d+)?(\.[^.]+)$/);
        if (!match) {
            continue;
        }
        const full = path.join(dir, name);
        var stat;
        try {
            stat = fs.statSync(full);
        } catch (error) {
            continue;
        }
        if (!stat.isFile()) {
            continue;
        }
        const key = match[1] + match[3];
        if (!groups.has(key)) {
            groups.set(key, []);
        }
        groups.get(key).push({ full, name, mtimeMs: stat.mtimeMs, size: stat.size });
    }
    const victims = [];
    for (const list of groups.values()) {
        list.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.name < b.name ? 1 : -1));
        for (const victim of list.slice(keep)) {
            victims.push(victim);
        }
    }
    let removed = 0;
    let bytes = 0;
    for (const victim of victims) {
        bytes += victim.size;
        if (apply) {
            try {
                fs.unlinkSync(victim.full);
                removed++;
            } catch (error) {
                // A concurrent manual cleanup may have beaten us to it.
            }
        }
    }
    return { victims: victims.map(v => v.full), removed, bytes };
}

export function archiveExisting(file) {
    if (!fs.existsSync(file)) {
        return null;
    }
    var target = archiveName(file);
    fs.renameSync(file, target);
    pruneArchiveDir(path.dirname(target));
    return target;
}

export function writeReport(file, contents) {
    var archived = archiveExisting(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
    if (archived) {
        console.log('archived: ' + archived);
    }
    return { file: file, archived: archived };
}

export function writeJsonReport(file, data) {
    return writeReport(file, JSON.stringify(data, null, 2) + '\n');
}

export function writeTextReport(file, text) {
    return writeReport(file, text);
}
