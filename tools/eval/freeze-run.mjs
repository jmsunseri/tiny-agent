#!/usr/bin/env node
/**
 * Freeze the external inputs of one eval.
 *
 * Runs the eval live against the default model and saves everything it
 * fetched (search results, pages, forecasts) to docs/eval/fixtures/<eval>.json.
 * The bench replays that file, so every model sees the same inputs. If the
 * recorded content changed, the bench index is rebuilt and the affected cells
 * show as dirty with the reason.
 *
 * Usage:
 *   npm run eval:freeze -- web-questions
 *   npm run eval:freeze -- events
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, die } from './config.mjs';
import { loadRegistry } from './evals.mjs';
import { fixturePath, writeIndex } from './bench-index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const registry = loadRegistry();
const evalId = process.argv[2];
const entry = registry.evals.find(candidate => candidate.id === evalId);

if (!entry) {
    die('usage: npm run eval:freeze -- <eval-id>\neval ids: ' + registry.evals.map(candidate => candidate.id).join(', '));
}
if (!(entry.external || []).length) {
    die(entry.id + ' fetches nothing external, so there is nothing to freeze');
}

const file = fixturePath(entry.id);
let before = null;
try {
    before = JSON.parse(fs.readFileSync(file, 'utf8')).hash || null;
} catch (error) {
    // No fixture yet.
}

const result = spawnSync(process.execPath, [path.join(HERE, 'run.mjs'), entry.id], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: Object.assign({}, process.env, { TINY_AGENT_EVAL_RECORD: file }),
});
if (result.error) die('failed to start the runner: ' + result.error.message);

let after = null;
try {
    after = JSON.parse(fs.readFileSync(file, 'utf8')).hash || null;
} catch (error) {
    die('the run did not write a fixture to ' + file);
}

const index = writeIndex();
const dirty = index.cells.filter(cell => cell.eval === entry.id && cell.dirty.length).length;
console.log('');
if (before === after) {
    console.log(entry.id + ': fixture unchanged (' + after + ')');
} else {
    console.log(entry.id + ': fixture ' + (before ? 'updated (' + before + ' → ' + after + ')' : 'recorded (' + after + ')') +
        '; ' + dirty + ' bench cell(s) now dirty');
}
if (result.status !== 0) {
    console.log('note: the eval itself exited ' + result.status + ' (see its summary above)');
}
