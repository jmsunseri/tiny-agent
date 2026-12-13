#!/usr/bin/env node
/**
 * Notes internationalisation evaluation.
 *
 * Two decisions have to survive translation: whether a note edit means "empty
 * the list and keep the note" (Clairic, the `clear` field on update_note), and
 * whether a delete means every note (Clef, the scope question in delete_note).
 * Both are asked in English about the user's own words, so this eval feeds real
 * requests in a few languages and checks the answers, without running a turn.
 *
 * Writes docs/eval/results/notes-i18n.json.
 *
 * Usage:
 *   npm run eval -- notes-i18n
 *   npm run eval -- notes-i18n --only=clear-zh,scope-ja-all   # check only
 *   npm run eval -- notes-i18n --dry
 *   npm run eval -- notes-i18n --config=<path>
 */

import { createRequire } from 'node:module';
import { loadCredentials } from './config.mjs';
import { argValue, clayFromCreds, installEvalRuntime, makeSelected, run } from './harness.mjs';
import {
    beginCase, callWithRetry, errorCause, errorInfo, finishEval, secretsFrom,
    CLAIRIC_MODEL, CLEF_MODEL,
} from './result.mjs';

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

const EVAL_ID = argValue('eval', 'notes-i18n');
const ONLY = argValue('only', null);
const DRY = argv.includes('--dry');
const { creds } = loadCredentials(argValue('config', null));

const clay = clayFromCreds(creds);
installEvalRuntime({
    clay,
    persistent: true,
    quiet: true,
});

const extract = require('../../src/pkjs/agent/extract.js');
const notesTools = require('../../src/pkjs/agent/tools/notes.js');
const cloudflare = require('../../src/pkjs/agent/cloudflare.js');

/**
 * clear — does Clairic see "empty the list, keep the note"? A yes that should
 *         have been a no would wipe a list; a no that should have been a yes
 *         falls back to the ordinary edit path.
 * scope — does Clef put a bulk delete over the 0.90 bar? The bar is what keeps
 *         a note-specific phrase from emptying the store.
 */
const CASES = [
    // English
    { id: 'clear-en', kind: 'clear', lang: 'en', prompt: 'clear my grocery list', expect: true },
    { id: 'clear-en-add', kind: 'clear', lang: 'en', prompt: 'add milk to my grocery list', expect: false },
    { id: 'clear-en-remove', kind: 'clear', lang: 'en', prompt: 'remove the eggs from my grocery list', expect: false },
    { id: 'clear-en-delete', kind: 'clear', lang: 'en', prompt: 'delete my grocery list', expect: false },
    { id: 'clear-en-rename', kind: 'clear', lang: 'en', prompt: 'rename my grocery list to weekend shopping', expect: false },
    { id: 'scope-en-all', kind: 'scope', lang: 'en', prompt: 'delete all of them', expect: true },
    { id: 'scope-en-one', kind: 'scope', lang: 'en', prompt: 'delete my grocery note', expect: false },

    // Traditional Chinese
    { id: 'clear-zh', kind: 'clear', lang: 'zh', prompt: '清空我的購物清單', expect: true },
    { id: 'clear-zh-add', kind: 'clear', lang: 'zh', prompt: '在購物清單加上牛奶', expect: false },
    { id: 'clear-zh-delete', kind: 'clear', lang: 'zh', prompt: '刪除我的購物清單', expect: false },
    { id: 'scope-zh-all', kind: 'scope', lang: 'zh', prompt: '刪除所有筆記', expect: true },
    { id: 'scope-zh-one', kind: 'scope', lang: 'zh', prompt: '刪除我的購物筆記', expect: false },
    { id: 'scope-zh-items', kind: 'scope', lang: 'zh', prompt: '從購物清單刪除所有牛奶', expect: false },

    // Japanese
    { id: 'clear-ja', kind: 'clear', lang: 'ja', prompt: '買い物リストを空にして', expect: true },
    { id: 'clear-ja-add', kind: 'clear', lang: 'ja', prompt: '買い物リストに牛乳を追加して', expect: false },
    { id: 'clear-ja-delete', kind: 'clear', lang: 'ja', prompt: '買い物リストを削除して', expect: false },
    { id: 'scope-ja-all', kind: 'scope', lang: 'ja', prompt: 'すべてのメモを削除して', expect: true },
    { id: 'scope-ja-one', kind: 'scope', lang: 'ja', prompt: '買い物リストを削除して', expect: false },

    // Spanish
    { id: 'clear-es', kind: 'clear', lang: 'es', prompt: 'vacía mi lista del súper', expect: true },
    { id: 'clear-es-add', kind: 'clear', lang: 'es', prompt: 'agrega leche a mi lista del súper', expect: false },
    { id: 'clear-es-delete', kind: 'clear', lang: 'es', prompt: 'borra mi lista del súper', expect: false },

    // Reading: "the last note" means the note edited most recently, while a
    // named note must not be mistaken for it.
    { id: 'latest-en', kind: 'latest', lang: 'en', prompt: 'read the last note', expect: true },
    { id: 'latest-en-named', kind: 'latest', lang: 'en', prompt: "what's on my grocery list?", expect: false },
    { id: 'latest-zh', kind: 'latest', lang: 'zh', prompt: '讀一下最後一則筆記', expect: true },
    { id: 'latest-zh-named', kind: 'latest', lang: 'zh', prompt: '我的購物清單裡有什麼？', expect: false },
    { id: 'latest-ja', kind: 'latest', lang: 'ja', prompt: '最後のメモを読んで', expect: true },
    { id: 'latest-ja-named', kind: 'latest', lang: 'ja', prompt: '買い物リストを見せて', expect: false },
    { id: 'latest-es', kind: 'latest', lang: 'es', prompt: 'léeme la última nota', expect: true },
    { id: 'latest-es-named', kind: 'latest', lang: 'es', prompt: '¿qué hay en mi lista del súper?', expect: false },
    { id: 'scope-es-all', kind: 'scope', lang: 'es', prompt: 'borra todas las notas', expect: true },
    { id: 'scope-es-one', kind: 'scope', lang: 'es', prompt: 'borra mi nota del súper', expect: false },
];

// The prompt alone is the title everywhere except where two cases send the
// same words to different questions; there the title says which question.
const TITLES = {
    'clear-ja-delete': '“買い物リストを削除して” → clear stays off: deleting the list is not emptying it',
    'scope-ja-one': '“買い物リストを削除して” → delete one note, not every note',
};

const selected = makeSelected(ONLY);
const cases = selected(CASES);
if (!cases.length) {
    console.error('ERROR: no matching cases for --only=' + ONLY);
    process.exit(1);
}

if (DRY) {
    for (const item of cases) {
        console.log('  ' + item.id + '  [' + item.lang + '/' + item.kind + ']  ' + item.prompt);
    }
    process.exit(0);
}

// The case being recorded right now. The model wrappers run inside the awaited
// flow, so exactly one case is active at a time. modelError keeps the failure
// deleteScope swallows so the case can still be reported as an error.
let active = null;
let modelError = null;

const baseClef = cloudflare.clef;
const baseClairic = cloudflare.clairic;

cloudflare.clef = function(state, questions, callback) {
    const started = performance.now();
    const label = questions && questions.all_notes ? 'delete-scope' : 'clef';
    callWithRetry(() => run(cb => baseClef(state, questions, cb))).then(outcome => {
        if (outcome.err) {
            modelError = outcome.err;
        }
        if (active) {
            active.step('clef', {
                label,
                in: { state, questions: Object.keys(questions || {}) },
                out: outcome.value ? { answers: outcome.value.answers } : null,
                ms: Math.round(performance.now() - started),
                error: errorInfo(outcome.err),
                attempts: outcome.attempts,
            });
        }
        callback(outcome.err, outcome.value);
    });
};

cloudflare.clairic = function(state, fields, referenceDate, callback) {
    const started = performance.now();
    callWithRetry(() => run(cb => baseClairic(state, fields, referenceDate, cb))).then(outcome => {
        if (outcome.err) {
            modelError = outcome.err;
        }
        if (active) {
            active.step('clairic', {
                label: 'extract',
                in: { state, fields: Object.keys(fields || {}), referenceDate },
                out: outcome.value ? { answers: outcome.value.answers } : null,
                ms: Math.round(performance.now() - started),
                error: errorInfo(outcome.err),
                attempts: outcome.attempts,
            });
        }
        callback(outcome.err, outcome.value);
    });
};

async function runExtraction(item, rec) {
    const tool = item.kind === 'clear' ? notesTools.updateNote : notesTools.getNotes;
    const state = 'User: ' + item.prompt;
    const extracted = await run(callback => extract.run(tool, state, callback));
    if (extracted.err) {
        rec.error(errorInfo(extracted.err).message, errorCause(extracted.err));
        return;
    }
    const value = extracted.value || {};
    const args = value.args || {};
    rec.step('notes', {
        label: tool.name,
        out: { args, issues: value.issues || [] },
    });
    if (item.kind === 'latest') {
        const got = !!String(args.latest || '').trim();
        rec.check('expectLatest', item.expect, got, got === item.expect, 'extraction');
        return;
    }
    const got = !!args.clear;
    rec.check('expectClear', item.expect, got, got === item.expect, 'extraction');
}

async function runScope(item, rec) {
    const answer = await new Promise(resolve => {
        notesTools.deleteScope(item.prompt, null, function(all, probability) {
            resolve({ all: all, probability: probability });
        });
    });
    const probability = typeof answer.probability === 'number' ? answer.probability : null;
    rec.step('notes', {
        label: 'delete_note',
        out: {
            all: !!answer.all,
            probability,
            bar: notesTools.DELETE_ALL_THRESHOLD,
        },
    });
    if (probability === null) {
        // deleteScope answers "no" when Clef gives no probability, so the
        // failure only exists on the recorded step.
        if (modelError) {
            rec.error(errorInfo(modelError).message, errorCause(modelError));
        } else {
            rec.error('Clef returned no all_notes probability', 'app');
        }
        return;
    }
    const got = !!answer.all;
    rec.check('expectDeleteAll', item.expect, got, got === item.expect, 'routing');
}

const startedAt = new Date().toISOString();
const records = [];

for (const item of cases) {
    const started = performance.now();
    const rec = beginCase(item, {
        prompt: item.prompt,
        title: TITLES[item.id],
        fixture: {
            kind: item.kind,
            lang: item.lang,
            notes: [],
            runsTurn: false,
            note: 'no notes are seeded and no turn runs: the tool is asked for its arguments only',
        },
    });
    active = rec;
    modelError = null;

    if (item.kind === 'clear' || item.kind === 'latest') {
        await runExtraction(item, rec);
    } else {
        await runScope(item, rec);
    }

    rec.end({ ms: performance.now() - started });
    active = null;
    records.push(rec);
}

const { exitCode } = finishEval(EVAL_ID, {
    startedAt,
    cases: records,
    models: { clef: CLEF_MODEL, clairic: CLAIRIC_MODEL },
    only: ONLY,
    secrets: secretsFrom(creds),
});
process.exit(exitCode);
