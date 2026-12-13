/**
 * Shared bootstrap for the eval runners.
 *
 * Every *-check.mjs (plus e2e/notes) boots the production phone modules
 * (pkjs) in Node against the same shims: a localStorage that hands
 * settings.readSettings() the real credentials, an XMLHttpRequest backed
 * by fetch, and a Pebble stub. Those blocks were copy-pasted into 16
 * files (with small per-file variations: seeded location, reseed-on-clear,
 * extra Pebble methods); they live here once now. Runners keep their own
 * case lists, stubbing of cloudflare/controller functions, and reporting.
 *
 * Concurrency note: runners stay sequential on purpose. They monkey-patch
 * shared module state (cloudflare.clef/chat, controller, localStorage,
 * history) inside one process, so in-process parallelism would race the
 * stubs; and the free Workers AI tier rate-limits bursts. Parallelism
 * would need worker processes per case, not Promise.all.
 */

import { installFreeze } from './freeze.mjs';

export const argv = process.argv.slice(2);

export function argValue(name, fallback, args = argv) {
    const prefix = '--' + name + '=';
    const found = args.find(arg => arg.startsWith(prefix));
    return found ? found.slice(prefix.length) : fallback;
}

export function hasFlag(name, args = argv) {
    return args.includes(name);
}

// Case filtering by comma-separated --only ids (the runners' selected()).
export function makeSelected(only) {
    return function selected(list) {
        if (!only) return list;
        const ids = only.split(',');
        return list.filter(item => ids.indexOf(item.id) !== -1);
    };
}

export function selected(list, only) {
    return makeSelected(only)(list);
}

// Callback-to-promise bridge used by the runners' run(fn) helpers.
export function run(fn) {
    return new Promise(resolve => fn((err, value) => resolve({ err, value })));
}

export function clayFromCreds(creds, extra = {}) {
    return Object.assign({
        CF_ACCOUNT_ID: creds.cloudflareAccountId,
        CF_API_TOKEN: creds.cloudflareToken,
        CF_PAID_PLAN: creds.paid,
        CF_MODEL: creds.model,
        BRAVE_API_KEY: creds.braveKey,
    }, extra);
}

// localStorage shim. persistent=false replicates the clay-only stub
// (getItem serves clay-settings, setters are no-ops). persistent=true
// backs it with a Map seeded with clay-settings plus `seed` entries;
// reseedOnClear restores clay-settings after clear() (some runners'
// beforeEach-style resets relied on that).
export function installLocalStorage(clay, { seed = {}, persistent = false, reseedOnClear = false } = {}) {
    const clayJson = JSON.stringify(clay);
    if (!persistent) {
        globalThis.localStorage = {
            getItem(key) {
                return key === 'clay-settings' ? clayJson : null;
            },
            setItem() {},
            removeItem() {},
            clear() {},
        };
        return null;
    }
    const store = new Map([['clay-settings', clayJson]]);
    for (const [key, value] of Object.entries(seed)) {
        store.set(key, String(value));
    }
    globalThis.localStorage = {
        getItem(key) {
            return store.has(key) ? store.get(key) : null;
        },
        setItem(key, value) {
            store.set(key, String(value));
        },
        removeItem(key) {
            store.delete(key);
        },
        clear() {
            store.clear();
            if (reseedOnClear) {
                store.set('clay-settings', clayJson);
            }
        },
    };
    return store;
}

// http.js uses XMLHttpRequest; back it with fetch so the app code runs as-is.
export function installXMLHttpRequest() {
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
        getAllResponseHeaders() {
            return '';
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
}

export function installPebble(extra = {}) {
    globalThis.Pebble = Object.assign({
        listeners: {},
        sent: [],
        addEventListener() {},
        sendAppMessage() {},
        showSimpleNotificationOnPebble() {},
        getActiveWatchInfo() {
            return { platform: 'emery', model: 'emery', language: 'en-US' };
        },
    }, extra);
}

// The production logger is chatty on purpose; keep report output readable.
export function quietAgentLog() {
    const rawLog = console.log;
    console.log = function() {
        const first = String(arguments[0] || '');
        if (first.indexOf('[agent] ') === 0)
            return;
        rawLog.apply(console, arguments);
    };
}

// One call for the standard sequence most runners used inline.
export function installEvalRuntime({ clay, seed = {}, persistent = false, reseedOnClear = false, quiet = false, pebbleExtra = {} } = {}) {
    const store = installLocalStorage(clay, { seed, persistent, reseedOnClear });
    installXMLHttpRequest();
    installPebble(pebbleExtra);
    // Recording or replaying external inputs happens at the fetch boundary,
    // so every runner gets it without knowing about it.
    installFreeze();
    if (quiet) {
        quietAgentLog();
    }
    return store;
}
