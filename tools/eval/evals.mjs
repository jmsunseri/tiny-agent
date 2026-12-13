/**
 * The eval registry: docs/eval/registry.json.
 *
 * One file, read by the runners, the dispatcher, the tests and the dashboard
 * page. It names every eval (the file under docs/eval/results/), the tool line
 * and aspect it belongs to, the runner that produces it, and whether it is
 * part of the per-model bench.
 */

import fs from 'node:fs';
import path from 'node:path';
import { EVAL_DIR } from './result.mjs';

export const REGISTRY_PATH = path.join(EVAL_DIR, 'registry.json');

export function loadRegistry() {
    return JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
}

export function evalById(id, registry = loadRegistry()) {
    return registry.evals.find(entry => entry.id === id) || null;
}

export function lineById(id, registry = loadRegistry()) {
    return registry.lines.find(line => line.id === id) || null;
}
