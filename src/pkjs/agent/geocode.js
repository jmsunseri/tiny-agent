/**
 * Place-name to coordinates, via Open-Meteo's keyless geocoding API.
 *
 * Weather still accepts a named place instead of "here", and this lookup lives
 * in one module so another tool can share it rather than duplicating the URL
 * and error shape.
 *
 * Open-Meteo is a city/area geocoder, not a POI search: "Taipei" resolves,
 * "Taipei 101" usually does not. Callers should describe the input as a place
 * or area, not a landmark.
 */

var http = require('./http');
var cache = require('./cache');
var util = require('./util');

// City coordinates are effectively static and a named-place weather turn
// otherwise re-geocodes on every ask, so cache successes for a week.
// Failures are not cached: a place the geocoder cannot find today may be
// findable tomorrow, and a transient outage must not stick.
var CACHE_KEY = 'ta.geocode';
var CACHE_TTL_MS = 7 * 24 * 60 * 1000;
var MAX_CACHE_ENTRIES = 16;

function languageTag(language) {
    return String(language || '').replace('_', '-').replace(/^\s+|\s+$/g, '') || 'en';
}

function cacheKey(query, language) {
    return util.normalized(query).toLowerCase() + '|' + languageTag(language);
}

function readCache(key) {
    var entries = cache.readEntries(CACHE_KEY);
    var entry = entries[key];
    if (!entry || typeof entry.at !== 'number' ||
        typeof entry.lat !== 'number' || typeof entry.lon !== 'number') {
        return null;
    }
    if (Date.now() - entry.at > CACHE_TTL_MS) {
        delete entries[key];
        cache.writeEntries(CACHE_KEY, entries);
        return null;
    }
    return { lat: entry.lat, lon: entry.lon, label: entry.label || '' };
}

function writeCache(key, place) {
    var entries = cache.readEntries(CACHE_KEY);
    entries[key] = { at: Date.now(), lat: place.lat, lon: place.lon, label: place.label };
    cache.evictOldest(entries, MAX_CACHE_ENTRIES);
    cache.writeEntries(CACHE_KEY, entries);
}

exports.resolve = function(query, language, callback) {
    if (typeof language === 'function') {
        callback = language;
        language = '';
    }
    var key = cacheKey(query, language);
    var cached = readCache(key);
    if (cached) {
        callback(null, cached);
        return;
    }
    var url = 'https://geocoding-api.open-meteo.com/v1/search?name=' +
        encodeURIComponent(query) + '&count=1&language=' +
        encodeURIComponent(languageTag(language)) + '&format=json';
    http.getJson(url, null, 15000, function(err, status, body, json) {
        if (err) {
            callback(err);
            return;
        }
        if (status !== 200) {
            callback({
                code: 'geocode-http',
                status: status,
                message: 'The place lookup failed. Try again in a moment.'
            });
            return;
        }
        if (!json || !json.results || !json.results.length) {
            callback({ code: 'no-place', message: 'I couldn\'t find that place.' });
            return;
        }
        var place = json.results[0] || {};
        if (typeof place.latitude !== 'number' || typeof place.longitude !== 'number') {
            callback({ code: 'no-place', message: 'I couldn\'t find that place.' });
            return;
        }
        var resolved = {
            lat: place.latitude,
            lon: place.longitude,
            label: place.name || String(query)
        };
        writeCache(key, resolved);
        callback(null, resolved);
    });
};

exports.CACHE_TTL_MS = CACHE_TTL_MS;
exports.MAX_CACHE_ENTRIES = MAX_CACHE_ENTRIES;
