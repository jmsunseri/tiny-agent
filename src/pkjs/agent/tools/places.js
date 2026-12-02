/**
 * Nearby businesses via Google Maps' own search endpoint.
 *
 * No API key: the request is made by PebbleKit JS on the user's phone, so the
 * traffic leaves from their own connection instead of one shared server that
 * would be rate-limited for everybody at once. The endpoint answers with the
 * same JSON the Maps page uses; there is no HTML or DOM involved, so it works
 * the same on Android's WebView and iOS's bare JavaScriptCore.
 *
 * The response is prefixed with `)]}'` and the places are packed into a nested
 * array with no field names. The offsets below are the contract; if Google
 * changes the layout, parsePlaces returns null and the caller reports that the
 * search failed rather than inventing places.
 */

var http = require('../http');
var geocode = require('../geocode');
var log = require('../log');
var location = require('../../location');

var MAX_RESULTS = 5;
var MAX_SYNTHESIS_RESULTS = 4;
// Roughly a 3 km box around the centre: enough for a walk or a short drive.
var SPAN_METERS = 3000;
var CACHE_TTL_MS = 10 * 60 * 1000;
var CACHE_PREFIX = 'places:';

// Google's mobile Maps client sends a browser-ish user agent. Some runtimes
// refuse to set User-Agent, and http.js ignores the failure; the request still
// works either way.
var HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 ' +
        '(KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
    'Accept': 'application/json'
};

function value(node) {
    for (var i = 1; i < arguments.length; i++) {
        if (node === null || typeof node === 'undefined') {
            return null;
        }
        node = node[arguments[i]];
    }
    return typeof node === 'undefined' ? null : node;
}

function isArray(value) {
    return Object.prototype.toString.call(value) === '[object Array]';
}

function numberOrNull(value) {
    if (typeof value === 'number' && isFinite(value)) {
        return value;
    }
    if (typeof value === 'string') {
        var digits = value.replace(/[^0-9.]/g, '');
        var parsed = parseFloat(digits);
        return isFinite(parsed) ? parsed : null;
    }
    return null;
}

function textOrNull(value) {
    return typeof value === 'string' && value ? value : null;
}

// `!4m12!1m3` opens the viewport envelope: 1d is its height in metres, 2d the
// centre longitude and 3d the centre latitude. The rest is the size of the
// result window and the request flags Maps itself sends.
function viewportPb(lat, lng, span) {
    return '!4m12!1m3!1d' + span + '!2d' + lng + '!3d' + lat +
        '!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!7i20!10b1';
}

function searchUrl(query, lat, lng, ctx) {
    var url = 'https://www.google.com/search?tbm=map' +
        '&q=' + encodeURIComponent(query) +
        '&pb=' + encodeURIComponent(viewportPb(lat, lng, SPAN_METERS));
    var locale = localeFor(ctx);
    if (locale) {
        url += '&hl=' + encodeURIComponent(locale.hl);
        if (locale.gl) {
            url += '&gl=' + encodeURIComponent(locale.gl);
        }
    }
    return url;
}

// Ask for place names in the user's language. The region code comes from the
// locale so "cafe" returns the same names the user would see in Maps.
function localeFor(ctx) {
    var code = String((ctx && ctx.language) || '').replace('_', '-');
    var match = code.match(/^([A-Za-z]{2,3})(?:-([A-Za-z]{2}))?$/);
    if (!match) {
        return null;
    }
    return { hl: code, gl: match[2] ? match[2].toUpperCase() : '' };
}

function parsePlaces(text) {
    if (!text) {
        return null;
    }
    // `)]}'\n` guards against JSON hijacking; the array starts at the first '['.
    var start = text.indexOf('[');
    if (start < 0) {
        return null;
    }
    var payload;
    try {
        payload = JSON.parse(text.slice(start));
    } catch (e) {
        return null;
    }
    var groups = value(payload, 0, 1);
    if (!isArray(groups)) {
        return null;
    }
    var out = [];
    for (var i = 0; i < groups.length; i++) {
        var item = value(groups[i], 14);
        if (!isArray(item)) {
            continue;
        }
        var name = textOrNull(value(item, 11));
        if (!name) {
            continue;
        }
        out.push({
            name: name,
            rating: numberOrNull(value(item, 4, 7)),
            reviews: numberOrNull(value(item, 4, 8)),
            categories: isArray(value(item, 13)) ? value(item, 13) : [],
            address: textOrNull(value(item, 39)),
            lat: numberOrNull(value(item, 9, 2)),
            lng: numberOrNull(value(item, 9, 3)),
            placeId: textOrNull(value(item, 10))
        });
    }
    return out;
}

function haversine(aLat, aLng, bLat, bLng) {
    var radius = 6371000;
    var rad = Math.PI / 180;
    var dLat = (bLat - aLat) * rad;
    var dLng = (bLng - aLng) * rad;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * radius * Math.asin(Math.sqrt(a));
}

// "240 m" reads better than "0.24 km" on a watch, and rounding to a metre stops
// the same shop reporting different distances between two searches.
function distanceText(meters) {
    if (typeof meters !== 'number' || !isFinite(meters)) {
        return '';
    }
    if (meters < 1000) {
        return Math.round(meters) + ' m';
    }
    return (Math.round(meters / 100) / 10) + ' km';
}

function cacheKey(query, lat, lng) {
    return CACHE_PREFIX + String(query).toLowerCase() + ':' +
        lat.toFixed(2) + ':' + lng.toFixed(2);
}

// Two lookups in the same ten minutes are a menu re-render, not a new question.
// Caching keeps a user from hammering the endpoint they share with nobody.
function readCache(query, lat, lng) {
    if (typeof localStorage === 'undefined') {
        return null;
    }
    try {
        var raw = localStorage.getItem(cacheKey(query, lat, lng));
        if (!raw) {
            return null;
        }
        var entry = JSON.parse(raw);
        if (!entry || !isArray(entry.places) || Date.now() - entry.at > CACHE_TTL_MS) {
            return null;
        }
        return entry.places;
    } catch (e) {
        return null;
    }
}

function writeCache(query, lat, lng, places) {
    if (typeof localStorage === 'undefined') {
        return;
    }
    try {
        localStorage.setItem(cacheKey(query, lat, lng), JSON.stringify({
            at: Date.now(),
            places: places
        }));
    } catch (e) {
        log.warn('places.cache-failed', e);
    }
}

function fetchPlaces(query, origin, ctx, callback) {
    var url = searchUrl(query, origin.lat, origin.lon, ctx);
    http.getText(url, HEADERS, 20000, function(err, status, text) {
        if (err) {
            callback(err);
            return;
        }
        if (status !== 200) {
            callback({
                code: 'places-status',
                message: 'The place search answered with an error. Try again in a moment.'
            });
            return;
        }
        var parsed = parsePlaces(text);
        if (!parsed) {
            // Usually a captcha or "unusual traffic" page instead of JSON.
            log.warn('places.unparsed', { status: status, length: text ? text.length : 0 });
            callback({
                code: 'places-unparsed',
                message: 'I couldn\'t read the place results. Try again in a moment.'
            });
            return;
        }
        callback(null, parsed);
    });
}

function measure(places, lat, lng) {
    var out = [];
    for (var i = 0; i < places.length; i++) {
        var place = places[i];
        var meters = null;
        if (typeof place.lat === 'number' && typeof place.lng === 'number') {
            meters = haversine(lat, lng, place.lat, place.lng);
        }
        place.meters = meters === null ? null : Math.round(meters);
        place.distance = distanceText(meters);
        out.push(place);
    }
    out.sort(function(a, b) {
        // A place with no coordinates cannot be called the closest one.
        var left = typeof a.meters === 'number' ? a.meters : Infinity;
        var right = typeof b.meters === 'number' ? b.meters : Infinity;
        return left - right;
    });
    return out;
}

function resolveOrigin(query, ctx, callback) {
    var wanted = String(query || '').replace(/^\s+|\s+$/g, '').replace(/^in\s+/i, '');
    var lower = wanted.toLowerCase();
    if (!wanted || lower === 'here' || lower === 'near me' || lower === 'my location' ||
        lower === 'current location') {
        if (ctx && ctx.locationError) {
            callback({
                code: 'no-location',
                message: ctx.locationError.message || 'I couldn\'t get your location. Or name an area.'
            });
            return;
        }
        location.request(function(error, pos) {
            if (error) {
                callback({
                    code: 'no-location',
                    message: error.message || 'I couldn\'t get your location. Or name an area.'
                });
                return;
            }
            callback(null, { lat: pos.lat, lon: pos.lon, label: 'your location' });
        });
        return;
    }
    geocode.resolve(wanted, function(error, place) {
        if (error) {
            callback(error);
            return;
        }
        callback(null, { lat: place.lat, lon: place.lon, label: place.label });
    });
}

function buildResult(query, origin, places) {
    var top = places.slice(0, MAX_RESULTS);
    return {
        query: query,
        location: origin.label,
        count: places.length,
        places: top
    };
}

function run(args, ctx, callback) {
    args = args || {};
    var query = String(args.query || '').replace(/^\s+|\s+$/g, '');
    if (!query) {
        callback({ ok: false, error: 'What should I look for nearby?' });
        return;
    }
    resolveOrigin(args.location, ctx, function(err, origin) {
        if (err) {
            callback({ ok: false, error: err.message || 'I couldn\'t work out where to look.' });
            return;
        }
        var cached = readCache(query, origin.lat, origin.lon);
        if (cached) {
            log.info('places.cache-hit', { query: query, count: cached.length });
            callback({ ok: true, data: buildResult(query, origin, cached), text: null });
            return;
        }
        fetchPlaces(query, origin, ctx, function(fetchErr, places) {
            if (fetchErr) {
                callback({ ok: false, error: fetchErr.message || 'The place search didn\'t answer.' });
                return;
            }
            var measured = measure(places, origin.lat, origin.lon);
            writeCache(query, origin.lat, origin.lon, measured);
            log.info('places.result', { query: query, count: measured.length });
            callback({ ok: true, data: buildResult(query, origin, measured), text: null });
        });
    });
}

exports.nearby = {
    name: 'nearby',
    description: 'Businesses and services near the user, such as coffee, food, a pharmacy, a bank or a shop, with distance and rating.',
    criteria: 'Finding a business or service near the user and how far away it is, for example "where can I get coffee", "nearest pharmacy", "any ramen around here", or "what is near me". Use this when the request is about places to go. Do not use it for facts about a place, the weather, or directions between two named points.',
    fields: {
        query: {
            type: 'text',
            instructions: 'What to look for, as a short search term: "coffee", "pharmacy", "ramen". Not a place name.'
        },
        location: {
            type: 'text',
            instructions: 'The area or landmark to search around, exactly as the user said it. Leave it out when they mean where they are now.'
        }
    },
    required: ['query'],
    requiresKeys: [],
    synthesisData: function(result) {
        var data = result.data || {};
        return {
            query: data.query,
            location: data.location,
            places: (data.places || []).slice(0, MAX_SYNTHESIS_RESULTS)
        };
    },
    synthesisNote: 'Lead with the closest place and include its distance. Do not mention places that are not in the result, and do not invent ratings.',
    thought: function() {
        return 'Looking nearby...';
    },
    run: run
};

exports.parsePlaces = parsePlaces;
exports.viewportPb = viewportPb;
exports.searchUrl = searchUrl;
exports.distanceText = distanceText;
exports.measure = measure;
exports.localeFor = localeFor;
