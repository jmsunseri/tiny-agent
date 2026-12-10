/**
 * Route distance and duration, via the public FOSSGIS OSRM servers.
 *
 * The OSRM demo at router.project-osrm.org only returned driving speeds for
 * every profile in testing, so the walking and driving requests go to the
 * separate FOSSGIS OSRM instances. Both answer in the normal OSRM JSON shape:
 * routes[0].distance is metres and routes[0].duration is seconds.
 *
 * This is an alpha, keyless service with no SLA. The caller reports a route
 * failure as "Directions are unavailable right now." rather than estimating a
 * time. The provider is isolated here so a licensed routing API can replace it
 * without changing the directions tool or its reply.
 */

var http = require('./http');
var cache = require('./cache');

var BASE = 'https://routing.openstreetmap.de/';
var PROFILES = {
    walking: 'routed-foot',
    driving: 'routed-car'
};
var TIMEOUT_MS = 15000;
var UNAVAILABLE = 'Directions are unavailable right now.';

// OSRM here is static-road distance/duration with no traffic model, and a
// follow-up ("what about driving?") re-asks for the same endpoints, so
// cache successes briefly. Endpoints are rounded to about 110 m: GPS jitter
// inside that cell must not bust the cache, and the route difference across
// one cell is seconds at most.
var CACHE_KEY = 'ta.route';
var CACHE_TTL_MS = 10 * 60 * 1000;
var MAX_CACHE_ENTRIES = 8;

function rounded(value) {
    return Math.round(value * 1000) / 1000;
}

function routeCacheKey(profile, from, to) {
    return profile + '|' + rounded(from.lat) + ',' + rounded(from.lon) + '|' +
        rounded(to.lat) + ',' + rounded(lng(to));
}

function readRouteCache(key) {
    var entries = cache.readEntries(CACHE_KEY);
    var entry = entries[key];
    if (!entry || typeof entry.at !== 'number' ||
        typeof entry.distance !== 'number' || typeof entry.duration !== 'number') {
        return null;
    }
    if (Date.now() - entry.at > CACHE_TTL_MS) {
        delete entries[key];
        cache.writeEntries(CACHE_KEY, entries);
        return null;
    }
    return { distance: entry.distance, duration: entry.duration, profile: entry.profile, provider: entry.provider };
}

function writeRouteCache(key, found) {
    var entries = cache.readEntries(CACHE_KEY);
    entries[key] = {
        at: Date.now(),
        distance: found.distance,
        duration: found.duration,
        profile: found.profile,
        provider: found.provider
    };
    cache.evictOldest(entries, MAX_CACHE_ENTRIES);
    cache.writeEntries(CACHE_KEY, entries);
}

function lng(point) {
    return typeof point.lng === 'number' ? point.lng : point.lon;
}

function routeUrl(profile, from, to) {
    var server = PROFILES[profile] || PROFILES.walking;
    // FOSSGIS fixes the OSRM profile in each server name, so the URL segment
    // stays "driving" even for the foot server.
    return BASE + server + '/route/v1/driving/' +
        from.lon + ',' + from.lat + ';' + lng(to) + ',' + to.lat +
        '?overview=false&steps=false';
}

function failure(code, detail) {
    return {
        code: code,
        detail: detail || null,
        message: UNAVAILABLE
    };
}

exports.route = function(profile, from, to, callback) {
    var name = PROFILES[profile] ? profile : 'walking';
    var key = routeCacheKey(name, from, to);
    var cached = readRouteCache(key);
    if (cached) {
        callback(null, cached);
        return;
    }
    var url = routeUrl(profile, from, to);
    http.getJson(url, { 'Accept': 'application/json' }, TIMEOUT_MS, function(err, status, body, json) {
        if (err) {
            callback(failure('route-network', err.message || err.code));
            return;
        }
        if (status !== 200) {
            callback(failure('route-http', status));
            return;
        }
        if (!json || json.code !== 'Ok' || !json.routes || !json.routes.length) {
            callback(failure('route-empty', json && json.code));
            return;
        }
        var route = json.routes[0] || {};
        if (typeof route.distance !== 'number' || typeof route.duration !== 'number') {
            callback(failure('route-shape'));
            return;
        }
        var found = {
            distance: route.distance,
            duration: route.duration,
            profile: name,
            provider: 'OSRM/OpenStreetMap'
        };
        writeRouteCache(key, found);
        callback(null, found);
    });
};

exports.UNAVAILABLE = UNAVAILABLE;
