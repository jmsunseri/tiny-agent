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
 * Usage:
 *   npm run eval:notes:i18n
 *   npm run eval:notes:i18n -- --only=clear-zh,scope-ja-all
 *   npm run eval:notes:i18n -- --dry
 *   npm run eval:notes:i18n -- --strict
 *   npm run eval:notes:i18n -- --config=<path>
 *
 * Exit codes:
 *   0  every case matched, or --strict was not set
 *   1  --strict and a case failed
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { loadCredentials, ensureOutDir, OUT_DIR } from './config.mjs';
import { writeJsonReport } from './reports.mjs';

const require = createRequire(import.meta.url);
const argv = process.argv.slice(2);

// The production logger is chatty on purpose; keep the report readable.
const rawLog = console.log;
console.log = function() {
    const first = String(arguments[0] || '');
    if (first.indexOf('[agent] ') === 0)
        return;
    rawLog.apply(console, arguments);
};

function argValue(name, fallback) {
    const prefix = '--' + name + '=';
    const found = argv.find(arg => arg.startsWith(prefix));
    return found ? found.slice(prefix.length) : fallback;
}

const ONLY = argValue('only', null);
const DRY = argv.includes('--dry');
const STRICT = argv.includes('--strict');
const { creds, source } = loadCredentials(argValue('config', null));

const store = new Map([['clay-settings', JSON.stringify({
    CF_ACCOUNT_ID: creds.cloudflareAccountId,
    CF_API_TOKEN: creds.cloudflareToken,
    CF_PAID_PLAN: creds.paid,
    CF_MODEL: creds.model,
    BRAVE_API_KEY: creds.braveKey,
})]]);
globalThis.localStorage = {
    getItem(key) {
        return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
        store.set(key, String(value));
    },
    removeItem(key) {
        store.delete(key);
    },
    clear() {
        store.clear();
    },
};

// http.js uses XMLHttpRequest; back it with fetch so the app code runs as-is.
globalThis.XMLHttpRequest = class {
    constructor() {
        this.headers = {};
        this.status = 0;
        this.responseText = '';
        this.timeout = 0;
    }
    open(method, url) {
        this.method = method;
        this.url = url;
    }
    setRequestHeader(name, value) {
        this.headers[name] = value;
    }
    send(body) {
        const controller = new AbortController();
        this.controller = controller;
        if (this.timeout) {
            this.timer = setTimeout(() => {
                controller.abort();
                if (this.ontimeout) this.ontimeout();
            }, this.timeout);
        }
        fetch(this.url, { method: this.method, headers: this.headers, body, signal: controller.signal })
            .then(async response => {
                this.status = response.status;
                this.responseText = await response.text();
                if (this.timer) clearTimeout(this.timer);
                if (this.onload) this.onload();
            })
            .catch(error => {
                if (this.timer) clearTimeout(this.timer);
                if (error.name === 'AbortError') {
                    if (this.ontimeout) this.ontimeout();
                } else if (this.onerror) {
                    this.onerror();
                }
            });
    }
    abort() {
        if (this.controller) this.controller.abort();
    }
};

globalThis.Pebble = {
    listeners: {},
    sent: [],
    addEventListener() {},
    sendAppMessage() {},
    showSimpleNotificationOnPebble() {},
    getActiveWatchInfo() {
        return { platform: 'emery', model: 'emery', language: 'en-US' };
    },
};

const extract = require('../../src/pkjs/agent/extract.js');
const notesTools = require('../../src/pkjs/agent/tools/notes.js');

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

function selected(list) {
    if (!ONLY)
        return list;
    const ids = ONLY.split(',');
    return list.filter(item => ids.indexOf(item.id) !== -1);
}

function call(fn) {
    return new Promise(resolve => fn((err, value) => resolve({ err, value })));
}

async function runCaseWithProbability(item) {
    if (item.kind === 'clear' || item.kind === 'latest') {
        const state = 'User: ' + item.prompt;
        const tool = item.kind === 'clear' ? notesTools.updateNote : notesTools.getNotes;
        const { err, value } = await call(callback => extract.run(tool, state, callback));
        const args = (value && value.args) || {};
        const answers = (value && value.answers) || {};
        if (item.kind === 'latest') {
            return {
                got: !!String(args.latest || '').trim(),
                probability: null,
                detail: 'find ' + JSON.stringify(args.find || null) +
                    ', latest ' + JSON.stringify(args.latest || null),
                err: err ? (err.message || String(err)) : null,
            };
        }
        const answer = answers.clear;
        return {
            got: !!args.clear,
            probability: null,
            detail: answer ?
                'confidence ' + (answer.confidence == null ? 'n/a' : Number(answer.confidence).toFixed(2)) +
                ', p_null ' + (answer.p_null == null ? 'n/a' : Number(answer.p_null).toFixed(2)) +
                ', span ' + JSON.stringify(answer.value) :
                'field empty',
            err: err ? (err.message || String(err)) : null,
        };
    }
    const answer = await new Promise(resolve => {
        notesTools.deleteScope(item.prompt, null, function(all, probability) {
            resolve({ all: all, probability: probability });
        });
    });
    return {
        got: !!answer.all,
        probability: typeof answer.probability === 'number' ? answer.probability : null,
        detail: typeof answer.probability === 'number' ?
            'noul ' + answer.probability.toFixed(2) + ' (bar ' + notesTools.DELETE_ALL_THRESHOLD.toFixed(2) + ')' :
            'no answer from Clef',
        err: typeof answer.probability === 'number' ? null : 'no noul'
    };
}

const cases = selected(CASES);
if (!cases.length) {
    console.error('ERROR: no matching cases for --only=' + ONLY);
    process.exit(1);
}

console.log('credentials: ' + source);
console.log('model context: ' + (creds.model || 'free default') +
    ' | delete-all bar: ' + notesTools.DELETE_ALL_THRESHOLD.toFixed(2));

if (DRY) {
    for (const item of cases) {
        console.log('  ' + item.id + '  [' + item.lang + '/' + item.kind + ']  ' + item.prompt);
    }
    process.exit(0);
}

ensureOutDir();
const rows = [];
let failures = 0;
for (const item of cases) {
    const run = await runCaseWithProbability(item);
    const ok = run.err ? false : run.got === item.expect;
    if (!ok)
        failures++;
    rows.push({
        id: item.id,
        lang: item.lang,
        kind: item.kind,
        prompt: item.prompt,
        expect: item.expect,
        got: run.got,
        probability: run.probability,
        detail: run.detail,
        error: run.err,
        ok: ok,
    });
    console.log('  ' + (ok ? 'ok  ' : 'FAIL') + '  ' + item.id.padEnd(16) +
        ' expect ' + (item.expect ? 'yes' : 'no ') +
        ' got ' + (run.got ? 'yes' : 'no ') + '  ' + run.detail + '  ' + JSON.stringify(item.prompt));
}

const byLanguage = {};
for (const row of rows) {
    const bucket = byLanguage[row.lang] = byLanguage[row.lang] || { passed: 0, total: 0 };
    bucket.total++;
    if (row.ok)
        bucket.passed++;
}

console.log('\n' + (rows.length - failures) + '/' + rows.length + ' cases matched');
for (const lang of Object.keys(byLanguage)) {
    console.log('  ' + lang + ': ' + byLanguage[lang].passed + '/' + byLanguage[lang].total);
}

const report = {
    startedAt: new Date().toISOString(),
    model: creds.model || null,
    threshold: notesTools.DELETE_ALL_THRESHOLD,
    failures: failures,
    byLanguage: byLanguage,
    rows: rows,
};
const written = writeJsonReport(path.join(OUT_DIR, 'notes-i18n.json'), report);
console.log('\nreport: ' + written.file);

if (STRICT && failures) {
    console.error('\nSTRICT: ' + failures + ' case(s) failed');
    process.exit(1);
}
