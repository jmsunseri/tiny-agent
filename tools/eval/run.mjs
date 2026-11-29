#!/usr/bin/env node
/**
 * Tiny Agent synthesis A/B harness.
 *
 * Measures the cost and quality delta of trimming the synthesis payload
 * from  A = {query, results:[{title,url,description}]}
 * to    B = {results:[{title,description}]}
 *
 * Mirrors production exactly:
 *   - Brave request shape from src/pkjs/agent/tools/websearch.js
 *   - message shape from engine.js synthesisMessages()
 *   - request body from cloudflare.js chat()
 *
 * Usage:
 *   node tools/eval/run.mjs --dry          # Brave only: validate key, size both payloads
 *   node tools/eval/run.mjs                # production effort (none) x all questions
 *   node tools/eval/run.mjs --effort=low   # a single reasoning level
 *   node tools/eval/run.mjs --model=@cf/zai-org/glm-5.3 --effort=all
 *   node tools/eval/run.mjs --questions=q01,q08 --repeats=3
 *   node tools/eval/run.mjs --refresh      # refetch Brave instead of using cache
 *
 * --model and --effort read the app's own registry (src/pkjs/agent/models.js),
 * so the request body, reasoning controls and completion budget are the same
 * ones the app would send. Synthesis always runs at effort "none" in
 * production, so that is the default; "--effort=all" runs none, low and high
 * and prints a comparison table. Reports are suffixed with model, effort,
 * question count and repeats so sweeps do not overwrite each other.
 *
 * Credentials are never stored in the repo. See tools/eval/README.md for the
 * accepted locations and environment variables.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { QUESTIONS, PAIRS } from './cases.mjs';
import { loadCredentials, ensureOutDir, OUT_DIR, die } from './config.mjs';

const CACHE_PATH = path.join(OUT_DIR, 'brave-cache.json');

function localTime(date) {
    const pad = value => value < 10 ? '0' + value : '' + value;
    const offset = -date.getTimezoneOffset();
    const sign = offset >= 0 ? '+' : '-';
    const absolute = Math.abs(offset);
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
        'T' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds()) +
        sign + pad(Math.floor(absolute / 60)) + ':' + pad(absolute % 60);
}

const SYSTEM_PROMPT =
    'You answer a question using the tool result provided. ' +
    'Use the previous exchange only when the current question clearly refers back to it. ' +
    'If the current question starts a new topic, ignore the previous exchange completely, ' +
    'including any earlier request to save or remember something. ' +
    'Do not offer to save a note unless the current question asks for one. ' +
    'Be brief: at most 50 words, no markdown. ' +
    'Do not mention JSON or tool names. If the result contains a clear value, lead with it. ' +
    'Answer in the same language as the question. ' +
    'Current local time: ' + localTime(new Date()) + '. User location: unavailable.';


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

// Load the app's own registry and tool projection so the harness cannot
// drift from production.
const harnessRequire = createRequire(import.meta.url);
const modelRegistry = harnessRequire('../../src/pkjs/agent/models.js');
const websearchModule = harnessRequire('../../src/pkjs/agent/tools/websearch.js');
const websearch = websearchModule.websearch;

// --model=<id> and --effort=none|low|high pick the same policy the app uses.
// --nothink is kept as an alias for --effort=none.
const MODEL_ID = argValue('model', null);
const EFFORT = args.has('--nothink') ? 'none' : argValue('effort', null);
// Default is every question, run once per variant. Pass --questions=<ids> or
// --repeats=<n> to trade coverage for stability.
const MODE = argValue('mode', 'payload');

const ONLY = argValue('questions', 'all');
const REPEATS_ARG = argValue('repeats', null);
// Report paths are built in main() once the model, effort and repeat count
// are resolved, so they always name the run they came from.

const QUESTION_SET = ONLY === 'all' ? QUESTIONS : QUESTIONS.filter(function(q) {
    return ONLY.split(',').indexOf(q.id) !== -1;
});
if (ONLY !== 'all') {
    var knownIds = QUESTIONS.map(function(q) { return q.id; });
    ONLY.split(',').forEach(function(id) {
        if (id && knownIds.indexOf(id) === -1) die('unknown question id "' + id + '"');
    });
    if (!QUESTION_SET.length) die('no questions selected');
}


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

// Brave's free plan allows 1 request/second, so serialise calls globally.
const BRAVE_MIN_GAP_MS = 1200;
let lastBraveAt = 0;

async function braveSearch(creds, query, attempt) {
    attempt = attempt || 0;
    const wait = lastBraveAt + BRAVE_MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastBraveAt = Date.now();

    const url = 'https://api.search.brave.com/res/v1/web/search?q=' +
        encodeURIComponent(query) + '&count=5&text_decorations=false&result_filter=web&extra_snippets=true';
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

// Verbatim normalization from websearch.js:43-51.
function normalize(query, json) {
    const raw = (json.web && json.web.results) || [];
    const results = [];
    for (let i = 0; i < raw.length && i < 5; i++) {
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

function payloadA(data) {
    return { query: data.query, results: data.results };
}

function payloadB(data) {
    return {
        results: data.results.map(function(r) {
            const text = [r.description].concat(r.extra_snippets || []).filter(Boolean).join(' ');
            return {
                title: r.title,
                description: text.length > 600 ? text.substring(0, 597) + '...' : text
            };
        })
    };
}

function synthesisMessages(question, payload) {
    return [{
        role: 'system',
        content: SYSTEM_PROMPT
    }, {
        role: 'user',
        content: 'Question: ' + question + '\nTool: websearch\nResult: ' + JSON.stringify(payload)
    }];
}

// Verbatim from cloudflare.js chat()/responseText().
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
        // Workers AI caps inference requests per minute. Without a real
        // backoff, one trip makes every later call fail in milliseconds and
        // silently truncates the sample.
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
    // Mirror cloudflare.js: one retry with a doubled ceiling when reasoning
    // consumed the whole budget and no answer came back.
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

function charSize(payload) {
    return JSON.stringify(payload).length;
}

function estimateTokens(chars) {
    // Rough English/JSON heuristic only. Live runs replace this with usage.prompt_tokens.
    return Math.round(chars / 4);
}

const sleep = function(ms) {
    return new Promise(function(resolve) { setTimeout(resolve, ms); });
};

function effortsToRun() {
    if (args.has('--nothink')) {
        return ['none'];
    }
    // engine.synthesize() always calls the chat model with effort "none".
    // Run only that level unless the caller explicitly asks for a sweep.
    const value = argValue('effort', 'none');
    if (value === 'all') {
        return modelRegistry.LEVELS.slice();
    }
    return [modelRegistry.normalizeEffort(value)];
}

function pad(value, width) {
    return String(value).padStart(width);
}

async function runLevel(context, effort) {
    const creds = context.creds;
    const model = context.model;
    const evidence = context.evidence;
    const sizeRows = context.sizeRows;
    const systemChars = context.systemChars;

    const runTag = '-' + model.id.split('/').pop() + '-' + effort +
        '-q' + QUESTION_SET.length + 'r' + creds.repeats;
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
            repeats: creds.repeats,
            questions: QUESTION_SET.length,
            systemPromptChars: systemChars
        },
        payloadSize: {
            aChars: context.totalA,
            bChars: context.totalB,
            savedPctOfResultJson: context.totalA
                ? Math.round(100 * (context.totalA - context.totalB) / context.totalA)
                : 0,
            perQuestion: sizeRows
        },
        perQuestion: [],
        errors: []
    };

    process.stdout.write('\n=== effort ' + effort +
        '  budget=' + model.maxCompletionTokens(effort) +
        '  reasoning=' + JSON.stringify(model.reasoning(effort)) + ' ===\n');

    // Discard one call per variant so a cold start cannot pollute the sample.
    process.stdout.write('Warm-up (discarded)...\n');
    const warm = evidence[0];
    for (const variant of ['A', 'B']) {
        const payload = variant === 'A' ? payloadA(warm.data) : payloadB(warm.data);
        const res = await synthesize(creds, model, effort, synthesisMessages(warm.q.text, payload));
        if (res.error) report.errors.push({ phase: 'warmup', variant: variant, error: res.error });
        await sleep(1500);
    }

    const totalCalls = QUESTION_SET.length * 2 * creds.repeats;
    process.stdout.write('Running ' + totalCalls + ' measured synthesis calls...\n');

    for (const entry of evidence) {
        const record = { id: entry.q.id, question: entry.q.text, probe: entry.q.probe, A: [], B: [] };
        for (let r = 0; r < creds.repeats; r++) {
            // Randomize order so drift or rate-limit effects cannot favour one variant.
            for (const variant of shuffle(['A', 'B'])) {
                const payload = variant === 'A' ? payloadA(entry.data) : payloadB(entry.data);
                const messages = synthesisMessages(entry.q.text, payload);
                const res = await synthesize(creds, model, effort, messages);
                if (res.error) {
                    report.errors.push({ phase: 'measure', id: entry.q.id, repeat: r, variant: variant, error: res.error });
                } else {
                    record[variant].push({
                        repeat: r,
                        text: res.text,
                        ms: res.ms,
                        finishReason: res.finishReason,
                        retried: res.retried,
                        promptTokens: res.usage && res.usage.prompt_tokens,
                        completionTokens: res.usage && res.usage.completion_tokens,
                        payloadChars: charSize(payload)
                    });
                }
                await sleep(1500);
            }
        }
        report.perQuestion.push(record);
        process.stdout.write('  ' + entry.q.id + ' done\n');
    }

    const latency = {};
    const promptTokens = {};
    const completionTokens = {};
    const empty = {};
    const truncated = {};
    const counts = {};
    for (const variant of ['A', 'B']) {
        const ms = [];
        const pt = [];
        const ct = [];
        let emptyCount = 0;
        let truncatedCount = 0;
        let n = 0;
        for (const rec of report.perQuestion) {
            for (const run of rec[variant]) {
                n++;
                if (typeof run.ms === 'number') ms.push(run.ms);
                if (typeof run.promptTokens === 'number') pt.push(run.promptTokens);
                if (typeof run.completionTokens === 'number') ct.push(run.completionTokens);
                if (!String(run.text || '').trim()) emptyCount++;
                if (run.finishReason === 'length') truncatedCount++;
            }
        }
        latency[variant] = stats(ms);
        promptTokens[variant] = stats(pt);
        completionTokens[variant] = stats(ct);
        empty[variant] = emptyCount;
        truncated[variant] = truncatedCount;
        counts[variant] = n;
    }

    report.latencyMs = latency;
    report.promptTokens = promptTokens;
    report.completionTokens = completionTokens;

    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));

    // Blind packet: one representative output per question per variant, shuffled.
    const blind = [];
    const key = {};
    let counter = 1;
    for (const rec of report.perQuestion) {
        const picks = [];
        for (const variant of ['A', 'B']) {
            const run = rec[variant][0];
            if (run) picks.push({ variant: variant, text: run.text });
        }
        for (const pick of shuffle(picks)) {
            const label = 'R' + String(counter++).padStart(2, '0');
            blind.push('### ' + label + '  (' + rec.id + ': ' + rec.question + ')\n\n' + pick.text + '\n');
            key[label] = { id: rec.id, variant: pick.variant };
        }
    }
    fs.writeFileSync(BLIND_PATH, '# Blind grading packet: ' + effort + ' effort\n\nScore correct / partial / wrong, and note whether the answer sentence is present.\n\n' + blind.join('\n'));
    fs.writeFileSync(KEY_PATH, JSON.stringify(key, null, 2));

    process.stdout.write('Report: ' + REPORT_PATH + '\nBlind: ' + BLIND_PATH + '\nKey: ' + KEY_PATH + '\n');

    return {
        effort: effort,
        budget: model.maxCompletionTokens(effort),
        promptTokens: promptTokens,
        completionTokens: completionTokens,
        latency: latency,
        empty: empty,
        truncated: truncated,
        counts: counts,
        errors: report.errors.length
    };
}

function printComparison(results) {
    process.stdout.write('\n=== Effort comparison ===\n');
    process.stdout.write('effort  budget   tokA   tokB  tok-saved    msA     msB   emptyA emptyB  truncA truncB\n');
    for (const r of results) {
        const aTok = r.promptTokens.A.p50;
        const bTok = r.promptTokens.B.p50;
        const saved = aTok && bTok ? Math.round(100 * (aTok - bTok) / aTok) + '%' : 'n/a';
        process.stdout.write(
            pad(r.effort, 7) +
            pad(r.budget, 7) +
            pad(aTok, 6) +
            pad(bTok, 7) +
            pad(saved, 11) +
            pad(r.latency.A.p50, 7) +
            pad(r.latency.B.p50, 8) +
            pad(r.empty.A + '/' + r.counts.A, 8) +
            pad(r.empty.B + '/' + r.counts.B, 7) +
            pad(r.truncated.A + '/' + r.counts.A, 8) +
            pad(r.truncated.B + '/' + r.counts.B, 7) + '\n');
    }
    const failures = results.reduce(function(sum, r) { return sum + r.errors; }, 0);
    if (failures) {
        process.stdout.write('errors: ' + failures + ' (see per-level reports)\n');
    }
    process.stdout.write('\nLatency columns are p50 with one sample per question per variant; treat them as indicative only.\n');
    process.stdout.write('Prompt-token columns come from usage.prompt_tokens and are exact per request.\n');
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

// Candidate fix: the same synthesis prompt, but with the previous exchange in
// front, the way the chat branch already supplies history.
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
    const runTag = '-pairs-' + model.id.split('/').pop() + '-' + effort + '-n' + PAIRS.length;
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

    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));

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
    fs.writeFileSync(BLIND_PATH, '# Blind follow-up packet\n\nTurn 1 is the same for both shapes. ' +
        'Score whether the answer correctly combines the new result with turn 1.\n\n' + blind.join('\n'));
    fs.writeFileSync(KEY_PATH, JSON.stringify(key, null, 2));

    process.stdout.write('Report: ' + REPORT_PATH + '\nBlind: ' + BLIND_PATH + '\nKey: ' + KEY_PATH + '\n');
    return { effort: effort, shapes: report.shapes, errors: report.errors.length };
}

async function main() {
    const loaded = loadCredentials(argValue('config', null));
    const creds = loaded.creds;
    ensureOutDir();
    const model = modelRegistry.find(MODEL_ID || creds.model) || modelRegistry.defaultFor(!!creds.paid);
    if (REPEATS_ARG) {
        creds.repeats = Math.max(1, Number(REPEATS_ARG) || creds.repeats);
    }
    const efforts = effortsToRun();
    const cache = REFRESH ? {} : readCache();
    const evidence = [];

    process.stdout.write('Credentials: ' + loaded.source + '\n');
    process.stdout.write('Model: ' + model.id + '\n');
    process.stdout.write('Efforts: ' + efforts.join(', ') + '\n');
    if (MODE !== 'pairs') {
        process.stdout.write('Questions: ' + QUESTION_SET.length + ' (' +
            QUESTION_SET.map(function(q) { return q.id; }).join(', ') + ')' +
            '  repeats: ' + creds.repeats + '\n');
    }

    if (MODE === 'pairs') {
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
        return;
    }

    process.stdout.write('Fetching Brave evidence (cached where possible)...\n');
    for (const q of QUESTION_SET) {
        let raw = cache[q.id];
        if (!raw) {
            const query = websearchModule.queryFor({ query: q.text }, { prompt: q.text });
            raw = await braveSearch(creds, query);
            cache[q.id] = raw;
            writeCache(cache);
        }
        const data = normalize(q.text, raw);
        evidence.push({ q: q, data: data });
    }

    const sizeRows = evidence.map(function(entry) {
        const a = payloadA(entry.data);
        const b = payloadB(entry.data);
        return {
            id: entry.q.id,
            results: entry.data.results.length,
            aChars: charSize(a),
            bChars: charSize(b),
            aTokensEst: estimateTokens(charSize(a)),
            bTokensEst: estimateTokens(charSize(b))
        };
    });

    const totalA = sizeRows.reduce(function(sum, r) { return sum + r.aChars; }, 0);
    const totalB = sizeRows.reduce(function(sum, r) { return sum + r.bChars; }, 0);
    const systemChars = SYSTEM_PROMPT.length;

    process.stdout.write('\nPayload size (result JSON only, before system prompt):\n');
    process.stdout.write('  id   n  A.chars  B.chars  saved\n');
    for (const r of sizeRows) {
        const saved = r.aChars ? Math.round(100 * (r.aChars - r.bChars) / r.aChars) : 0;
        process.stdout.write('  ' + r.id + '  ' + r.results + '  ' + String(r.aChars).padStart(7) +
            '  ' + String(r.bChars).padStart(7) + '  ' + String(saved).padStart(4) + '%\n');
    }
    process.stdout.write('\n  totals: A=' + totalA + ' chars, B=' + totalB + ' chars, saved=' +
        (totalA ? Math.round(100 * (totalA - totalB) / totalA) : 0) + '% of result JSON\n');

    if (DRY) {
        process.stdout.write('\n--dry: stopping before Cloudflare calls. Brave key is valid.\n');
        return;
    }

    const context = {
        creds: creds,
        model: model,
        evidence: evidence,
        sizeRows: sizeRows,
        totalA: totalA,
        totalB: totalB,
        systemChars: systemChars
    };

    const results = [];
    for (const effort of efforts) {
        results.push(await runLevel(context, effort));
    }
    printComparison(results);
}

main().catch(function(err) {
    die(err && err.stack ? err.stack : String(err));
});
