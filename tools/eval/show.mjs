#!/usr/bin/env node
/**
 * One eval case as markdown: the brief to paste into an agent chat.
 *
 * Usage:
 *   npm run eval:show -- weather w-umbrella
 *   npm run eval:show -- weather w-umbrella --json     # the raw case record
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import { loadRegistry } from './evals.mjs';
import { resultPath } from './result.mjs';

const require = createRequire(import.meta.url);
const { brief } = require('../../docs/eval/brief.js');

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const [evalId, caseId] = args.filter(arg => !arg.startsWith('--'));

if (!evalId || !caseId) {
    console.error('usage: npm run eval:show -- <eval> <case-id> [--json]');
    console.error('evals: ' + loadRegistry().evals.map(entry => entry.id).join(', '));
    process.exit(1);
}

const file = resultPath(evalId);
if (!fs.existsSync(file)) {
    console.error('no result for "' + evalId + '": run `npm run eval -- ' + evalId + '` first');
    process.exit(1);
}

const result = JSON.parse(fs.readFileSync(file, 'utf8'));
const item = result.cases.find(entry => entry.id === caseId);
if (!item) {
    console.error('no case "' + caseId + '" in ' + evalId + '; ids: ' + result.cases.map(entry => entry.id).join(', '));
    process.exit(1);
}

console.log(asJson ? JSON.stringify(item, null, 2) : brief(result, item));
