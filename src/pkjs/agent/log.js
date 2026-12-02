/**
 * Structured logging for the on-phone agent.
 *
 * Everything here stays on the phone: the logs are only visible through
 * `pebble logs` while the app is running. API keys are redacted; other request
 * data is safe to log for this build.
 *
 * The build writes log-config.js from TINY_AGENT_LOG. `TINY_AGENT_LOG=0
 * pebble build` makes emit() a no-op for production. A fresh checkout or unit
 * test has no generated file, so logging defaults to on. CloudPebble can also
 * inline TINY_AGENT_LOG into process.env at build time, so check that first.
 */

var config = { enabled: true };
try {
    config = require('./log-config');
} catch (e) {
    // No build-time config yet; keep logging on for development and tests.
}

// CloudPebble replaces process.env.KEY with the configured string. The local
// waf build leaves the expression alone, where it throws or is undefined, so
// the generated log-config above remains the fallback.
function envFlag(value) {
    if (typeof value === 'undefined' || value === null || value === '') {
        return null;
    }
    var text = String(value).toLowerCase();
    return !(value === false || value === 0 || text === '0' ||
        text === 'false' || text === 'off' || text === 'no');
}

var envEnabled = null;
try {
    envEnabled = envFlag(process.env.TINY_AGENT_LOG);
} catch (e) {
}

var ENABLED = envEnabled === null ? (config.enabled !== false) : envEnabled;

var SECRET_KEYS = {
    CF_API_TOKEN: true,
    CLOUDFLARE_API_TOKEN: true,
    BRAVE_API_KEY: true,
    IBM_KEY: true
};

// Keep ordinary structures (search hits, model responses, tool schemas)
// readable. Beyond this depth the subtree is serialised as compact JSON
// instead of being replaced by a useless "[deep]" marker.
var MAX_DEPTH = 10;
var MAX_COMPACT = 2000;

function compact(value) {
    try {
        var text = JSON.stringify(value, function(key, item) {
            if (SECRET_KEYS[key]) {
                return item ? '***redacted***' : '';
            }
            return item;
        });
        if (typeof text !== 'string') {
            return String(value);
        }
        return text.length > MAX_COMPACT ? text.substring(0, MAX_COMPACT) + '...' : text;
    } catch (e) {
        return '[unserializable]';
    }
}

function scrub(value, depth) {
    if (depth > MAX_DEPTH) {
        return compact(value);
    }
    if (value === null || typeof value === 'undefined') {
        return value;
    }
    if (typeof value === 'string') {
        return value.length > 2000 ? value.substring(0, 2000) + '...' : value;
    }
    if (typeof value !== 'object') {
        return value;
    }
    if (Object.prototype.toString.call(value) === '[object Array]') {
        var arr = [];
        for (var i = 0; i < value.length && i < 20; i++) {
            arr.push(scrub(value[i], depth + 1));
        }
        if (value.length > 20) {
            arr.push('[...' + (value.length - 20) + ' more]');
        }
        return arr;
    }
    var out = {};
    for (var key in value) {
        if (!value.hasOwnProperty(key)) {
            continue;
        }
        if (SECRET_KEYS[key]) {
            out[key] = value[key] ? '***redacted***' : '';
        } else {
            out[key] = scrub(value[key], depth + 1);
        }
    }
    return out;
}

function emit(level, stage, data) {
    if (!ENABLED) {
        return;
    }
    var entry = {
        t: new Date().toISOString(),
        level: level,
        stage: stage
    };
    if (typeof data !== 'undefined') {
        entry.data = scrub(data, 0);
    }
    console.log('[agent] ' + JSON.stringify(entry));
}

exports.info = function(stage, data) {
    emit('info', stage, data);
};

exports.warn = function(stage, data) {
    emit('warn', stage, data);
};

exports.error = function(stage, err) {
    if (err && err.message) {
        emit('error', stage, { message: err.message, code: err.code, status: err.status });
    } else {
        emit('error', stage, err);
    }
};

exports.scrub = scrub;
exports.enabled = ENABLED;
