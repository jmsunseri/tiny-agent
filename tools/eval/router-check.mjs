/**
 * Ask the production router (Clef) where each follow-up actually goes.
 *
 * Runs the real tools.criteria() and router.decide() with a state built the
 * same way engine.buildState() builds it, so the answer reflects production.
 *
 * Usage:
 *   node tools/eval/router-check.mjs                        # newest pairs report
 *   node tools/eval/router-check.mjs --report=<path>
 *   node tools/eval/router-check.mjs --config=<path>
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { loadCredentials, OUT_DIR, die } from './config.mjs';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const argValue = (name, fallback) => {
    const prefix = '--' + name + '=';
    const found = args.find(arg => arg.startsWith(prefix));
    return found ? found.slice(prefix.length) : fallback;
};

function newestPairsReport() {
    if (!fs.existsSync(OUT_DIR)) return null;
    const files = fs.readdirSync(OUT_DIR)
        .filter(f => /^eval-report-pairs-.*\.json$/.test(f))
        .map(f => ({ file: path.join(OUT_DIR, f), at: fs.statSync(path.join(OUT_DIR, f)).mtimeMs }))
        .sort((a, b) => b.at - a.at);
    return files.length ? files[0].file : null;
}

const { creds, source } = loadCredentials(argValue('config', null));
const reportPath = argValue('report', newestPairsReport());
if (!reportPath || !fs.existsSync(reportPath)) {
    die('no pairs report. Run "node tools/eval/run.mjs --mode=pairs" first.');
}
const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));

// settings.readSettings() JSON.parses localStorage; hand it the real values
// (never printed) so tools.criteria() matches production.
const clay = {
    CF_ACCOUNT_ID: creds.cloudflareAccountId,
    CF_API_TOKEN: creds.cloudflareToken,
    CF_PAID_PLAN: creds.paid,
    CF_MODEL: creds.model,
    BRAVE_API_KEY: creds.braveKey
};
globalThis.localStorage = {
    getItem(key) {
        return key === 'clay-settings' ? JSON.stringify(clay) : null;
    },
    setItem() {},
    removeItem() {},
    clear() {}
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
    }
};

const tools = require('../../src/pkjs/agent/tools/index.js');
const router = require('../../src/pkjs/agent/router.js');

function buildState(prompt, priorContext) {
    const now = new Date();
    const parts = [];
    if (priorContext) {
        parts.push('Previous conversation:');
        parts.push(priorContext);
        parts.push('');
    }
    parts.push('Current local time: ' + now.toString());
    parts.push('Timezone offset (minutes east of UTC): ' + (-now.getTimezoneOffset()));
    parts.push('Preferred units: automatic');
    parts.push('Location available: no');
    parts.push('');
    parts.push('User: ' + prompt);
    return parts.join('\n');
}

const criteria = tools.criteria();
console.log('credentials: ' + source);
console.log('report: ' + reportPath);
console.log('router criteria: ' + Object.keys(criteria).join(', '));
console.log('');

for (const pair of report.perPair) {
    const prior = 'User: ' + pair.q1 + '\nAssistant: ' + String(pair.turn1.text || '').trim();
    const state = buildState(pair.q2, prior);
    const decision = await new Promise(resolve => {
        router.decide(state, criteria, (err, result) => resolve({ err, result }));
    });
    if (decision.err) {
        console.log(pair.id + '  ERROR ' + (decision.err.message || JSON.stringify(decision.err)));
        continue;
    }
    const d = decision.result;
    console.log(pair.id + '  "' + pair.q2 + '"');
    console.log('    kind=' + d.kind + '  tool=' + (d.tool || '-') +
        '  needsSynthesis=' + d.needsSynthesis +
        '  via=' + (d.via || '-') +
        '  top=' + (d.topProbability != null ? Number(d.topProbability).toFixed(3) : '-') +
        '  margin=' + (d.margin != null ? Number(d.margin).toFixed(3) : '-'));
    const probs = d.probabilities || {};
    const ranked = Object.keys(probs).sort((a, b) => probs[b] - probs[a]).slice(0, 3)
        .map(k => k + '=' + Number(probs[k]).toFixed(2));
    console.log('    top3: ' + ranked.join('  '));
    console.log(d.kind === 'tool'
        ? '    -> fast path: synthesis gets the previous exchange (current behaviour)'
        : '    -> chat path: history.recentMessages(4) is included');
}
