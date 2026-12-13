#!/usr/bin/env node
/**
 * Score models on the bench evals, one file per model per eval.
 *
 *   npm run eval:bench -- --eval=web-questions --model=cf-google-gemma-4-26b-a4b-it
 *   npm run eval:bench -- --model=@cf/google/gemma-4-26b-a4b-it,@cf/zai-org/glm-5.3
 *   npm run eval:bench -- --all-models --eval=calc
 *   npm run eval:bench -- --dirty
 *   npm run eval:bench -- --dirty --list
 *
 * With no --eval, every bench eval runs for the named models. With --dirty,
 * only missing or dirty cells run. A bench eval that fetches external inputs
 * needs a frozen fixture first (`npm run eval:freeze -- <eval>`); cells for
 * such an eval are skipped until one exists.
 *
 * The chat model is selected with TINY_AGENT_EVAL_MODEL (see config.mjs) and
 * external requests are answered from the fixture (see freeze.mjs), so the
 * ordinary runners produce bench cells without knowing about the bench. The
 * index is rebuilt after every cell.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, die } from './config.mjs';
import { argValue } from './harness.mjs';
import { loadRegistry } from './evals.mjs';
import {
    buildIndex, cellPath, fixturePath, findModel, isBenchCandidate,
    loadCatalog, modelSlug, writeIndex,
} from './bench-index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const registry = loadRegistry();
const catalog = loadCatalog();

function selectedModels() {
    const all = argv.includes('--all-models');
    const dirtyOnly = argv.includes('--dirty');
    const requested = argValue('model', null);
    if (requested) {
        const models = [];
        for (const part of requested.split(',')) {
            const wanted = part.trim();
            if (!wanted) continue;
            const found = findModel(wanted, catalog);
            if (!found) die('unknown model "' + wanted + '" (not in docs/eval/catalog.json)');
            if (!models.some(model => model.id === found.id)) models.push(found);
        }
        return models;
    }
    if (all || dirtyOnly) {
        return catalog.models.filter(model => isBenchCandidate(model, catalog.rejected));
    }
    return [];
}

const models = selectedModels();
if (!models.length) {
    die('usage: npm run eval:bench -- (--model=<slug-or-id>[,…] | --all-models | --dirty) [--eval=<id>] [--list]');
}

const evalArg = argValue('eval', null);
let evals = registry.evals.filter(entry => entry.bench);
if (evalArg) {
    const entry = registry.evals.find(candidate => candidate.id === evalArg);
    if (!entry) die('unknown eval "' + evalArg + '"');
    if (!entry.bench) die(evalArg + ' is not a bench eval');
    evals = [entry];
}

const dirtyOnly = argv.includes('--dirty');
const listOnly = argv.includes('--list');
const index = buildIndex();
const cellByKey = new Map(index.cells.map(cell => [cell.slug + '/' + cell.eval, cell]));

const plan = [];
const skipped = [];
for (const model of models) {
    for (const entry of evals) {
        const slug = modelSlug(model.id);
        const cell = cellByKey.get(slug + '/' + entry.id) || null;
        if (dirtyOnly && cell && !cell.dirty.length) continue;
        const fixture = fixturePath(entry.id);
        const needsFixture = (entry.external || []).length > 0;
        if (needsFixture && !fs.existsSync(fixture)) {
            skipped.push({ model: model.id, eval: entry.id, reason: 'no fixture (run eval:freeze -- ' + entry.id + ')' });
            continue;
        }
        plan.push({
            model: model.id,
            slug,
            entry,
            cell: cellPath(model.id, entry.id),
            fixture: needsFixture ? fixture : null,
            reasons: cell ? cell.dirty : ['not evaluated'],
        });
    }
}

console.log('bench: ' + models.length + ' model(s) × ' + evals.length + ' eval(s)' +
    (dirtyOnly ? ', dirty or missing only' : '') + ' — ' + plan.length + ' cell(s) to run' +
    (skipped.length ? ', ' + skipped.length + ' skipped' : ''));
for (const item of plan) {
    console.log('  ' + item.slug + '  ' + item.entry.id + '  (' + item.reasons.join(', ') + ')');
}
for (const item of skipped) {
    console.log('  skip ' + modelSlug(item.model) + '  ' + item.eval + '  (' + item.reason + ')');
}
if (listOnly || !plan.length) {
    if (!plan.length && !skipped.length) console.log('nothing to do');
    process.exit(skipped.length && !plan.length ? 1 : 0);
}

let done = 0;
let failed = 0;
for (const item of plan) {
    const env = Object.assign({}, process.env, {
        TINY_AGENT_EVAL_MODE: 'bench',
        TINY_AGENT_EVAL_MODEL: item.model,
        TINY_AGENT_EVAL_RESULT: item.cell,
    });
    if (item.fixture) env.TINY_AGENT_EVAL_FIXTURE = item.fixture;
    else delete env.TINY_AGENT_EVAL_FIXTURE;
    delete env.TINY_AGENT_EVAL_RECORD;

    console.log('\n=== ' + item.slug + ' / ' + item.entry.id + ' ===');
    const result = spawnSync(process.execPath, [path.join(HERE, 'run.mjs'), item.entry.id], {
        cwd: REPO_ROOT,
        stdio: 'inherit',
        env,
    });
    const wrote = !result.error && fs.existsSync(item.cell);
    if (wrote) done++;
    else {
        failed++;
        console.error('no cell written for ' + item.slug + '/' + item.entry.id +
            (result.error ? ': ' + result.error.message : ' (runner exited ' + result.status + ')'));
    }
    writeIndex();
}

console.log('');
console.log('bench: ' + done + ' cell(s) written, ' + failed + ' failed, ' + skipped.length + ' skipped');
process.exit(failed || skipped.length ? 1 : 0);
