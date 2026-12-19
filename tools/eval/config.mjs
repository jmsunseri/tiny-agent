/**
 * Credentials and output locations for the evaluation tools.
 *
 * Credentials never live in the repo. Resolution order:
 *   1. --config=<path>
 *   2. TINY_AGENT_EVAL_CONFIG
 *   3. BRAVE_API_KEY + CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN
 *   4. ~/.config/tiny-agent/eval.json
 *
 * Scratch caches (the catalog pages) go to tools/eval/out, which is
 * git-ignored; committed results and fixtures live under docs/eval.
 * Override the scratch directory with TINY_AGENT_EVAL_OUT.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
export const OUT_DIR = process.env.TINY_AGENT_EVAL_OUT || path.join(HERE, 'out');
export const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.config', 'tiny-agent', 'eval.json');

export function die(message) {
    console.error('ERROR: ' + message);
    process.exit(1);
}

export function ensureOutDir() {
    fs.mkdirSync(OUT_DIR, { recursive: true });
}

function readConfig(file) {
    if (!fs.existsSync(file)) {
        return null;
    }
    const mode = fs.statSync(file).mode & 0o777;
    if (mode & 0o077) {
        console.error('WARNING: ' + file + ' is mode ' + mode.toString(8) + '; chmod 600 recommended.');
    }
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        die('could not parse ' + file + ': ' + e.message);
    }
}

function fromEnvironment() {
    const braveKey = process.env.BRAVE_API_KEY;
    const cloudflareAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const cloudflareToken = process.env.CLOUDFLARE_API_TOKEN;
    if (!braveKey || !cloudflareAccountId || !cloudflareToken) {
        return null;
    }
    return { braveKey, cloudflareAccountId, cloudflareToken };
}

export function loadCredentials(explicitPath) {
    const configPath = explicitPath || process.env.TINY_AGENT_EVAL_CONFIG || null;
    let creds = null;
    let source = '';
    if (configPath) {
        creds = readConfig(configPath);
        source = configPath;
        if (!creds) {
            die('missing ' + configPath);
        }
    } else {
        creds = fromEnvironment();
        source = 'environment variables';
        if (!creds) {
            creds = readConfig(DEFAULT_CONFIG_PATH);
            source = DEFAULT_CONFIG_PATH;
        }
        if (!creds) {
            die('no credentials. Set BRAVE_API_KEY + CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN, ' +
                'or create ' + DEFAULT_CONFIG_PATH + ' (see tools/eval/README.md).');
        }
    }
    for (const field of ['braveKey', 'cloudflareAccountId', 'cloudflareToken']) {
        if (!creds[field] || typeof creds[field] !== 'string') {
            die('missing field "' + field + '" in ' + source);
        }
    }
    // TINY_AGENT_EVAL_MODEL lets the bench score one eval with another chat
    // model without touching the credentials file.
    creds.model = process.env.TINY_AGENT_EVAL_MODEL || creds.model || '@cf/google/gemma-4-26b-a4b-it';
    creds.effort = creds.effort || 'low';
    creds.repeats = Number(creds.repeats) > 0 ? Number(creds.repeats) : 1;
    creds.paid = !!creds.paid;
    // A paid model needs the paid plan switch on or the app falls back to the
    // free default. Bench runs name the model through the environment, so the
    // catalog snapshot is the only place the tier is known for an unregistered
    // candidate.
    if (process.env.TINY_AGENT_EVAL_MODEL && !creds.paid) {
        const catalogFile = path.join(REPO_ROOT, 'docs', 'eval', 'catalog.json');
        if (fs.existsSync(catalogFile)) {
            try {
                const catalog = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
                const row = (catalog.models || catalog.rows || []).find(model => model.id === creds.model);
                if (row && row.free === false) {
                    creds.paid = true;
                }
            } catch (error) {
                // A damaged catalog snapshot leaves the tier unknown; the request
                // reports the model failure instead of scoring silently.
            }
        }
    }
    return { creds, source };
}
