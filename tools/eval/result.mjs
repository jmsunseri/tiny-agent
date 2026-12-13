/**
 * The eval result format.
 *
 * One file per eval, written whole by a full run of that eval:
 * docs/eval/results/<eval>.json. The dashboard, the bench page and any agent
 * read those files directly; nothing is rebuilt from them.
 *
 * A runner builds one CaseRecord per case (checks, chain steps, an optional
 * error) and hands the list to finishEval(), which stamps the envelope
 * (command, timings, git state, models), strips machine-specific strings,
 * prints the one-line-per-case summary and writes the file atomically. A run
 * with --only prints the summary and writes nothing: a partial result must
 * never replace a whole file.
 *
 * Verdicts: pass, fail, error, uncertain, excluded. "Not a confident pass" is
 * the whole failure set. Causes name the earliest stage that went wrong:
 * transport, routing, extraction, state, app, output.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { REPO_ROOT } from './config.mjs';
import * as freeze from './freeze.mjs';

export const EVAL_DIR = path.join(REPO_ROOT, 'docs', 'eval');
export const RESULTS_DIR = path.join(EVAL_DIR, 'results');

export const VERDICTS = ['pass', 'fail', 'error', 'uncertain', 'excluded'];

// Earliest failing stage wins, so a case that mis-routed and then produced the
// wrong reply is a routing failure, not an output one.
export const CAUSES = ['transport', 'routing', 'extraction', 'state', 'app', 'output'];

// A judged answer the judge is less sure of than this is "uncertain".
export const UNCERTAIN_BELOW = 0.85;

// Decision-model ids. They mirror src/pkjs/agent/cloudflare.js; a test keeps
// the two in step.
export const CLEF_MODEL = '@cf/cloudflare/clef-2';
export const CLAIRIC_MODEL = '@cf/cloudflare/clairic';
// Free-form answers are graded by Clef against the case rubric.
export const JUDGE_MODEL = CLEF_MODEL;

// A chain step over this size is reported so the runner that produced it can
// trim the fixture it came from.
export const LARGE_STEP_BYTES = 100 * 1024;
export const LARGE_FILE_BYTES = 1024 * 1024;

// Which stage an expectation belongs to. A runner can pass its own cause for a
// check this table does not know.
const CHECK_CAUSES = {
    // which tool or route the turn took
    expectTool: 'routing',
    expectNotTool: 'routing',
    forbidTool: 'routing',
    requireTools: 'routing',
    expectKind: 'routing',
    expectReplyKind: 'routing',
    expectProvider: 'routing',
    expectCalls: 'routing',
    expectNoCalls: 'routing',
    expectClefCalls: 'routing',
    expectClairicCalls: 'routing',
    expectNoSend: 'routing',
    expectRefusal: 'routing',
    // what the extractor pulled out of the turn
    expectMode: 'extraction',
    expectIndex: 'extraction',
    expectClock: 'extraction',
    expectMinute: 'extraction',
    expectDuration: 'extraction',
    expectDestination: 'extraction',
    expectTravel: 'extraction',
    expectRecipient: 'extraction',
    expectTextContains: 'extraction',
    expectTextExcludes: 'extraction',
    expectConnection: 'extraction',
    expectSendTextContains: 'extraction',
    expectContactName: 'extraction',
    expectArgs: 'extraction',
    expectAction: 'extraction',
    expectUnit: 'extraction',
    expectType: 'extraction',
    expectItems: 'extraction',
    expectWindow: 'extraction',
    expectFocus: 'extraction',
    expectOrder: 'extraction',
    expectAbsent: 'extraction',
    expectContains: 'extraction',
    expectFrom: 'extraction',
    expectTo: 'extraction',
    expectResult: 'extraction',
    // what the app's own state and fixtures supplied
    expectCatalogContains: 'state',
    expectDeviceCountAtLeast: 'state',
    expectCalendarCalls: 'state',
    expectErrorCode: 'state',
    expectState: 'state',
    // what the wearer finally sees
    expectReplyContains: 'output',
    expectNoTomorrow: 'output',
    expectAttribution: 'output',
    expectErrorContains: 'output',
    rubric: 'output',
};

export function resultPath(evalId, dir = RESULTS_DIR) {
    return path.join(dir, evalId + '.json');
}

// ---------------------------------------------------------------------------
// Case identity
// ---------------------------------------------------------------------------

// Deterministic JSON: object keys sorted, arrays in order, dates as ISO. Two
// equal case definitions always hash the same, on any machine.
export function canonical(value) {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value === undefined ? null : value);
    }
    if (value instanceof Date) {
        return JSON.stringify(value.toISOString());
    }
    if (Array.isArray(value)) {
        return '[' + value.map(canonical).join(',') + ']';
    }
    const keys = Object.keys(value).filter(key => value[key] !== undefined && typeof value[key] !== 'function');
    keys.sort();
    return '{' + keys.map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

// The content hash of a case definition: prompt, expectations, rubric. A
// result records the hash it ran against, so a later definition change is
// visible as a stale result.
export function caseHash(item) {
    return crypto.createHash('sha256').update(canonical(item)).digest('hex').slice(0, 8);
}

// The prompt a case sends, as a string or an array of turns.
export function promptOf(item) {
    if (!item) return '';
    if (typeof item.prompt === 'string') return item.prompt;
    if (Array.isArray(item.turns)) return item.turns.slice();
    if (typeof item.text === 'string') return item.text;
    if (typeof item.q1 === 'string') return [item.q1, item.q2].filter(Boolean);
    return '';
}

function quotePrompt(prompt) {
    if (Array.isArray(prompt)) {
        return prompt.map(turn => '“' + turn + '”').join(' → ');
    }
    return prompt ? '“' + prompt + '”' : '';
}

// A human title: the prompt, plus the short expectation text when the case
// carries one. Long rubrics stay out of the title; they are the `expected`
// side of the judge check.
export function titleFor(item, prompt) {
    if (item && typeof item.title === 'string' && item.title) return item.title;
    const text = quotePrompt(prompt === undefined ? promptOf(item) : prompt);
    const expect = item && typeof item.expect === 'string' ? item.expect : '';
    if (text && expect && expect.length <= 90) return text + ' → ' + expect;
    return text || (item && item.id) || '';
}

// ---------------------------------------------------------------------------
// Git provenance
// ---------------------------------------------------------------------------

const INPUT_PREFIXES = ['src/', 'tools/', 'package.json', 'package-lock.json'];

// HEAD, plus whether the code an eval runs against differed from it. Only
// changes under src/ and tools/ (and the package manifests) count: result
// files and stray untracked files elsewhere do not change what the eval ran.
export function gitState() {
    const state = { commit: null, dirty: false, changedFiles: [] };
    const git = args => execFileSync('git', args, {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
        state.commit = git(['rev-parse', '--short=7', 'HEAD']).trim() || null;
        const lines = git(['status', '--porcelain']).split('\n').filter(line => line.length > 3);
        state.changedFiles = lines
            .map(line => line.slice(3).trim())
            .filter(file => INPUT_PREFIXES.some(prefix => file === prefix || file.startsWith(prefix)));
        state.dirty = state.changedFiles.length > 0;
    } catch (error) {
        // Not a git checkout, or git is unavailable: leave the state unknown.
    }
    return state;
}

// Commits made after an ISO time. Counting by time rather than by ancestry
// keeps a result produced on a dirty tree, before its commit, honest.
export function commitsSince(iso) {
    try {
        const out = execFileSync('git', ['rev-list', '--count', '--since=' + iso, 'HEAD'], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        });
        return Number(out.trim());
    } catch (error) {
        return null;
    }
}

// ---------------------------------------------------------------------------
// Stripping machine-specific strings
// ---------------------------------------------------------------------------

function scrubHomeUsers(text) {
    for (const base of ['/home/', '/Users/']) {
        let index = text.indexOf(base);
        while (index !== -1) {
            const start = index + base.length;
            let end = text.indexOf('/', start);
            if (end === -1) end = text.length;
            const name = text.slice(start, end);
            if (name && name.indexOf(' ') === -1) {
                text = text.slice(0, index) + '<home>' + text.slice(end);
                index = text.indexOf(base, index + 6);
            } else {
                index = text.indexOf(base, start);
            }
        }
    }
    return text;
}

function scrubString(text, secrets) {
    let out = text;
    for (const [needle, token] of [[REPO_ROOT, '<repo>'], [os.homedir(), '<home>'], [os.tmpdir(), '<tmp>']]) {
        if (needle && needle.length > 1) out = out.split(needle).join(token);
    }
    out = scrubHomeUsers(out);
    for (const secret of secrets) {
        if (typeof secret === 'string' && secret.length >= 8) out = out.split(secret).join('<redacted>');
    }
    return out;
}

// Deep copy into plain JSON: dates become ISO strings, errors become
// {message, code, status}, undefined and functions drop out, and absolute
// paths plus known secret values are replaced with placeholders.
export function sanitize(value, secrets = []) {
    if (typeof value === 'string') return scrubString(value, secrets);
    if (value === null || typeof value !== 'object') return value;
    if (value instanceof Date) return value.toISOString();
    if (value instanceof Error) {
        return sanitize({ name: value.name, message: value.message, code: value.code, status: value.status }, secrets);
    }
    if (Array.isArray(value)) return value.map(item => sanitize(item, secrets));
    const out = {};
    for (const key of Object.keys(value)) {
        const item = value[key];
        if (item === undefined || typeof item === 'function') continue;
        out[key] = sanitize(item, secrets);
    }
    return out;
}

// ---------------------------------------------------------------------------
// Retrying model and network calls
// ---------------------------------------------------------------------------

// Structured signals only: no message text is read, so this behaves the same
// in every language.
export function isRetryable(err) {
    if (!err || typeof err !== 'object') return false;
    if (err.code === 'cloudflare-quota') return false; // the wait is until 00:00 UTC
    if (['network', 'timeout', 'deadline', 'cloudflare-capacity', 'empty'].indexOf(err.code) !== -1) return true;
    const status = Number(err.status);
    return status === 429 || status >= 500;
}

// The chain keeps errors as plain JSON: { message, code, status }.
export function errorInfo(err) {
    if (!err) return null;
    if (typeof err === 'string') return { message: err };
    return { message: err.message || String(err), code: err.code, status: err.status };
}

// Which cause an error belongs to: a call that never reached the model is a
// transport failure, anything else is the app's.
export function errorCause(err) {
    if (!err || typeof err !== 'object') return 'app';
    if (isRetryable(err)) return 'transport';
    const code = String(err.code || '');
    if (['cloudflare', 'cloudflare-quota', 'missing-credentials', 'open-failed', 'send-failed'].indexOf(code) !== -1) {
        return 'transport';
    }
    return 'app';
}

export function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// invoke() resolves { err, value } (the shape harness.run() produces). A
// retryable failure is tried again after a pause; anything else ends the call.
export async function callWithRetry(invoke, { attempts = 3, baseMs = 2000 } = {}) {
    let lastError = null;
    let used = 0;
    for (let attempt = 1; attempt <= attempts; attempt++) {
        used = attempt;
        const outcome = await invoke(attempt);
        if (!outcome.err) return { value: outcome.value, err: null, attempts: attempt };
        lastError = outcome.err;
        if (attempt === attempts || !isRetryable(outcome.err)) break;
        const retryAfter = Number(lastError.retryAfter);
        const wait = Number.isFinite(retryAfter) && retryAfter > 0 ?
            Math.min(retryAfter * 1000, 30000) :
            baseMs * Math.pow(2, attempt - 1);
        await sleep(wait);
    }
    return { value: null, err: lastError, attempts: used };
}

// ---------------------------------------------------------------------------
// One case
// ---------------------------------------------------------------------------

export class CaseRecord {
    constructor(item, { prompt, title, fixture } = {}) {
        this.id = item.id;
        this.prompt = prompt === undefined ? promptOf(item) : prompt;
        this.title = title || titleFor(item, this.prompt);
        this.hash = caseHash(item);
        this.fixture = fixture === undefined ? null : fixture;
        this.checks = [];
        this.chain = [];
        this.ms = null;
        this.reply = '';
        this._error = null;
        this._exclusions = [];
    }

    // One expectation: what was expected, what happened, and which stage it
    // belongs to. Returns ok so a runner can branch on it.
    check(name, expected, actual, ok, cause, turn) {
        const entry = { check: name, expected, actual, ok: !!ok };
        if (cause) entry.cause = cause;
        if (turn != null) entry.turn = turn;
        this.checks.push(entry);
        return !!ok;
    }

    // A judged answer: the rubric is the expectation, the answer is what
    // happened, and the judge's own certainty rides along.
    judge({ turn, question, rubric, answer, choice, pPass, confidence }) {
        const entry = {
            check: 'rubric',
            expected: rubric,
            actual: answer,
            ok: choice === 'pass',
            cause: 'output',
            choice,
            pPass: pPass == null ? null : Number(pPass),
            confidence: confidence == null ? null : Number(confidence),
        };
        if (question != null) entry.question = question;
        if (turn != null) entry.turn = turn;
        this.checks.push(entry);
        return entry.ok;
    }

    // The case (or one turn of it) is an app failure, not a model or eval
    // failure. Its checks still run, so the evidence stays.
    exclude(reason, turn) {
        this._exclusions.push({ reason, turn: turn == null ? null : turn });
    }

    step(stage, fields = {}) {
        const entry = { stage };
        for (const key of ['label', 'turn', 'in', 'out', 'ms', 'error', 'attempts']) {
            if (fields[key] !== undefined && fields[key] !== null) entry[key] = fields[key];
        }
        this.chain.push(entry);
        return entry;
    }

    // The case could not be completed. cause is one of CAUSES.
    error(message, cause = 'app') {
        this._error = { message: typeof message === 'string' ? message : String(message && message.message || message), cause };
    }

    end({ ms, reply } = {}) {
        freeze.endCase();
        if (typeof ms === 'number') this.ms = Math.round(ms);
        if (reply !== undefined) this.reply = reply == null ? '' : String(reply);
    }

    _scopedChecks() {
        if (!this._exclusions.length) return this.checks;
        return this.checks.filter(check => !this._exclusions.some(ex => ex.turn == null || ex.turn === check.turn));
    }

    _sure(check) {
        return typeof check.confidence === 'number' && check.confidence >= UNCERTAIN_BELOW;
    }

    get verdict() {
        if (this._error) return 'error';
        const scoped = this._scopedChecks();
        const hardFail = scoped.some(check => !check.ok && check.check !== 'rubric');
        const sureFail = scoped.some(check => check.check === 'rubric' && !check.ok && this._sure(check));
        if (hardFail || sureFail) return 'fail';
        if (this._exclusions.length) return 'excluded';
        if (scoped.some(check => check.check === 'rubric' && !this._sure(check))) return 'uncertain';
        return 'pass';
    }

    get cause() {
        if (this._error) return this._error.cause;
        if (this.verdict === 'excluded') return 'app';
        const failed = this._scopedChecks().filter(check => !check.ok);
        for (const cause of CAUSES) {
            if (failed.some(check => (check.cause || CHECK_CAUSES[check.check] || 'output') === cause)) return cause;
        }
        return 'output';
    }

    toJSON() {
        const out = {
            id: this.id,
            title: this.title,
            prompt: this.prompt,
            reply: this.reply,
            hash: this.hash,
            verdict: this.verdict,
            cause: this.cause,
            ms: this.ms,
        };
        if (this._error) out.error = this._error.message;
        if (this._exclusions.length) {
            out.excluded = this._exclusions.map(ex => (ex.turn == null ? ex.reason : 'turn ' + ex.turn + ': ' + ex.reason));
        }
        out.checks = this.checks;
        if (this.fixture !== null) out.fixture = this.fixture;
        out.chain = this.chain;
        return out;
    }
}

export function beginCase(item, options) {
    freeze.beginCase(item.id);
    return new CaseRecord(item, options);
}

// ---------------------------------------------------------------------------
// Writing a result
// ---------------------------------------------------------------------------

export function writeAtomic(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = file + '.tmp-' + process.pid;
    fs.writeFileSync(temp, text);
    fs.renameSync(temp, file);
}

// Result files are read by people and diffed by git, so they are laid out for
// both: a structure made only of primitives stays on one line when it is short
// (a check, a forecast day), and anything larger is indented one member per
// line. Fully expanded JSON doubles the size of a run for no gain.
const INLINE_LIMIT = 120;

function isPrimitive(value) {
    return value === null || typeof value !== 'object';
}

function inline(value) {
    if (isPrimitive(value)) return JSON.stringify(value);
    if (Array.isArray(value)) {
        if (!value.length) return '[]';
        if (!value.every(isPrimitive)) return null;
        return '[' + value.map(item => JSON.stringify(item)).join(', ') + ']';
    }
    const keys = Object.keys(value);
    if (!keys.length) return '{}';
    if (!keys.every(key => isPrimitive(value[key]))) return null;
    return '{ ' + keys.map(key => JSON.stringify(key) + ': ' + JSON.stringify(value[key])).join(', ') + ' }';
}

export function stringify(value, depth = 0) {
    const flat = inline(value);
    if (isPrimitive(value)) return flat;
    if (flat !== null && flat.length <= INLINE_LIMIT) return flat;
    const pad = '  '.repeat(depth + 1);
    const close = '  '.repeat(depth);
    if (Array.isArray(value)) {
        if (!value.length) return '[]';
        return '[\n' + value.map(item => pad + stringify(item, depth + 1)).join(',\n') + '\n' + close + ']';
    }
    const keys = Object.keys(value);
    if (!keys.length) return '{}';
    return '{\n' + keys.map(key =>
        pad + JSON.stringify(key) + ': ' + stringify(value[key], depth + 1)).join(',\n') + '\n' + close + '}';
}

function collapseWhitespace(text) {
    let out = '';
    let pendingSpace = false;
    for (const ch of text) {
        if (ch.trim() === '') {
            pendingSpace = out.length > 0;
        } else {
            if (pendingSpace) out += ' ';
            pendingSpace = false;
            out += ch;
        }
    }
    return out;
}

function clip(text, max) {
    const value = collapseWhitespace(String(text == null ? '' : text));
    return value.length > max ? value.slice(0, max - 1) + '…' : value;
}

function lowestConfidence(caseRecord) {
    const judged = caseRecord.checks.filter(check => check.check === 'rubric');
    if (!judged.length) return null;
    return judged.reduce((low, check) => {
        if (typeof check.confidence !== 'number') return low;
        return low === null || check.confidence < low ? check.confidence : low;
    }, null);
}

function firstFailure(caseRecord) {
    const failed = caseRecord.checks.filter(check => !check.ok);
    if (!failed.length) return '';
    const check = failed[0];
    return check.check + ': expected ' + clip(JSON.stringify(check.expected), 60) +
        ', got ' + clip(JSON.stringify(check.actual), 60);
}

export function summarize(result) {
    const counts = { pass: 0, fail: 0, error: 0, uncertain: 0, excluded: 0 };
    for (const item of result.cases) counts[item.verdict]++;
    const lines = [];
    for (const item of result.cases) {
        let line = item.verdict.padEnd(9) + ' ' + item.id.padEnd(26) + ' ' + clip(item.title, 64);
        if (item.verdict === 'error') {
            line += '  [' + item.cause + '] ' + clip(item.error && item.error.message, 80);
        } else if (item.verdict === 'fail') {
            line += '  [' + item.cause + '] ' + firstFailure(item);
        } else if (item.verdict === 'uncertain') {
            line += '  [' + item.cause + '] judge confidence ' + lowestConfidence(item);
        } else if (item.verdict === 'excluded') {
            line += '  [' + item.cause + '] ' + clip(item.excluded && item.excluded[0], 80);
        }
        lines.push(line);
    }
    const seconds = Math.round((Date.parse(result.finishedAt) - Date.parse(result.startedAt)) / 100) / 10;
    const total = result.cases.length;
    lines.push('');
    lines.push(result.eval + ': ' + total + ' case' + (total === 1 ? '' : 's') + ' — ' +
        counts.pass + ' pass, ' + counts.fail + ' fail, ' + counts.error + ' error, ' +
        counts.uncertain + ' uncertain, ' + counts.excluded + ' excluded' +
        '  (' + seconds + 's, ' + (result.commit || 'no commit') + (result.dirty ? ' + uncommitted changes' : '') + ')');
    return { lines, counts, exitCode: counts.fail + counts.error + counts.uncertain > 0 ? 1 : 0 };
}

function warnLarge(result, text) {
    if (text.length > LARGE_FILE_BYTES) {
        console.warn('warning: ' + result.eval + ' result is ' + Math.round(text.length / 1024) + ' KB; trim oversized fixtures');
    }
    for (const item of result.cases) {
        for (const step of item.chain) {
            const size = JSON.stringify(step).length;
            if (size > LARGE_STEP_BYTES) {
                console.warn('warning: ' + item.id + ' step "' + step.stage + '" is ' + Math.round(size / 1024) + ' KB');
            }
        }
    }
}

/**
 * Build, print and write the result of one eval.
 *
 * The bench runs the same runners with three environment variables set:
 *   TINY_AGENT_EVAL_MODE=bench      mark the envelope as a bench cell
 *   TINY_AGENT_EVAL_MODEL=<id>      the chat model being scored (config.mjs)
 *   TINY_AGENT_EVAL_FIXTURE=<path>  answer external requests from a fixture
 *   TINY_AGENT_EVAL_RESULT=<path>   write the cell here, not to results/
 * and `npm run eval:freeze` adds
 *   TINY_AGENT_EVAL_RECORD=<path>   save what the run fetched as a fixture
 *
 * @param {string} evalId      registry id; the file is results/<evalId>.json
 * @param {object} options
 * @param {string} options.startedAt  ISO time the run began
 * @param {CaseRecord[]} options.cases
 * @param {object} [options.models]   which models the run used
 * @param {string} [options.only]     --only value; a check run writes nothing
 * @param {string[]} [options.secrets] values to redact from the file
 * @param {object} [options.extra]    extra envelope fields
 * @returns {{exitCode: number, file: string|null, result: object}}
 */
export function finishEval(evalId, { startedAt, cases, models = {}, only = null, secrets = [], extra = null, dir = RESULTS_DIR }) {
    const finishedAt = new Date().toISOString();
    const git = gitState();
    const bench = process.env.TINY_AGENT_EVAL_MODE === 'bench';
    const command = 'npm run eval -- ' + evalId + (only ? ' --only=' + only : '');
    const envelope = {
        eval: evalId,
        command,
        startedAt,
        finishedAt,
        commit: git.commit,
        dirty: git.dirty,
        changedFiles: git.changedFiles,
        models,
    };
    if (bench) {
        const info = freeze.fixtureInfo();
        envelope.mode = 'bench';
        envelope.model = models.chat || process.env.TINY_AGENT_EVAL_MODEL || null;
        envelope.judge = models.judge || null;
        envelope.fixture = info ? { hash: info.hash, createdAt: info.createdAt } : null;
    }
    if (extra) Object.assign(envelope, extra);
    const result = sanitize(Object.assign(envelope, { cases: cases.map(item => item.toJSON()) }), secrets);

    // A live run says when what it fetched no longer matches the fixture.
    const drift = bench ? {} : freeze.driftAgainst(path.join(EVAL_DIR, 'fixtures', evalId + '.json'));
    for (const item of result.cases) {
        const notes = drift[item.id];
        if (notes && notes.length) item.fixtureDrift = notes;
    }
    const misses = freeze.takeMisses();
    if (misses.length) {
        result.fixtureMisses = misses.map(miss => ({ caseId: miss.caseId, method: miss.method, url: miss.url }));
    }

    const summary = summarize(result);
    console.log('');
    for (const line of summary.lines) console.log(line);
    if (misses.length) {
        console.log('fixture is out of date: ' + misses.length + ' request(s) had no frozen entry');
    }

    if (only) {
        console.log('check only (--only=' + only + '): nothing written');
        return { exitCode: summary.exitCode, file: null, result };
    }
    const file = process.env.TINY_AGENT_EVAL_RESULT || resultPath(evalId, dir);
    const text = stringify(result) + '\n';
    warnLarge(result, text);
    writeAtomic(file, text);
    console.log('wrote ' + path.relative(REPO_ROOT, file));

    const recordPath = process.env.TINY_AGENT_EVAL_RECORD || '';
    if (recordPath) {
        const fixture = freeze.buildFixture(evalId, { commit: git.commit });
        writeAtomic(recordPath, JSON.stringify(fixture, null, 2) + '\n');
        console.log('wrote fixture ' + path.relative(REPO_ROOT, recordPath) + ' (' +
            fixture.entries.length + ' requests, hash ' + fixture.hash + ')');
    }
    return { exitCode: summary.exitCode, file, result };
}

// Secrets a result file must never contain, taken from the loaded credentials.
export function secretsFrom(creds) {
    if (!creds) return [];
    return [creds.braveKey, creds.cloudflareToken, creds.cloudflareAccountId].filter(Boolean);
}
