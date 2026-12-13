#!/usr/bin/env node
/**
 * Run every eval, in registry order, then stamp the release.
 *
 * The stamp (docs/eval/release.json) records the version, the commit and when
 * the full run finished. The dashboard badges any result older than it as
 * "older than the release run".
 *
 * Usage:
 *   npm run eval:all
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT } from './config.mjs';
import { loadRegistry } from './evals.mjs';
import { EVAL_DIR, gitState, writeAtomic } from './result.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const registry = loadRegistry();
const startedAt = new Date().toISOString();
const evals = [];

for (const entry of registry.evals) {
    console.log('\n=== ' + entry.id + ' ===');
    const result = spawnSync(process.execPath, [path.join(HERE, 'run.mjs'), entry.id], {
        cwd: REPO_ROOT,
        stdio: 'inherit',
    });
    const exitCode = result.error || result.status == null ? 1 : result.status;
    evals.push({ id: entry.id, exitCode, finishedAt: new Date().toISOString() });
}

const version = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
const git = gitState();
const stamp = {
    version,
    commit: git.commit,
    dirty: git.dirty,
    startedAt,
    finishedAt: new Date().toISOString(),
    evals,
};
writeAtomic(path.join(EVAL_DIR, 'release.json'), JSON.stringify(stamp, null, 2) + '\n');

const failed = evals.filter(entry => entry.exitCode !== 0);
console.log('');
console.log('eval:all — ' + evals.length + ' evals, ' + failed.length + ' with something to look at' +
    (failed.length ? ' (' + failed.map(entry => entry.id).join(', ') + ')' : '') +
    '.  release ' + version + ' stamped at ' + stamp.commit + '.');
process.exit(failed.length ? 1 : 0);
