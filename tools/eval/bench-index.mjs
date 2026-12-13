/**
 * The bench index: docs/eval/bench/index.json.
 *
 * One file per model per eval holds the results; this index is the map the
 * bench page draws its table and matrix from. It is never patched by hand. It
 * is rebuilt, whole, from the cell files, the frozen fixtures, the current
 * case definitions and the judge model id, so the next build discards whatever
 * was there. `npm run eval:serve` computes it in memory; `npm test` rebuilds
 * it and fails when the committed copy differs.
 *
 * A cell is dirty when it no longer describes the current suite: its fixture
 * changed (or is missing for an eval that fetches), a judged eval was scored
 * by another judge, a case is missing, or a case definition changed since the
 * cell ran. The reasons are recorded on the cell.
 */

import fs from 'node:fs';
import path from 'node:path';
import * as caseLists from './cases.mjs';
import * as notesLists from './notes-cases.mjs';
import { EVAL_DIR, JUDGE_MODEL, caseHash, stringify, writeAtomic } from './result.mjs';

export const BENCH_DIR = path.join(EVAL_DIR, 'bench');
export const INDEX_PATH = path.join(BENCH_DIR, 'index.json');
export const FIXTURES_DIR = path.join(EVAL_DIR, 'fixtures');
export const CATALOG_PATH = path.join(EVAL_DIR, 'catalog.json');

// The two evals whose answers are graded by the judge. A cell for any other
// bench eval does not go stale when the judge changes.
export const JUDGED_EVALS = ['web-questions', 'web-followups'];

const LISTS = Object.assign({}, caseLists, notesLists);

const FAMILY_BY_EVAL = {
    'web-questions': 'search',
    'web-followups': 'search',
    'web-chains': 'reference',
    calc: 'math',
    'notes-cleanup': 'notes',
    'notes-edit': 'notes',
    'notes-conversations': 'notes',
};

export function familyOfEval(evalId) {
    return FAMILY_BY_EVAL[evalId] || null;
}

// One slug rule for model directories. The old score files used two, which is
// why one model appeared twice; directory names come from the model id in the
// record, never from a file name.
export function modelSlug(model) {
    const text = String(model || '');
    return (text.charAt(0) === '@' ? text.slice(1) : text).split('/').join('-');
}

export function cellPath(model, evalId, root = EVAL_DIR) {
    return path.join(root, 'bench', modelSlug(model), evalId + '.json');
}

export function fixturePath(evalId, root = EVAL_DIR) {
    return path.join(root, 'fixtures', evalId + '.json');
}

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        return null;
    }
}

function median(values) {
    if (!values.length) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function clamp01(value) {
    return Math.max(0, Math.min(1, value));
}

function judgeScore(check) {
    const pPass = typeof check.pPass === 'number' ? clamp01(check.pPass) : (check.ok ? 1 : 0);
    const confidence = typeof check.confidence === 'number' ? clamp01(check.confidence) : 1;
    return 0.5 + (pPass - 0.5) * confidence;
}

// Excluded turns are written by CaseRecord as "turn 2: <reason>"; a whole-case
// exclusion has no turn prefix.
function excludedTurns(item) {
    const turns = new Set();
    let whole = false;
    for (const text of item.excluded || []) {
        if (typeof text === 'string' && text.startsWith('turn ')) {
            const end = text.indexOf(':');
            const turn = Number(text.slice(5, end === -1 ? undefined : end));
            if (Number.isFinite(turn)) turns.add(turn);
        } else {
            whole = true;
        }
    }
    return { whole, turns };
}

function scoreUnits(item) {
    const excluded = excludedTurns(item);
    if (excluded.whole) return { numerator: 0, denominator: 0 };
    const rubric = (item.checks || []).filter(check => check.check === 'rubric' &&
        !(excluded.turns.size && excluded.turns.has(check.turn == null ? 1 : check.turn)));
    if (rubric.length) {
        return {
            numerator: rubric.reduce((total, check) => total + judgeScore(check), 0),
            denominator: rubric.length,
        };
    }
    if (item.verdict === 'excluded') return { numerator: 0, denominator: 0 };
    return { numerator: item.verdict === 'pass' ? 1 : 0, denominator: 1 };
}

function cellUsage(item) {
    const usage = { prompt: 0, completion: 0, turns: 0 };
    for (const step of item.chain || []) {
        if (step.stage !== 'chat') continue;
        usage.turns++;
        const seen = step.out && step.out.usage;
        if (seen) {
            usage.prompt += Number(seen.prompt_tokens) || 0;
            usage.completion += Number(seen.completion_tokens) || 0;
        }
    }
    return usage;
}

export function loadCatalog(root = EVAL_DIR) {
    const catalog = readJson(path.join(root, 'catalog.json'));
    if (!catalog) return { models: [], rejected: [] };
    return {
        generatedAt: catalog.generatedAt || null,
        models: catalog.models || catalog.rows || [],
        newCandidates: catalog.newCandidates || [],
        attention: catalog.attention || [],
        rejected: catalog.rejected || [],
    };
}

// Models the bench can meaningfully score as the chat model: not rejected,
// not a LoRA adapter, not a decision model and not a guard model. An explicit
// --model can still name any catalog row.
export function isBenchCandidate(model, rejected = []) {
    const id = typeof model === 'string' ? model : model && model.id;
    if (!id) return false;
    if (rejected.some(entry => entry.id === id)) return false;
    if (id.startsWith('@cf/cloudflare/')) return false;
    if (id.indexOf('guard') !== -1) return false;
    const capabilities = typeof model === 'string' ? '' : String(model.capabilities || '');
    if (capabilities.split('|').indexOf('LoRA') !== -1) return false;
    return true;
}

export function findModel(input, catalog) {
    const wanted = String(input || '');
    const slug = modelSlug(wanted);
    const matches = catalog.models.filter(model =>
        model.id === wanted || modelSlug(model.id) === slug);
    return matches.length === 1 ? matches[0] : null;
}

export function currentCases(registry) {
    const out = {};
    for (const entry of registry.evals) {
        if (!entry.bench) continue;
        const list = entry.list ? LISTS[entry.list] : null;
        out[entry.id] = (list || []).map(item => ({ id: item.id, hash: caseHash(item) }));
    }
    return out;
}

function fixtureInfo(evalId, root) {
    const fixture = readJson(fixturePath(evalId, root));
    if (!fixture) return null;
    return {
        hash: fixture.hash || null,
        createdAt: fixture.createdAt || null,
        entries: Array.isArray(fixture.entries) ? fixture.entries.length : 0,
    };
}

function scanCells(root, registry, casesByEval, fixtures) {
    const cells = [];
    const benchDir = path.join(root, 'bench');
    const benchEvals = new Map(registry.evals.filter(entry => entry.bench).map(entry => [entry.id, entry]));
    if (!fs.existsSync(benchDir)) return cells;

    for (const slug of fs.readdirSync(benchDir).sort()) {
        const dir = path.join(benchDir, slug);
        if (!fs.statSync(dir).isDirectory()) continue;
        for (const file of fs.readdirSync(dir).sort()) {
            if (!file.endsWith('.json')) continue;
            const evalId = file.slice(0, -'.json'.length);
            const entry = benchEvals.get(evalId);
            if (!entry) continue;
            const result = readJson(path.join(dir, file));
            if (!result || !Array.isArray(result.cases)) continue;
            const model = result.model || (result.models && result.models.chat) || null;
            if (!model) continue;
            cells.push(summarizeCell(result, model, entry, casesByEval[evalId] || [], fixtures[evalId], slug));
        }
    }
    return cells;
}

function summarizeCell(result, model, entry, current, fixture, slug) {
    const byId = new Map();
    for (const item of result.cases) {
        if (!byId.has(item.id)) byId.set(item.id, item);
    }
    const currentById = new Map(current.map(item => [item.id, item.hash]));
    const missing = [];
    const changed = [];
    let covered = 0;
    for (const item of current) {
        const ran = byId.get(item.id);
        if (!ran) missing.push(item.id);
        else if (ran.hash !== item.hash) changed.push(item.id);
        else covered++;
    }
    const extra = result.cases.map(item => item.id).filter(id => !currentById.has(id));

    const counts = { pass: 0, fail: 0, error: 0, uncertain: 0, excluded: 0 };
    let numerator = 0;
    let denominator = 0;
    const times = [];
    const tokens = { prompt: 0, completion: 0, turns: 0 };
    for (const item of result.cases) {
        if (counts[item.verdict] !== undefined) counts[item.verdict]++;
        const units = scoreUnits(item);
        numerator += units.numerator;
        denominator += units.denominator;
        if (typeof item.ms === 'number') times.push(item.ms);
        const usage = cellUsage(item);
        tokens.prompt += usage.prompt;
        tokens.completion += usage.completion;
        tokens.turns += usage.turns;
    }

    const judge = result.judge || (result.models && result.models.judge) || null;
    const fixtureHash = result.fixture && typeof result.fixture === 'object' ? result.fixture.hash : null;
    const dirty = [];
    if ((entry.external || []).length) {
        if (!fixture) dirty.push('fixture missing');
        else if (fixtureHash !== fixture.hash) dirty.push('fixture updated');
    }
    if (JUDGED_EVALS.indexOf(entry.id) !== -1 && judge !== JUDGE_MODEL) {
        dirty.push('judge ' + (judge ? modelSlug(judge) : 'unknown'));
    }
    if (missing.length) dirty.push('missing cases');
    if (changed.length || extra.length) dirty.push('case definitions changed');

    return {
        model,
        slug: modelSlug(model),
        eval: entry.id,
        family: familyOfEval(entry.id),
        path: 'bench/' + slug + '/' + entry.id + '.json',
        commit: result.commit || null,
        finishedAt: result.finishedAt || null,
        judge,
        fixtureHash,
        migrated: result.migrated === true,
        cases: result.cases.length,
        covered,
        totalCases: current.length,
        missingCases: missing,
        changedCases: changed,
        counts,
        score: denominator ? Math.round(1000 * numerator / denominator) / 10 : null,
        scoreNumerator: Math.round(numerator * 1000) / 1000,
        scoreDenominator: denominator,
        latencyMs: median(times),
        tokens,
        dirty,
        modelSummary: result.modelSummary || null,
    };
}

function costPer1kTurns(modelRow, tokens) {
    if (!modelRow || tokens.turns === 0) return null;
    if (modelRow.priceIn == null || modelRow.priceOut == null) return null;
    const priceIn = Number(modelRow.priceIn);
    const priceOut = Number(modelRow.priceOut);
    if (!Number.isFinite(priceIn) || !Number.isFinite(priceOut)) return null;
    const perTurnPrompt = tokens.prompt / tokens.turns;
    const perTurnCompletion = tokens.completion / tokens.turns;
    return Math.round(100 * 1000 * (perTurnPrompt * priceIn + perTurnCompletion * priceOut) / 1e6) / 100;
}

function summarizeModels(cells, catalog, benchEvalIds) {
    const catalogById = new Map(catalog.models.map(model => [model.id, model]));
    const byModel = new Map();
    for (const cell of cells) {
        if (!byModel.has(cell.model)) byModel.set(cell.model, []);
        byModel.get(cell.model).push(cell);
    }
    for (const model of catalog.models) {
        if (!byModel.has(model.id)) byModel.set(model.id, []);
    }

    const summaries = [];
    for (const modelId of Array.from(byModel.keys()).sort()) {
        const mine = byModel.get(modelId);
        const row = catalogById.get(modelId) || null;
        const counts = { pass: 0, fail: 0, error: 0, uncertain: 0, excluded: 0 };
        const families = {};
        let numerator = 0;
        let denominator = 0;
        let covered = 0;
        let totalCases = 0;
        const times = [];
        const tokens = { prompt: 0, completion: 0, turns: 0 };
        let legacy = null;
        const judges = new Set();
        for (const evalId of benchEvalIds) {
            const cell = mine.find(candidate => candidate.eval === evalId);
            if (!cell) continue;
            covered += cell.covered;
            totalCases += cell.totalCases;
        }
        // Cells for evals outside the current bench list still count toward the
        // model's totals when they exist; coverage denominators come from the
        // current case lists.
        for (const cell of mine) {
            for (const verdict of Object.keys(counts)) counts[verdict] += cell.counts[verdict] || 0;
            numerator += cell.scoreNumerator;
            denominator += cell.scoreDenominator;
            if (cell.latencyMs != null) times.push(cell.latencyMs);
            tokens.prompt += cell.tokens.prompt;
            tokens.completion += cell.tokens.completion;
            tokens.turns += cell.tokens.turns;
            if (cell.judge) judges.add(cell.judge);
            if (cell.modelSummary && !legacy) legacy = cell.modelSummary;
            if (cell.family) {
                if (!families[cell.family]) families[cell.family] = { numerator: 0, denominator: 0, pass: 0, total: 0 };
                const family = families[cell.family];
                family.numerator += cell.scoreNumerator;
                family.denominator += cell.scoreDenominator;
                family.pass += cell.counts.pass || 0;
                family.total += cell.cases;
            }
        }
        // Coverage denominator: every current bench case, scored or not.
        if (!totalCases) totalCases = 0;
        for (const family of Object.values(families)) {
            family.score = family.denominator ?
                Math.round(1000 * family.numerator / family.denominator) / 10 : null;
            delete family.numerator;
            delete family.denominator;
        }
        summaries.push({
            id: modelId,
            slug: modelSlug(modelId),
            catalog: row,
            cells: mine.length,
            missingCells: benchEvalIds.length - mine.length,
            dirtyCells: mine.filter(cell => cell.dirty.length).length,
            covered,
            totalCases,
            counts,
            score: denominator ? Math.round(1000 * numerator / denominator) / 10 : null,
            scoreDenominator: denominator,
            families,
            judges: Array.from(judges).sort(),
            latencyMs: legacy && legacy.latency ? legacy.latency.p50Ms : median(times),
            tokens: legacy && legacy.tokens ? {
                prompt: legacy.tokens.prompt || 0,
                completion: legacy.tokens.completion || 0,
                turns: tokens.turns,
            } : tokens,
            costPer1kTurns: legacy && legacy.costPer1kTurns != null ?
                legacy.costPer1kTurns : costPer1kTurns(row, tokens),
            legacyIndex: legacy ? legacy.index : null,
            legacyFamilies: legacy ? legacy.families : null,
        });
    }
    return summaries;
}

export function buildIndex(root = EVAL_DIR) {
    const registry = readJson(path.join(root, 'registry.json'));
    if (!registry) throw new Error('no registry at ' + path.join(root, 'registry.json'));
    const benchEvals = registry.evals.filter(entry => entry.bench);
    const casesByEval = currentCases(registry);
    const fixtures = {};
    for (const entry of benchEvals) fixtures[entry.id] = fixtureInfo(entry.id, root);
    const cells = scanCells(root, registry, casesByEval, fixtures);
    cells.sort((a, b) => (a.slug + '/' + a.eval) < (b.slug + '/' + b.eval) ? -1 : 1);

    // Coverage denominators need every current case even for models with no
    // cell at all, which summarizeModels cannot see from the cells alone.
    const catalog = loadCatalog(root);
    const models = summarizeModels(cells, catalog, benchEvals.map(entry => entry.id));
    const benchTotal = benchEvals.reduce((total, entry) => total + (casesByEval[entry.id] || []).length, 0);
    for (const summary of models) summary.totalCases = benchTotal;

    return {
        judge: JUDGE_MODEL,
        cases: casesByEval,
        fixtures,
        models,
        cells,
    };
}

export function writeIndex(root = EVAL_DIR) {
    const index = buildIndex(root);
    writeAtomic(path.join(root, 'bench', 'index.json'), stringify(index) + '\n');
    return index;
}
