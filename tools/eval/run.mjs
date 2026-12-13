#!/usr/bin/env node
/**
 * Dispatcher for the eval runners: `npm run eval -- <eval-id> [args...]`.
 *
 * The registry (docs/eval/registry.json) names every eval, the runner that
 * produces it and the fixed arguments that select it, so this file holds no
 * list of its own. The eval id is passed to the runner as --eval=<id>.
 *
 * Usage:
 *   npm run eval -- weather
 *   npm run eval -- weather --only=w-today        # check run, writes nothing
 *   node tools/eval/run.mjs                       (lists the eval ids)
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRegistry } from './evals.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(HERE, '..', '..');

const registry = loadRegistry();
const name = process.argv[2];
const entry = registry.evals.find(candidate => candidate.id === name);

if (!entry) {
    const usage = 'usage: npm run eval -- <eval-id> [args...]';
    console.error(usage);
    console.error('eval ids: ' + registry.evals.map(candidate => candidate.id).join(', '));
    process.exit(name ? 1 : 0);
}

const args = ['--eval=' + entry.id, ...entry.args, ...process.argv.slice(3)];
const result = spawnSync(process.execPath, [path.join(HERE, entry.runner), ...args], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
});
if (result.error) {
    console.error('failed to start ' + entry.runner + ': ' + result.error.message);
    process.exit(1);
}
process.exit(result.status == null ? 1 : result.status);
