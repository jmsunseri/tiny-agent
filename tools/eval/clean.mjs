#!/usr/bin/env node
/**
 * Prune accumulated eval artifacts under tools/eval/out.
 *
 * Reports retention keeps the newest ARCHIVE_KEEP archives per family on
 * every new archive (see reports.mjs); this cleans up what accumulated
 * before retention existed, plus stale catalog cache pages and any
 * credential temp configs stranded by interrupted model-score runs.
 *
 * Dry-run by default: prints what would be removed. Pass --apply to delete.
 *
 * Usage:
 *   npm run eval:clean            # preview
 *   npm run eval:clean -- --apply
 */

import fs from 'node:fs';
import path from 'node:path';
import { OUT_DIR } from './config.mjs';
import { ARCHIVE_DIR, ARCHIVE_KEEP, pruneArchiveDir } from './reports.mjs';

const APPLY = process.argv.includes('--apply');
// Mirrors CATALOG_CACHE_TTL_MS in catalog.mjs (not imported: catalog.mjs
// runs main() at import time).
const CATALOG_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function human(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KiB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
}

function staleFiles(dir, predicate) {
    let names;
    try {
        names = fs.readdirSync(dir);
    } catch (error) {
        return [];
    }
    const found = [];
    for (const name of names) {
        const full = path.join(dir, name);
        try {
            const stat = fs.statSync(full);
            if (stat.isFile() && predicate(name, stat)) {
                found.push({ full, size: stat.size });
            }
        } catch (error) {
            // Vanished mid-scan; nothing to clean.
        }
    }
    return found;
}

function report(label, items) {
    const bytes = items.reduce((total, item) => total + item.size, 0);
    console.log(label + ': ' + items.length + ' file(s), ' + human(bytes) +
        (APPLY ? ' — deleted' : ' — would be deleted (pass --apply)'));
    return bytes;
}

let totalBytes = 0;

const archive = pruneArchiveDir(path.join(OUT_DIR, ARCHIVE_DIR), { apply: APPLY });
if (archive.victims.length) {
    totalBytes += report('archive (keeping newest ' + ARCHIVE_KEEP + ' per family)',
        archive.victims.map(full => {
            let size = 0;
            try { size = fs.statSync(full).size; } catch (error) { /* preview race */ }
            return { full, size };
        }));
} else {
    console.log('archive: already within retention');
}

const catalogCutoff = Date.now() - CATALOG_CACHE_TTL_MS;
const staleCatalog = staleFiles(path.join(OUT_DIR, 'catalog'),
    (name, stat) => stat.mtimeMs < catalogCutoff);
if (staleCatalog.length) {
    totalBytes += report('catalog cache older than 30 days', staleCatalog);
    if (APPLY) {
        for (const item of staleCatalog) {
            try { fs.unlinkSync(item.full); } catch (error) { /* already gone */ }
        }
    }
} else {
    console.log('catalog cache: nothing stale');
}

const strayConfigs = staleFiles(path.join(OUT_DIR, 'raw'),
    name => /-config\.json$/.test(name));
if (strayConfigs.length) {
    totalBytes += report('stranded temp credential configs in out/raw', strayConfigs);
    if (APPLY) {
        for (const item of strayConfigs) {
            try { fs.unlinkSync(item.full); } catch (error) { /* already gone */ }
        }
    }
} else {
    console.log('raw configs: none stranded');
}

console.log('total ' + (APPLY ? 'freed' : 'reclaimable') + ': ' + human(totalBytes) +
    (APPLY ? '' : ' (dry run; pass --apply to delete)'));
