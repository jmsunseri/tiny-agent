/**
 * Frozen inputs for the bench.
 *
 * The bench compares models, so every model must see the same search results,
 * pages and forecasts. This layer sits at the HTTP boundary: it records every
 * request the app makes that is not a model call, and in replay mode answers
 * those requests from the recording instead of the network. Nothing in the
 * runners changes; a fixture is exactly what the app asked for and got.
 *
 *   live     (default)  the network answers; responses are kept in memory so
 *                       a run can be compared with the frozen fixture
 *   record   env TINY_AGENT_EVAL_RECORD=<path>   live, and finishEval writes
 *                       the fixture when the run ends
 *   replay   env TINY_AGENT_EVAL_FIXTURE=<path>  the fixture answers; a
 *                       request it does not hold is a miss, reported and
 *                       answered 503 so the case fails visibly
 *
 * Model calls (api.cloudflare.com) are never recorded or replayed: they are
 * what the bench is measuring.
 */

import fs from 'node:fs';
import crypto from 'node:crypto';

const MODEL_HOST = 'api.cloudflare.com';
const MAX_RESPONSE_BYTES = 512 * 1024;

let installed = false;
let baseFetch = null;
let fixture = null;        // replay: key -> entry
let fixtureMeta = null;    // replay: { path, hash, createdAt, eval }
let activeCase = null;
let recorded = [];         // this run: { key, method, url, status, text, caseId }
let misses = [];

function isModelCall(url) {
    return String(url).indexOf(MODEL_HOST) !== -1;
}

function bodyHash(body) {
    if (body === undefined || body === null || body === '') return '';
    const text = typeof body === 'string' ? body : String(body);
    return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export function requestKey(method, url, body) {
    const hash = bodyHash(body);
    return String(method || 'GET').toUpperCase() + ' ' + url + (hash ? ' ' + hash : '');
}

export function fixtureHash(entries) {
    const digest = crypto.createHash('sha256');
    for (const entry of entries) {
        digest.update(entry.key + '\n' + entry.status + '\n' + entry.text + '\n');
    }
    return digest.digest('hex').slice(0, 12);
}

export function loadFixture(file) {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const map = new Map();
    for (const entry of data.entries || []) map.set(entry.key, entry);
    return {
        map,
        meta: { path: file, hash: data.hash || null, createdAt: data.createdAt || null, eval: data.eval || null },
    };
}

// Wrap globalThis.fetch once. Safe to call from every runner: the first call
// installs, later calls only reset the per-run state.
export function installFreeze() {
    if (!installed) {
        baseFetch = globalThis.fetch;
        if (typeof baseFetch !== 'function') return;
        installed = true;
        globalThis.fetch = async function (input, init) {
            const url = typeof input === 'string' ? input : input.url;
            const method = (init && init.method) || (typeof input === 'object' && input.method) || 'GET';
            const body = init ? init.body : (typeof input === 'object' ? input.body : undefined);
            if (isModelCall(url)) return baseFetch(input, init);

            const key = requestKey(method, url, body);
            if (fixture) {
                const entry = fixture.get(key);
                if (entry) {
                    return new Response(entry.text, {
                        status: entry.status,
                        headers: entry.headers || { 'content-type': 'application/json' },
                    });
                }
                misses.push({ caseId: activeCase, method: String(method).toUpperCase(), url });
                return new Response('frozen fixture has no entry for this request', {
                    status: 503,
                    headers: { 'content-type': 'text/plain' },
                });
            }

            const response = await baseFetch(input, init);
            const text = await response.clone().text();
            recorded.push({
                key,
                method: String(method).toUpperCase(),
                url,
                status: response.status,
                text: text.length > MAX_RESPONSE_BYTES ? text.slice(0, MAX_RESPONSE_BYTES) + '\n[truncated]' : text,
                caseId: activeCase,
            });
            return response;
        };
    }
    const replayPath = process.env.TINY_AGENT_EVAL_FIXTURE || '';
    if (replayPath) {
        const loaded = loadFixture(replayPath);
        fixture = loaded.map;
        fixtureMeta = loaded.meta;
    } else {
        fixture = null;
        fixtureMeta = null;
    }
    recorded = [];
    misses = [];
    activeCase = null;
}

export function beginCase(id) {
    activeCase = id;
}

export function endCase() {
    activeCase = null;
}

export function replaying() {
    return fixture !== null;
}

export function fixtureInfo() {
    return fixtureMeta;
}

export function takeMisses() {
    return misses.slice();
}

// Responses this run received from the network, keyed by request.
export function takeRecorded() {
    return recorded.slice();
}

// A fixture built from what this run recorded: one entry per distinct request.
export function buildFixture(evalId, extra = {}) {
    const seen = new Map();
    for (const entry of recorded) {
        if (!seen.has(entry.key)) seen.set(entry.key, entry);
    }
    const entries = Array.from(seen.values()).map(entry => ({
        key: entry.key,
        method: entry.method,
        url: entry.url,
        status: entry.status,
        headers: { 'content-type': guessType(entry.text) },
        text: entry.text,
    }));
    entries.sort((a, b) => (a.key < b.key ? -1 : 1));
    return Object.assign({
        eval: evalId,
        createdAt: new Date().toISOString(),
        hash: fixtureHash(entries),
        entries,
    }, extra);
}

function guessType(text) {
    const head = String(text).slice(0, 200).trim();
    if (head.startsWith('{') || head.startsWith('[')) return 'application/json';
    if (head.startsWith('<')) return 'text/html';
    return 'text/plain';
}

// How this run's live responses differ from the frozen fixture, per case.
// A missing entry or a different body are both notes, never failures.
export function driftAgainst(fixtureFile) {
    if (!fs.existsSync(fixtureFile) || replaying()) return {};
    let frozen;
    try {
        frozen = loadFixture(fixtureFile).map;
    } catch (error) {
        return {};
    }
    const drift = {};
    for (const entry of recorded) {
        const held = frozen.get(entry.key);
        let note = null;
        if (!held) note = 'not in the frozen fixture';
        else if (held.text !== entry.text) note = 'live response differs from the frozen fixture';
        if (!note) continue;
        const id = entry.caseId || '';
        if (!drift[id]) drift[id] = [];
        if (drift[id].indexOf(note) === -1) drift[id].push(note);
    }
    return drift;
}
