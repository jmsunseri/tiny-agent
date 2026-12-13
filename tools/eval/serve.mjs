#!/usr/bin/env node
/**
 * The dashboard, locally: serves docs/ on 127.0.0.1 and reloads the page when
 * a result file changes. Nothing is built; the page fetches the same committed
 * files GitHub Pages serves.
 *
 * Two endpoints exist only here:
 *   /eval/live.json   git facts the page cannot get from files (HEAD, commits
 *                     since each run)
 *   /eval/events      server-sent events; the page reloads on "reload"
 *
 * Usage:
 *   npm run eval:serve
 *   npm run eval:serve -- --port=5000
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { argValue } from './harness.mjs';
import { REPO_ROOT } from './config.mjs';
import { loadRegistry } from './evals.mjs';
import { buildIndex } from './bench-index.mjs';
import { EVAL_DIR, commitsSince, gitState, resultPath } from './result.mjs';

const DOCS = path.resolve(EVAL_DIR, '..');
const PORT = Number(argValue('port', '4173')) || 4173;
const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/plain; charset=utf-8',
};

function headTime() {
    try {
        return execFileSync('git', ['log', '-1', '--format=%cI', 'HEAD'], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
    } catch (error) {
        return null;
    }
}

function live() {
    const git = gitState();
    const since = {};
    for (const entry of loadRegistry().evals) {
        try {
            const result = JSON.parse(fs.readFileSync(resultPath(entry.id), 'utf8'));
            since[entry.id] = commitsSince(result.finishedAt);
        } catch (error) {
            // Not run yet: the page shows it as such.
        }
    }
    return {
        now: new Date().toISOString(),
        head: git.commit,
        headTime: headTime(),
        dirty: git.dirty,
        changedFiles: git.changedFiles,
        since,
    };
}

// --- reload events ---------------------------------------------------------

const clients = new Set();

function broadcast() {
    for (const res of clients) res.write('data: reload\n\n');
}

let pending = null;
function changed() {
    clearTimeout(pending);
    pending = setTimeout(broadcast, 150);
}

function signature(dir) {
    const parts = [];
    const walk = current => {
        for (const name of fs.readdirSync(current).sort()) {
            const full = path.join(current, name);
            const stat = fs.statSync(full);
            parts.push(full + ':' + stat.mtimeMs + ':' + stat.size);
            if (stat.isDirectory()) walk(full);
        }
    };
    try {
        walk(dir);
    } catch (error) {
        // A file removed mid-walk: the next tick sees the new state.
    }
    return parts.join('|');
}

try {
    fs.watch(EVAL_DIR, { recursive: true }, changed);
} catch (error) {
    // Recursive watching is not available: fall back to polling.
    let last = signature(EVAL_DIR);
    setInterval(() => {
        const now = signature(EVAL_DIR);
        if (now !== last) {
            last = now;
            changed();
        }
    }, 1000);
}

// --- requests --------------------------------------------------------------

function send(res, status, body, type) {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(body);
}

function events(req, res) {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        'Connection': 'keep-alive',
    });
    res.write('retry: 1000\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
}

const server = http.createServer((req, res) => {
    let pathname;
    try {
        pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch (error) {
        return send(res, 400, 'bad request', 'text/plain; charset=utf-8');
    }
    if (pathname === '/eval/live.json') {
        return send(res, 200, JSON.stringify(live()), TYPES['.json']);
    }
    if (pathname === '/eval/bench/index.json') {
        // The local view never serves the committed index: it is rebuilt from
        // the cells, fixtures and case definitions on every request.
        try {
            return send(res, 200, JSON.stringify(buildIndex()), TYPES['.json']);
        } catch (error) {
            return send(res, 500, String(error && error.message || error), 'text/plain; charset=utf-8');
        }
    }
    if (pathname === '/eval/events') {
        return events(req, res);
    }
    if (pathname === '/') {
        pathname = fs.existsSync(path.join(DOCS, 'eval-dashboard.html')) ? '/eval-dashboard.html' : '/eval/dashboard.html';
    }
    const file = path.normalize(path.join(DOCS, pathname));
    if (file !== DOCS && !file.startsWith(DOCS + path.sep)) {
        return send(res, 403, 'forbidden', 'text/plain; charset=utf-8');
    }
    fs.readFile(file, (error, data) => {
        if (error) {
            return send(res, 404, 'not found: ' + pathname, 'text/plain; charset=utf-8');
        }
        res.writeHead(200, {
            'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
            'Cache-Control': 'no-store',
        });
        res.end(data);
    });
});

server.on('error', error => {
    if (error.code === 'EADDRINUSE') {
        console.error('port ' + PORT + ' is in use: try `npm run eval:serve -- --port=' + (PORT + 1) + '`');
        process.exit(1);
    }
    throw error;
});

server.listen(PORT, '127.0.0.1', () => {
    console.log('eval dashboard: http://127.0.0.1:' + PORT + '/');
    console.log('reloads when a file under docs/eval changes. Ctrl+C to stop.');
});
