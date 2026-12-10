/**
 * The localStorage entry cache page reads and place lookups share:
 * a JSON object keyed by string, values stamped with `at`, oldest
 * entries evicted past a cap. Callers own their key, TTL, and entry
 * shape; a failed write is an optimisation failure, never a turn
 * failure (callers may log it via onError).
 */

var util = require('./util');

function readEntries(key) {
    var store = util.storage();
    if (!store) {
        return {};
    }
    try {
        var raw = store.getItem(key);
        var parsed = raw ? JSON.parse(raw) : {};
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
        return {};
    }
}

function writeEntries(key, entries, onError) {
    var store = util.storage();
    if (!store) {
        return;
    }
    try {
        store.setItem(key, JSON.stringify(entries));
    } catch (e) {
        if (onError) {
            onError(e);
        }
    }
}

function evictOldest(entries, maxEntries) {
    var keys = Object.keys(entries);
    if (keys.length <= maxEntries) {
        return entries;
    }
    keys.sort(function(a, b) {
        var left = entries[a] && typeof entries[a].at === 'number' ? entries[a].at : 0;
        var right = entries[b] && typeof entries[b].at === 'number' ? entries[b].at : 0;
        return left - right;
    });
    while (keys.length > maxEntries) {
        delete entries[keys.shift()];
    }
    return entries;
}

exports.readEntries = readEntries;
exports.writeEntries = writeEntries;
exports.evictOldest = evictOldest;
