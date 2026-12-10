#!/usr/bin/env node
/**
 * Dispatcher for the eval runners: `npm run eval -- <name> [args...]`
 * runs tools/eval/<script> with the remaining arguments. The eval:*
 * scripts in package.json remain the canonical list; this mirrors them
 * so a runner can be picked by name without remembering the file.
 *
 * Usage:
 *   npm run eval -- router --strict
 *   npm run eval -- weather --only=w-today --dry
 *   node tools/eval/run.mjs            (lists names)
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(HERE, '..', '..');

// name -> [script, ...fixedArgs]; mirrors the eval:* scripts in package.json.
const SCRIPTS = {
    pairs: ['pairs.mjs'],
    analyze: ['analyze.mjs'],
    router: ['router-check.mjs'],
    multi: ['router-check.mjs', '--multi'],
    preflight: ['preflight-check.mjs'],
    weather: ['weather-check.mjs'],
    nearby: ['nearby-check.mjs'],
    directions: ['directions-check.mjs'],
    convert: ['convert-check.mjs'],
    timer: ['timer-check.mjs'],
    agenda: ['agenda-check.mjs'],
    events: ['events-check.mjs'],
    'find-phone': ['find-phone-check.mjs'],
    messages: ['messages-check.mjs'],
    'smart-home': ['smart-home-check.mjs'],
    context: ['context-check.mjs'],
    e2e: ['e2e.mjs'],
    facts: ['fact-check.mjs'],
    scopes: ['e2e.mjs', '--scopes'],
    calc: ['e2e.mjs', '--calc'],
    'notes:e2e': ['e2e.mjs', '--notes'],
    dashboard: ['dashboard.mjs'],
    score: ['model-score.mjs'],
    judge: ['clef-judge.mjs'],
    archive: ['archive-old.mjs'],
    notes: ['notes.mjs'],
    'notes:i18n': ['notes-i18n-check.mjs'],
    catalog: ['catalog.mjs'],
    clean: ['clean.mjs'],
};

const name = process.argv[2];
const entry = SCRIPTS[name];
if (!entry) {
    console.error('usage: npm run eval -- <name> [args...]');
    console.error('names: ' + Object.keys(SCRIPTS).join(', '));
    process.exit(name ? 1 : 0);
}

const [script, ...fixed] = entry;
const result = spawnSync(process.execPath,
    [path.join(HERE, script), ...fixed, ...process.argv.slice(3)],
    { cwd: REPO_ROOT, stdio: 'inherit' });
if (result.error) {
    console.error('failed to start ' + script + ': ' + result.error.message);
    process.exit(1);
}
process.exit(result.status == null ? 1 : result.status);
