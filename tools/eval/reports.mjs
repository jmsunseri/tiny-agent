/**
 * Canonical eval report files with timestamped archives.
 *
 * Every eval writes the same stable filename so the dashboard always has one
 * "current" report per family. When a report already exists, it is moved to
 * tools/eval/out/archive/<name>-<created-at>.<ext> first. The archive
 * timestamp comes from the old file's creation time (birthtime when the
 * filesystem provides it, otherwise mtime).
 */

import fs from 'node:fs';
import path from 'node:path';

export const ARCHIVE_DIR = 'archive';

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

export function archiveExisting(file) {
    if (!fs.existsSync(file)) {
        return null;
    }
    var target = archiveName(file);
    fs.renameSync(file, target);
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
