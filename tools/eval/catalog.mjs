/**
 * Monitor the Cloudflare model catalog for free, Cloudflare-hosted,
 * zero-data-retention text models, and compare it with the app's registry.
 *
 * The docs filter is client-side, so the page ships every model as a
 * data-models-cell with facets; free tier and deprecation live on each model
 * page. Both are cached under tools/eval/out so repeat runs are cheap.
 *
 * Usage:
 *   node tools/eval/catalog.mjs
 *   node tools/eval/catalog.mjs --refresh   # refetch the catalog and pages
 *   node tools/eval/catalog.mjs --json
 *   node tools/eval/catalog.mjs --all       # ignore the text-gen/ZDR filter
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { OUT_DIR } from './config.mjs';
import { EVAL_DIR, stringify, writeAtomic } from './result.mjs';
import { writeIndex } from './bench-index.mjs';

const require = createRequire(import.meta.url);
const registry = require('../../src/pkjs/agent/models.js');

const CATALOG_URL = 'https://developers.cloudflare.com/ai/models/?capabilities=Zero+data+retention&providers=cloudflare-hosted';
const CACHE_DIR = path.join(OUT_DIR, 'catalog');
const CATALOG_FILE = path.join(CACHE_DIR, 'index.html');
const REJECTED_FILE = path.join(path.dirname(new URL(import.meta.url).pathname), 'rejected.json');
const PAID_NOTICE = 'not available through standard Workers Free billing';
// Cached catalog/model pages older than this are deleted at startup;
// fetchText refetches missing files.
const CATALOG_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function pruneCatalogCache() {
    let names;
    try {
        names = fs.readdirSync(CACHE_DIR);
    } catch (error) {
        return;
    }
    const cutoff = Date.now() - CATALOG_CACHE_TTL_MS;
    let removed = 0;
    for (const name of names) {
        const full = path.join(CACHE_DIR, name);
        try {
            const stat = fs.statSync(full);
            if (stat.isFile() && stat.mtimeMs < cutoff) {
                fs.unlinkSync(full);
                removed++;
            }
        } catch (error) {
            // Vanished between listing and stat; the refetch path copes.
        }
    }
    if (removed) {
        console.log('catalog cache: pruned ' + removed + ' stale page(s)');
    }
}

const args = new Set(process.argv.slice(2));
const REFRESH = args.has('--refresh');
const AS_JSON = args.has('--json');
const ALL = args.has('--all');

const pad = (value, width) => String(value == null ? '-' : value).padStart(width);

function slugify(id) {
    return id.replace(/[^a-zA-Z0-9._-]+/g, '_');
}

async function fetchText(url, file) {
    if (!REFRESH && fs.existsSync(file)) {
        return fs.readFileSync(file, 'utf8');
    }
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error('HTTP ' + response.status + ' for ' + url);
    }
    const text = await response.text();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return text;
}

function decode(value) {
    return value
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#x27;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>');
}

function parseCatalog(html) {
    const cells = html.match(/<div data-models-cell[^>]*>/g) || [];
    const models = [];
    for (const cell of cells) {
        const attrs = {};
        const re = /data-([a-z0-9-]+)="([^"]*)"/g;
        let match;
        while ((match = re.exec(cell)) !== null) {
            attrs[match[1]] = match[2];
        }
        if (!attrs['model-id']) continue;
        models.push({
            id: attrs['model-id'],
            tasks: attrs['facet-tasks'] || '',
            capabilities: attrs['facet-capabilities'] || '',
            provider: attrs['facet-providers'] || '',
            author: attrs['facet-authors'] || ''
        });
    }
    return models;
}

function numberFrom(text) {
    const match = String(text).match(/([\d,]+(?:\.\d+)?)\s*(k|m)?/i);
    if (!match) return null;
    const base = Number(match[1].replace(/,/g, ''));
    if (isNaN(base)) return null;
    const suffix = (match[2] || '').toLowerCase();
    return suffix === 'k' ? base * 1000 : suffix === 'm' ? base * 1000000 : base;
}

function priceFor(pricing, kind) {
    const match = String(pricing).match(new RegExp('([\\d.]+) per M ' + kind + ' tokens'));
    return match ? Number(match[1]) : null;
}

function inspectPage(html) {
    const deprecated = html.indexOf('bg-danger-muted text-danger') !== -1;
    const dateMatch = html.match(/<td>Deprecated<\/td><td>([^<]*)<\/td>/);
    const priceMatch = html.match(/<td>Unit Pricing<\/td><td>([\s\S]*?)<\/td>/);
    // The label carries an external-link anchor, so the row cannot be matched
    // as a bare <td>Context Window</td>.
    const contextMatch = html.match(/<td>Context Window[\s\S]*?<\/td><td>([\s\S]*?)<\/td>/);
    const pricing = priceMatch ? decode(priceMatch[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : '';
    const context = contextMatch ? decode(contextMatch[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : '';
    return {
        paidOnly: html.indexOf(PAID_NOTICE) !== -1,
        deprecated,
        deprecatedOn: dateMatch ? dateMatch[1].trim() : null,
        pricing: pricing,
        context: context,
        // Numeric forms so the console table and the dashboard score card never
        // re-parse the docs sentence.
        priceIn: priceFor(pricing, 'input'),
        priceOut: priceFor(pricing, 'output'),
        priceCached: priceFor(pricing, 'cached input'),
        contextTokens: context ? numberFrom(context) : null
    };
}

async function main() {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    pruneCatalogCache();
    const catalogHtml = await fetchText(CATALOG_URL, CATALOG_FILE);
    let models = parseCatalog(catalogHtml);

    if (!ALL) {
        models = models.filter(model =>
            model.provider === 'cloudflare-hosted' &&
            model.tasks === 'Text Generation' &&
            model.capabilities.indexOf('Zero data retention') !== -1);
    }

    const byId = new Map(registry.MODELS.map(model => [model.id, model]));
    const rejected = new Map();
    if (fs.existsSync(REJECTED_FILE)) {
        for (const entry of JSON.parse(fs.readFileSync(REJECTED_FILE, 'utf8'))) {
            rejected.set(entry.id, entry);
        }
    }
    const rows = [];
    for (const model of models) {
        const page = await fetchText(
            'https://developers.cloudflare.com/ai/models/' + model.id + '/',
            path.join(CACHE_DIR, slugify(model.id) + '.html'));
        const info = inspectPage(page);
        rows.push(Object.assign({}, model, info, {
            inRegistry: byId.has(model.id),
            registryPaid: byId.has(model.id) ? byId.get(model.id).paid : null,
            free: !info.paidOnly
        }));
    }

    if (AS_JSON) {
        console.log(JSON.stringify(rows, null, 2));
        return;
    }

    const candidates = rows.filter(row => row.free && !row.deprecated);
    // Clef and Clairic are the router and extractor, already wired into the
    // app; LoRA entries need an adapter and are not chat models on their own.
    const isSystemOne = id => /^@cf\/cloudflare\/(clef|clairic)/.test(id);
    const newCandidates = candidates.filter(row =>
        !row.inRegistry &&
        !rejected.has(row.id) &&
        !isSystemOne(row.id) &&
        row.capabilities.indexOf('LoRA') === -1);
    const attention = rows.filter(row =>
        row.inRegistry &&
        (row.deprecated || (!row.free && row.registryPaid === false)));

    const catalogReportPath = path.join(EVAL_DIR, 'catalog.json');
    writeAtomic(catalogReportPath, stringify({
        generatedAt: new Date().toISOString(),
        catalogUrl: CATALOG_URL,
        models: rows,
        newCandidates: newCandidates,
        attention: attention,
        rejected: Array.from(rejected.values()),
        registry: registry.MODELS.map(model => ({
            id: model.id,
            label: model.label,
            paid: !!model.paid,
        })),
    }) + '\n');
    writeIndex();

    const rankOf = state => ({ new: 0, registry: 1, 'registry paid': 1, deprecated: 2, 'paid-only': 2, rejected: 3, free: 4 })[state];
    const stateOf = row => {
        if (row.deprecated) return 'deprecated';
        if (row.inRegistry) return 'registry';
        if (!row.free) return 'paid-only';
        if (newCandidates.some(item => item.id === row.id)) return 'new';
        if (rejected.has(row.id)) return 'rejected';
        return 'free';
    };
    const stateLabel = row => stateOf(row);
    const shown = ALL ? rows.slice() : rows.filter(row => stateOf(row) !== 'free');
    const hidden = ALL ? 0 : rows.length - shown.length;
    const display = shown.sort((a, b) => {
        const byRank = rankOf(stateOf(a)) - rankOf(stateOf(b));
        if (byRank) return byRank;
        const byPrice = (a.priceOut == null ? Number.MAX_SAFE_INTEGER : a.priceOut) -
            (b.priceOut == null ? Number.MAX_SAFE_INTEGER : b.priceOut);
        if (byPrice) return byPrice;
        return String(a.id).localeCompare(String(b.id));
    });

    const money = value => value == null ? '—' : value.toFixed(2);
    const tokens = value => value == null ? '—' : String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const columns = ['STATE', 'MODEL', 'TIER', '$/M IN', '$/M OUT', 'CTX'];
    const body = display.map(row => [
        stateLabel(row),
        row.id,
        row.free ? 'free' : 'paid',
        money(row.priceIn),
        money(row.priceOut),
        tokens(row.contextTokens)
    ]);
    const widths = columns.map((head, index) =>
        Math.max(head.length, ...body.map(cells => cells[index].length)));
    const line = cells => cells
        .map((value, index) => index >= 3 ? value.padStart(widths[index]) : value.padEnd(widths[index]))
        .join('  ')
        .trimEnd();

    console.log(rows.length + ' models   ' + candidates.length + ' free and current   ' +
        rows.filter(row => row.inRegistry).length + ' in registry   ' +
        newCandidates.length + ' new   ' + attention.length + ' attention');
    console.log('');
    console.log(line(columns));
    console.log(widths.reduce((total, value) => total + value + 2, -2) > 0
        ? '-'.repeat(widths.reduce((total, value) => total + value + 2, -2)) : '');
    for (const cells of body) {
        console.log(line(cells));
    }

    if (attention.length) {
        console.log('');
        console.log('needs attention');
        for (const row of attention) {
            console.log('  ' + row.id +
                (row.deprecated ? '  deprecated ' + (row.deprecatedOn || '') : '') +
                (row.paidOnly ? '  no longer free-tier' : ''));
        }
    }

    if (rejected.size) {
        console.log('');
        console.log('tested and rejected');
        for (const entry of rejected.values()) {
            console.log('  ' + entry.id + (rows.some(item => item.id === entry.id) ? '' : '  (left the catalog)'));
            if (entry.reason) console.log('    ' + entry.reason);
        }
    }
    if (!ALL) {
        console.log('');
        console.log('hidden: ' + hidden + ' other free model(s). Use --all to show every row.');
    }

    console.log('');
    console.log('catalog: ' + catalogReportPath);
    console.log('Prices are per million tokens from each model page; free means the standard ' +
        'Workers Free tier, paid means the paid-plan notice is on the page.');
}

main().catch(error => {
    console.error('ERROR: ' + (error && error.message ? error.message : error));
    process.exit(1);
});
