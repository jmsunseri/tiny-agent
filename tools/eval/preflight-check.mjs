/**
 * Compare the old two-call preflight with the combined preflight.
 *
 * Old: a standalone resolution-signal Clef + router.decide (Clef) for a
 * clean request. (resolver.detect was removed from production; the old
 * arm below reconstructs it from cloudflare.clef + router helpers.)
 * New: resolver.preflight (one Clef call) for a clean request.
 *
 * Both arms use the same state and credentials. The point is to show the
 * structural cost: Clef calls, input tokens, and summed Clef wall clock. It
 * also flags any prompt where the routing decision changed.
 *
 * Usage:
 *   node tools/eval/preflight-check.mjs
 *   node tools/eval/preflight-check.mjs --ids=q02,q04,q05,q08 --config=<path>
 */

import path from 'node:path';
import { createRequire } from 'node:module';
import { loadCredentials, ensureOutDir, OUT_DIR, REPO_ROOT, die } from './config.mjs';
import { writeJsonReport } from './reports.mjs';
import { QUESTIONS } from './cases.mjs';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const argValue = (name, fallback) => {
    const prefix = '--' + name + '=';
    const found = args.find(arg => arg.startsWith(prefix));
    return found ? found.slice(prefix.length) : fallback;
};

const { creds, source } = loadCredentials(argValue('config', null));
const wanted = (argValue('ids', 'q02,q04,q05,q08') || '').split(',').filter(Boolean);
const probes = QUESTIONS.filter(q => wanted.includes(q.id));
if (!probes.length) {
    die('no matching question ids: ' + wanted.join(', '));
}

// settings.readSettings() JSON.parses localStorage; hand it the real values
// (never printed) so tools.criteria() matches production.
const clay = {
    CF_ACCOUNT_ID: creds.cloudflareAccountId,
    CF_API_TOKEN: creds.cloudflareToken,
    CF_PAID_PLAN: creds.paid,
    CF_MODEL: creds.model,
    BRAVE_API_KEY: creds.braveKey,
};

globalThis.localStorage = {
    getItem(key) {
        return key === 'clay-settings' ? JSON.stringify(clay) : null;
    },
    setItem() {},
    removeItem() {},
    clear() {},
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

const app = name => require(path.join(REPO_ROOT, 'src/pkjs/agent', name));
const cloudflare = app('cloudflare.js');
const router = app('router.js');
const resolver = app('resolver.js');
const engine = app('engine.js');
const tools = app('tools/index.js');

const stats = { clef: 0, clairic: 0, input: 0, ms: 0 };
const originalClef = cloudflare.clef;
const originalClairic = cloudflare.clairic;

function instrument() {
    cloudflare.clef = function(state, questions, callback) {
        const started = performance.now();
        stats.clef++;
        originalClef(state, questions, (err, result) => {
            stats.ms += performance.now() - started;
            if (result && result.usage && typeof result.usage.input_tokens === 'number') {
                stats.input += result.usage.input_tokens;
            }
            callback(err, result);
        });
    };
    cloudflare.clairic = function(state, fields, referenceDate, callback) {
        const started = performance.now();
        stats.clairic++;
        originalClairic(state, fields, referenceDate, (err, result) => {
            stats.ms += performance.now() - started;
            callback(err, result);
        });
    };
}

function reset() {
    stats.clef = 0;
    stats.clairic = 0;
    stats.input = 0;
    stats.ms = 0;
}

function run(fn) {
    return new Promise(resolve => fn((err, value) => resolve({ err, value })));
}

function oldSequence(prompt) {
    return run(done => {
        // Reconstructed old arm: one Clef for the resolution signal (via
        // router.resolutionQuestions/evaluateResolution), then router.decide
        // for a clean request. State uses engine.buildState; production's
        // contextState also carried a location line, which is unavailable
        // in this harness either way.
        cloudflare.clef(engine.buildState(prompt, '', null), router.resolutionQuestions(), (err, response) => {
            const signal = err ? null : router.evaluateResolution(response.answers || {});
            if (!signal || !signal.needed) {
                router.decide(engine.buildState(prompt, '', null), tools.criteria(), done);
                return;
            }
            done(null, signal);
        });
    });
}

function newSequence(prompt) {
    return run(done => resolver.preflight(prompt, [], done));
}

function decisionOf(value) {
    return value && value.decision ? value.decision : value;
}

function shape(decision) {
    return decision ? `${decision.kind}/${decision.tool || '-'}` : '?';
}

instrument();

const rows = [];
for (const probe of probes) {
    const prompt = probe.text;

    reset();
    const oldResult = await oldSequence(prompt);
    const oldStats = { ...stats };

    reset();
    const newResult = await newSequence(prompt);
    const newStats = { ...stats };

    const oldDecision = decisionOf(oldResult.value);
    const newDecision = decisionOf(newResult.value);
    const comparable = oldDecision && newDecision && oldDecision.kind && newDecision.kind;
    rows.push({
        prompt,
        old: { decision: oldDecision, ...oldStats },
        new: { decision: newDecision, ...newStats },
        comparable,
        same: comparable &&
            oldDecision.kind === newDecision.kind &&
            (oldDecision.tool || '') === (newDecision.tool || ''),
        skipped: !!(oldResult.value && oldResult.value.needed) ||
            !!(newResult.value && newResult.value.needed),
    });
}

const pad = (v, w) => String(v == null ? '-' : v).padStart(w);
console.log('credentials: ' + source);
console.log('prompts: ' + probes.map(q => q.id).join(', '));
console.log('');
console.log(
    'prompt'.padEnd(42) +
    'two calls'.padEnd(18) +
    'combined'.padEnd(18) +
    pad('clef', 8) +
    pad('input', 14) +
    pad('ms', 14)
);
console.log('-'.repeat(114));

for (const row of rows) {
    if (row.skipped) {
        console.log(row.prompt.padEnd(42) + 'SKIPPED: needs resolution');
        continue;
    }
    const flag = row.comparable && !row.same ? '!' : ' ';
    console.log(
        flag + row.prompt.padEnd(41) +
        shape(row.old.decision).padEnd(18) +
        shape(row.new.decision).padEnd(18) +
        pad(`${row.old.clef}->${row.new.clef}`, 8) +
        pad(`${row.old.input}->${row.new.input}`, 14) +
        pad(`${row.old.ms.toFixed(0)}->${row.new.ms.toFixed(0)}`, 14)
    );
}

const measured = rows.filter(row => !row.skipped);
const sum = (key, side) => measured.reduce((total, row) => total + row[side][key], 0);
const changed = measured.filter(row => row.comparable && !row.same);
console.log('-'.repeat(114));
console.log(
    'totals: clef ' + sum('clef', 'old') + '->' + sum('clef', 'new') +
    ', input tokens ' + sum('input', 'old') + '->' + sum('input', 'new') +
    ', ms ' + sum('ms', 'old').toFixed(0) + '->' + sum('ms', 'new').toFixed(0)
);
console.log(changed.length + ' routing decision(s) changed; ! marks them.');

ensureOutDir();
const reportPath = path.join(OUT_DIR, 'preflight-report.json');
writeJsonReport(reportPath, {
    generatedAt: new Date().toISOString(),
    credentials: source,
    prompts: probes.map(probe => probe.id),
    rows: rows,
    totals: {
        measured: measured.length,
        changed: changed.length,
        clef: { old: sum('clef', 'old'), new: sum('clef', 'new') },
        input: { old: sum('input', 'old'), new: sum('input', 'new') },
        ms: { old: sum('ms', 'old'), new: sum('ms', 'new') }
    }
});
console.log('report: ' + reportPath);
