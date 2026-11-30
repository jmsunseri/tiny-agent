#!/usr/bin/env node
/**
 * Follow-up pair evaluation.
 *
 * Turn 1 is answered with the production synthesis prompt. Turn 2 is answered
 * twice: once without history (the fast control) and once with the previous
 * exchange in front of the prompt. This measures whether history helps a
 * follow-up and what it costs in prompt tokens.
 *
 * Usage:
 *   npm run eval:pairs
 *   node tools/eval/pairs.mjs --dry
 *   node tools/eval/pairs.mjs --model=@cf/deepseek-ai/deepseek-v4.1-flash-1017
 *   node tools/eval/pairs.mjs --effort=low --refresh
 *
 * Credentials are never stored in the repo. See tools/eval/README.md for the
 * accepted locations and environment variables.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { PAIRS } from './cases.mjs';
import { loadCredentials, ensureOutDir, OUT_DIR, die } from './config.mjs';
import { writeJsonReport, writeTextReport } from './reports.mjs';

const CACHE_PATH = path.join(OUT_DIR, 'brave-cache.json');

function offsetLabel(date) {
    const pad = value => value < 10 ? '0' + value : '' + value;
    const offset = -date.getTimezoneOffset();
    const sign = offset >= 0 ? '+' : '-';
    const absolute = Math.abs(offset);
    return sign + pad(Math.floor(absolute / 60)) + ':' + pad(absolute % 60);
}

const SYSTEM_PROMPT =
    'You answer a question using the tool result provided. ' +
    'Use the previous exchange only when the current question clearly refers back to it. ' +
    'If the current question starts a new topic, ignore the previous exchange completely, ' +
    'including any earlier request to save or remember something. ' +
    'Do not offer to save a note unless the current question asks for one. ' +
    'Be brief: at most 50 words, no markdown. ' +
    'Do not mention JSON or tool names. If the result contains a clear value, lead with it, ' +
    'including the timezone when the result gives one. Answer in the same language as the ' +
    'question. User timezone offset: ' + offsetLabel(new Date()) +
    '. User location: unavailable.';

const args = new Set(process.argv.slice(2));
const DRY = args.has('--dry');
const REFRESH = args.has('--refresh');

function argValue(name, fallback) {
    const prefix = '--' + name + '=';
    for (const arg of args) {
        if (arg.indexOf(prefix) === 0) {
            return arg.slice(prefix.length);
        }
    }
    return fallback;
}

const harnessRequire = createRequire(import.meta.url);
const modelRegistry = harnessRequire('../../src/pkjs/agent/models.js');
const websearchModule = harnessRequire('../../src/pkjs/agent/tools/websearch.js');
const websearch = websearchModule.websearch;

const MODEL_ID = argValue('model', null);

function readCache() {
    if (!fs.existsSync(CACHE_PATH)) return {};
    try {
        return JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
    } catch (e) {
        return {};
    }
}

function writeCache(cache) {
    fs.writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2));
}

const BRAVE_MIN_GAP_MS = 1200;
let lastBraveAt = 0;

async function braveSearch(creds, query, attempt) {
    attempt = attempt || 0;
    const wait = lastBraveAt + BRAVE_MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastBraveAt = Date.now();

    const url = 'https://api.search.brave.com/res/v1/web/search?q=' +
        encodeURIComponent(query) + '&count=10&text_decorations=false&result_filter=web&extra_snippets=true';
    const res = await fetch(url, {
        headers: {
            'Accept': 'application/json',
            'X-Subscription-Token': creds.braveKey
        }
    });
    if (res.status === 401 || res.status === 403) die('Brave rejected the API key (HTTP ' + res.status + ').');
    if (res.status === 429) {
        if (attempt >= 5) die('Brave kept returning 429 after 6 attempts. Check plan quota, not just rate.');
        const retryAfter = Number(res.headers.get('retry-after'));
        const backoff = retryAfter > 0 ? retryAfter * 1000 : 2000 * (attempt + 1);
        process.stdout.write('  429 rate limit; backing off ' + backoff + 'ms\n');
        await sleep(backoff);
        return braveSearch(creds, query, attempt + 1);
    }
    if (!res.ok) die('Brave search failed (HTTP ' + res.status + ').');
    return res.json();
}

// Verbatim normalization from websearch.js.
function normalize(query, json) {
    const raw = (json.web && json.web.results) || [];
    const results = [];
    for (let i = 0; i < raw.length && i < 10; i++) {
        results.push({
            title: raw[i].title || '',
            url: raw[i].url || '',
            description: (raw[i].description || '').replace(/<[^>]*>/g, ''),
            extra_snippets: (raw[i].extra_snippets || []).slice(0, 3)
                .map(snippet => String(snippet).replace(/<[^>]*>/g, ''))
                .filter(Boolean)
        });
    }
    return { query, results };
}

function responseText(result) {
    if (!result) return '';
    if (typeof result.response === 'string') return result.response;
    if (typeof result.text === 'string') return result.text;
    if (result.choices && result.choices[0] && result.choices[0].message) {
        return result.choices[0].message.content || '';
    }
    return '';
}

async function synthesize(creds, model, effort, messages, budget, retried, rateAttempt) {
    const body = {
        messages: messages,
        stream: false,
        max_completion_tokens: budget || model.maxCompletionTokens(effort),
        parallel_tool_calls: false
    };
    const reasoning = model.reasoning(effort);
    for (const key of Object.keys(reasoning)) {
        body[key] = reasoning[key];
    }
    const url = 'https://api.cloudflare.com/client/v4/accounts/' +
        encodeURIComponent(creds.cloudflareAccountId) + '/ai/run/' + model.id;
    const started = performance.now();
    const res = await fetch(url, {
        method: 'POST',
        headers: {
            'Authorization': 'Bearer ' + creds.cloudflareToken,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
    });
    const text = await res.text();
    const elapsedMs = Math.round(performance.now() - started);
    let json = null;
    try {
        json = JSON.parse(text);
    } catch (e) {
        json = null;
    }
    if (res.status !== 200 || (json && json.success === false)) {
        const detail = json && json.errors && json.errors[0] ? json.errors[0].message : 'HTTP ' + res.status;
        if (res.status === 429 || /rate limiting|rate limit/i.test(detail)) {
            const attempt = rateAttempt || 0;
            if (attempt < 5) {
                const wait = 15000 * Math.pow(2, attempt);
                process.stdout.write('  rate limited; waiting ' + Math.round(wait / 1000) + 's\n');
                await sleep(wait);
                const again = await synthesize(creds, model, effort, messages, budget, retried, attempt + 1);
                again.ms = elapsedMs + again.ms;
                return again;
            }
        }
        return { error: detail, status: res.status, ms: elapsedMs };
    }
    const result = json && Object.prototype.hasOwnProperty.call(json, 'result') ? json.result : json;
    const choice = result && result.choices && result.choices[0];
    const parsed = {
        ms: elapsedMs,
        text: responseText(result),
        usage: (result && result.usage) || null,
        finishReason: choice ? choice.finish_reason : null,
        retried: !!retried
    };
    if (!retried && parsed.finishReason === 'length' && !parsed.text &&
        body.max_completion_tokens < 4096) {
        const doubled = Math.min(body.max_completion_tokens * 2, 4096);
        const again = await synthesize(creds, model, effort, messages, doubled, true, rateAttempt);
        again.ms = elapsedMs + again.ms;
        return again;
    }
    return parsed;
}

function shuffle(items) {
    const out = items.slice();
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = out[i];
        out[i] = out[j];
        out[j] = tmp;
    }
    return out;
}

function percentile(values, p) {
    if (!values.length) return null;
    const sorted = values.slice().sort(function(a, b) { return a - b; });
    const index = Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)));
    return sorted[index];
}

function stats(values) {
    return {
        n: values.length,
        min: values.length ? Math.min.apply(null, values) : null,
        max: values.length ? Math.max.apply(null, values) : null,
        p50: percentile(values, 0.5),
        p95: percentile(values, 0.95),
        mean: values.length ? Math.round(values.reduce(function(a, b) { return a + b; }, 0) / values.length) : null
    };
}

const sleep = function(ms) {
    return new Promise(function(resolve) { setTimeout(resolve, ms); });
};

function effortsToRun() {
    if (args.has('--nothink')) {
        return ['none'];
    }
    const value = argValue('effort', 'low');
    if (value === 'all') {
        return modelRegistry.LEVELS.slice();
    }
    return [modelRegistry.normalizeEffort(value)];
}

function pad(value, width) {
    return String(value).padStart(width);
}

function synthesisPayload(tool, result) {
    if (tool.synthesisData) {
        return tool.synthesisData(result);
    }
    return result.data || result.text || result;
}

function fastMessages(question, payload) {
    return [{
        role: 'system',
        content: SYSTEM_PROMPT
    }, {
        role: 'user',
        content: 'Question: ' + question + '\nTool: websearch\nResult: ' + JSON.stringify(payload)
    }];
}

function historyMessages(previousQuestion, previousAnswer, question, payload) {
    return [{
        role: 'system',
        content: SYSTEM_PROMPT
    }, {
        role: 'user',
        content: previousQuestion
    }, {
        role: 'assistant',
        content: previousAnswer
    }, {
        role: 'user',
        content: 'Question: ' + question + '\nTool: websearch\nResult: ' + JSON.stringify(payload)
    }];
}

async function cachedSearch(creds, cache, key, query) {
    let raw = cache[key];
    if (!raw) {
        raw = await braveSearch(creds, query);
        cache[key] = raw;
        writeCache(cache);
    }
    return normalize(query, raw);
}

async function loadPairEvidence(creds, cache) {
    const out = [];
    for (const pair of PAIRS) {
        out.push({
            pair: pair,
            data1: await cachedSearch(creds, cache, pair.id + 'a', pair.search1),
            data2: await cachedSearch(creds, cache, pair.id + 'b', pair.search2)
        });
    }
    return out;
}

function shapeStats(runs) {
    const prompt = [];
    const completion = [];
    const ms = [];
    let empty = 0;
    let truncated = 0;
    const usageValue = function(run, key) {
        if (run.usage && typeof run.usage[key] === 'number') return run.usage[key];
        if (typeof run[key] === 'number') return run[key];
        return null;
    };
    for (const run of runs) {
        const promptTokens = usageValue(run, 'prompt_tokens') !== null
            ? usageValue(run, 'prompt_tokens') : run.promptTokens;
        const completionTokens = usageValue(run, 'completion_tokens') !== null
            ? usageValue(run, 'completion_tokens') : run.completionTokens;
        if (typeof promptTokens === 'number') prompt.push(promptTokens);
        if (typeof completionTokens === 'number') completion.push(completionTokens);
        if (typeof run.ms === 'number') ms.push(run.ms);
        if (!String(run.text || '').trim()) empty++;
        if (run.finishReason === 'length') truncated++;
    }
    return {
        n: runs.length,
        prompt: stats(prompt),
        completion: stats(completion),
        latency: stats(ms),
        empty: empty,
        truncated: truncated
    };
}

async function runPairs(creds, model, effort, evidence) {
    const modelSlug = model.id.replace(/[^a-zA-Z0-9._-]+/g, '_');
    const runTag = '-pairs-' + modelSlug + '-' + effort;
    const REPORT_PATH = path.join(OUT_DIR, 'eval-report' + runTag + '.json');
    const BLIND_PATH = path.join(OUT_DIR, 'eval-blind' + runTag + '.md');
    const KEY_PATH = path.join(OUT_DIR, 'eval-blind' + runTag + '.key.json');

    const report = {
        meta: {
            generatedAt: new Date().toISOString(),
            model: model.id,
            effort: effort,
            maxCompletionTokens: model.maxCompletionTokens(effort),
            reasoning: model.reasoning(effort),
            pairs: PAIRS.length,
            mode: 'pairs'
        },
        perPair: [],
        errors: []
    };

    process.stdout.write('\n=== follow-up pairs  model=' + model.id +
        '  effort=' + effort + '  budget=' + model.maxCompletionTokens(effort) + ' ===\n');

    process.stdout.write('Warm-up (discarded)...\n');
    const warm = evidence[0];
    const warmResult = await synthesize(creds, model, effort,
        fastMessages(warm.pair.q1, synthesisPayload(websearch, { data: warm.data1 })));
    if (warmResult.error) report.errors.push({ phase: 'warmup', error: warmResult.error });

    for (const entry of evidence) {
        const pair = entry.pair;
        const payload1 = synthesisPayload(websearch, { data: entry.data1 });
        const payload2 = synthesisPayload(websearch, { data: entry.data2 });

        const turn1 = await synthesize(creds, model, effort, fastMessages(pair.q1, payload1));
        if (turn1.error) report.errors.push({ phase: 'turn1', pair: pair.id, error: turn1.error });
        await sleep(1500);

        const fast = await synthesize(creds, model, effort, fastMessages(pair.q2, payload2));
        if (fast.error) report.errors.push({ phase: 'fast', pair: pair.id, error: fast.error });
        await sleep(1500);

        const previous = String(turn1.text || '').trim() || '(no answer)';
        const history = await synthesize(creds, model, effort,
            historyMessages(pair.q1, previous, pair.q2, payload2));
        if (history.error) report.errors.push({ phase: 'history', pair: pair.id, error: history.error });
        await sleep(1500);

        report.perPair.push({
            id: pair.id,
            q1: pair.q1,
            q2: pair.q2,
            search2: pair.search2,
            expect: pair.expect,
            turn1: turn1,
            fast: fast,
            history: history
        });
        process.stdout.write('  ' + pair.id + ' done\n');
    }

    report.shapes = {
        fast: shapeStats(report.perPair.map(p => p.fast)),
        history: shapeStats(report.perPair.map(p => p.history))
    };

    writeJsonReport(REPORT_PATH, report);

    const blind = [];
    const key = {};
    let counter = 1;
    for (const entry of report.perPair) {
        const picks = [
            { shape: 'fast', text: entry.fast.text || '' },
            { shape: 'history', text: entry.history.text || '' }
        ];
        for (const pick of shuffle(picks)) {
            const label = 'R' + String(counter++).padStart(2, '0');
            blind.push('### ' + label + '  (' + entry.id + ': ' + entry.q2 + ')\n\n' + pick.text + '\n');
            key[label] = { id: entry.id, shape: pick.shape };
        }
    }
    writeTextReport(BLIND_PATH, '# Blind follow-up packet\n\nTurn 1 is the same for both shapes. ' +
        'Score whether the answer correctly combines the new result with turn 1.\n\n' + blind.join('\n'));
    writeJsonReport(KEY_PATH, key);

    process.stdout.write('Report: ' + REPORT_PATH + '\nBlind: ' + BLIND_PATH + '\nKey: ' + KEY_PATH + '\n');
    return { effort: effort, shapes: report.shapes, errors: report.errors.length };
}

async function main() {
    const loaded = loadCredentials(argValue('config', null));
    const creds = loaded.creds;
    ensureOutDir();
    const model = modelRegistry.find(MODEL_ID || creds.model) || modelRegistry.defaultFor(!!creds.paid);
    const efforts = effortsToRun();
    const cache = REFRESH ? {} : readCache();

    process.stdout.write('Credentials: ' + loaded.source + '\n');
    process.stdout.write('Model: ' + model.id + '\n');
    process.stdout.write('Efforts: ' + efforts.join(', ') + '\n');
    process.stdout.write('Fetching Brave evidence for ' + PAIRS.length + ' pairs...\n');

    const evidence = await loadPairEvidence(creds, cache);
    if (DRY) {
        for (const entry of evidence) {
            process.stdout.write('  ' + entry.pair.id +
                '  turn1 hits=' + entry.data1.results.length +
                '  turn2 hits=' + entry.data2.results.length +
                '  search2="' + entry.pair.search2 + '"\n');
        }
        process.stdout.write('\n--dry: stopping before Cloudflare calls. Brave key is valid.\n');
        return;
    }

    const results = [];
    for (const effort of efforts) {
        results.push(await runPairs(creds, model, effort, evidence));
    }

    process.stdout.write('\n=== Shape comparison ===\n');
    for (const result of results) {
        for (const shape of ['fast', 'history']) {
            const s = result.shapes[shape];
            process.stdout.write(result.effort + '/' + shape.padEnd(8) +
                ' prompt p50=' + pad(s.prompt.p50, 5) +
                '  out mean=' + pad(s.completion.mean, 4) +
                '  ms p50=' + pad(s.latency.p50, 5) +
                '  empty=' + s.empty + '/' + s.n +
                '  trunc=' + s.truncated + '/' + s.n + '\n');
        }
    }
    const failures = results.reduce(function(sum, r) { return sum + r.errors; }, 0);
    if (failures) process.stdout.write('errors: ' + failures + ' (see report)\n');
}

main().catch(function(err) {
    die(err && err.stack ? err.stack : String(err));
});
