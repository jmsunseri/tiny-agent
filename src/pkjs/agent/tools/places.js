/**
 * Nearby businesses via Google Maps' own search endpoint.
 *
 * This is an alpha feature and is off unless NEARBY_ALPHA is enabled in Clay.
 * Google's endpoint is undocumented and unlicensed for this use, so it can be
 * throttled, captcha'd, or changed without notice. Every Google failure is
 * reported to the user as "Locations are unavailable right now." rather than
 * inventing a result.
 *
 * The request only ever searches around the phone's current location. Named
 * cities, landmarks and addresses are deliberately out of scope; walking and
 * driving summaries live in the separate directions tool. The location and the
 * search term leave the phone and go to Google, so the Clay toggle carries the
 * disclosure and the reply carries a Google Maps attribution.
 *
 * The response is prefixed with `)]}'` and the places are packed into a nested
 * array with no field names. The offsets below are the contract; if Google
 * changes the layout, parsePlaces returns null and the caller reports that the
 * search failed rather than inventing places.
 */

var http = require('../http');
var history = require('../history');
var log = require('../log');
var settings = require('../settings');
var text = require('../text');
var location = require('../../location');
var replies = require('../replies');

var MAX_RESULTS = 5;
var MAX_SYNTHESIS_RESULTS = 4;
// Roughly a 3 km box around the centre: enough for a walk or a short drive.
var SPAN_METERS = 3000;
var CACHE_KEY = 'ta.places';
var CACHE_TTL_MS = 10 * 60 * 1000;
var MAX_CACHE_ENTRIES = 8;
// Location can take up to 12s, and the watch gives the whole turn 30s. A
// 15s fetch leaves room for the location fix without adding a second timeout.
var FETCH_TIMEOUT_MS = 15000;
// A business this close is a better description than a city name. Further
// away, its address still gives us the containing city or district.
var LOCALITY_RADIUS_METERS = 100;
var CURRENT_QUERY = 'places';
var ATTRIBUTION = 'courtesy Google Maps';
var UNAVAILABLE = 'Locations are unavailable right now.';
var OFF_MESSAGE = 'Location services are currently off. Turn on in settings.';

// No spoofed browser identity: the endpoint answered without one in testing.
// If Google starts requiring a browser UA, the request fails and the user gets
// the standard unavailable reply.
var HEADERS = {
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

function cleanOrNull(value) {
    if (typeof value !== 'string' || !value) {
        return null;
    }
    var cleaned = text.clean(value);
    return cleaned || null;
}

function cleanList(value) {
    var out = [];
    if (!isArray(value)) {
        return out;
    }
    for (var i = 0; i < value.length; i++) {
        var item = cleanOrNull(value[i]);
        if (item) {
            out.push(item);
        }
    }
    return out;
}

// `!4m12!1m3` opens the viewport envelope: 1d is its height in metres, 2d the
// centre longitude and 3d the centre latitude. The rest is the size of the
// result window and the request flags Maps itself sends.
function viewportPb(lat, lng, span) {
    return '!4m12!1m3!1d' + span + '!2d' + lng + '!3d' + lat +
        '!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1!7i20!10b1';
}

function deviceLanguage() {
    try {
        if (typeof navigator !== 'undefined' && navigator && navigator.language) {
            return navigator.language;
        }
    } catch (e) {}
    try {
        if (typeof Pebble !== 'undefined' && Pebble &&
            typeof Pebble.getActiveWatchInfo === 'function') {
            var info = Pebble.getActiveWatchInfo();
            if (info && info.language) {
                return info.language;
            }
        }
    } catch (e) {}
    return '';
}

function localeFor(ctx) {
    var explicit = String((ctx && ctx.language) || '').replace(/^\s+|\s+$/g, '');
    var code = String(explicit || deviceLanguage()).replace('_', '-');
    var match = code.match(/^([A-Za-z]{2,3})(?:-([A-Za-z]{2}))?$/);
    if (!match) {
        return null;
    }
    return { hl: code, gl: match[2] ? match[2].toUpperCase() : '' };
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

function parsePlaces(body) {
    if (!body) {
        return null;
    }
    // `)]}'\n` guards against JSON hijacking; the array starts at the first '['.
    var start = body.indexOf('[');
    if (start < 0) {
        return null;
    }
    var payload;
    try {
        payload = JSON.parse(body.slice(start));
    } catch (e) {
        return null;
    }
    var groups = value(payload, 0, 1);
    if (!isArray(groups)) {
        return null;
    }
    var out = [];
    var seen = Object.create(null);
    for (var i = 0; i < groups.length; i++) {
        var item = value(groups[i], 14);
        if (!isArray(item)) {
            continue;
        }
        var name = cleanOrNull(value(item, 11));
        if (!name) {
            continue;
        }
        var address = cleanOrNull(value(item, 39));
        var street = cleanOrNull(value(item, 82, 1)) || cleanOrNull(value(item, 82, 2));
        var area = cleanOrNull(value(item, 166));
        var city = cleanOrNull(value(item, 183, 1, 5));
        var placeId = cleanOrNull(value(item, 10));
        var identity = placeId || name + '|' + (address || '');
        if (seen[identity]) {
            continue;
        }
        seen[identity] = true;
        out.push({
            name: name,
            reviews: numberOrNull(value(item, 4, 8)),
            categories: cleanList(value(item, 13)),
            address: address,
            street: street,
            area: area,
            city: city,
            lat: numberOrNull(value(item, 9, 2)),
            lng: numberOrNull(value(item, 9, 3)),
            placeId: placeId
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
// the same shop reporting different distances between two searches. Imperial
// users get feet and miles because UNIT_PREFERENCE already promises that.
function distanceText(meters, units) {
    if (typeof meters !== 'number' || !isFinite(meters)) {
        return '';
    }
    if (units === 'imperial') {
        var feet = meters * 3.28084;
        if (feet < 1000) {
            return Math.round(feet) + ' ft';
        }
        return (Math.round(meters / 160.9344) / 10) + ' mi';
    }
    var rounded = Math.round(meters);
    if (rounded < 1000) {
        return rounded + ' m';
    }
    return (Math.round(meters / 100) / 10) + ' km';
}

function cacheKey(query, lat, lng, language, units) {
    return String(query).toLowerCase() + ':' +
        lat.toFixed(2) + ':' + lng.toFixed(2) + ':' +
        String(language || '').toLowerCase() + ':' +
        String(units || 'metric').toLowerCase();
}

function storage() {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage;
    } catch (e) {
        return null;
    }
}

function readCacheStore() {
    var store = storage();
    if (!store) {
        return {};
    }
    try {
        var raw = store.getItem(CACHE_KEY);
        var parsed = raw ? JSON.parse(raw) : {};
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
        return {};
    }
}

function writeCacheStore(entries) {
    var store = storage();
    if (!store) {
        return;
    }
    try {
        store.setItem(CACHE_KEY, JSON.stringify(entries));
    } catch (e) {
        log.warn('places.cache-failed', e);
    }
}

// Two lookups in the same ten minutes are a menu re-render, not a new question.
function readCache(query, lat, lng, language, units) {
    var entries = readCacheStore();
    var key = cacheKey(query, lat, lng, language, units);
    var entry = entries[key];
    if (!entry || !isArray(entry.places) || typeof entry.at !== 'number') {
        if (entry) {
            delete entries[key];
            writeCacheStore(entries);
        }
        return null;
    }
    if (Date.now() - entry.at > CACHE_TTL_MS) {
        delete entries[key];
        writeCacheStore(entries);
        return null;
    }
    return entry.places;
}

function writeCache(query, lat, lng, language, units, places) {
    var entries = readCacheStore();
    var key = cacheKey(query, lat, lng, language, units);
    entries[key] = {
        at: Date.now(),
        places: places
    };
    var keys = Object.keys(entries);
    keys.sort(function(a, b) {
        var left = entries[a] && typeof entries[a].at === 'number' ? entries[a].at : 0;
        var right = entries[b] && typeof entries[b].at === 'number' ? entries[b].at : 0;
        return left - right;
    });
    while (keys.length > MAX_CACHE_ENTRIES) {
        delete entries[keys.shift()];
    }
    writeCacheStore(entries);
}

function unavailable(reason, detail) {
    log.warn('places.unavailable', { reason: reason, detail: detail || null });
    return {
        code: 'places-unavailable',
        message: UNAVAILABLE
    };
}

function fetchPlaces(query, origin, ctx, callback) {
    var url = searchUrl(query, origin.lat, origin.lon, ctx);
    http.getText(url, HEADERS, FETCH_TIMEOUT_MS, function(err, status, body) {
        if (err) {
            callback(unavailable('network', err.message || err.code));
            return;
        }
        if (status !== 200) {
            callback(unavailable('status', status));
            return;
        }
        var parsed = parsePlaces(body);
        if (!parsed) {
            // Usually a captcha or "unusual traffic" page instead of JSON.
            callback(unavailable('unparsed', body ? body.length : 0));
            return;
        }
        callback(null, parsed);
    });
}

// A second identical question while the first request is in flight joins the
// first one instead of sending Google another request.
var pending = {};

function fetchShared(query, origin, ctx, callback) {
    var key = cacheKey(query, origin.lat, origin.lon, ctx && ctx.language, ctx && ctx.units);
    if (pending[key]) {
        pending[key].push(callback);
        return;
    }
    pending[key] = [callback];
    fetchPlaces(query, origin, ctx, function(err, places) {
        var callbacks = pending[key] || [];
        delete pending[key];
        for (var i = 0; i < callbacks.length; i++) {
            callbacks[i](err, places);
        }
    });
}

function measure(places, lat, lng, units) {
    var out = [];
    for (var i = 0; i < places.length; i++) {
        var place = places[i];
        var meters = null;
        if (typeof place.lat === 'number' && typeof place.lng === 'number') {
            meters = haversine(lat, lng, place.lat, place.lng);
        }
        place.meters = meters === null ? null : Math.round(meters);
        place.distance = distanceText(meters, units);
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

function resolveOrigin(ctx, callback) {
    if (ctx && ctx.locationError) {
        callback({
            code: 'no-location',
            message: ctx.locationError.message || UNAVAILABLE
        });
        return;
    }
    location.request(function(error, pos) {
        if (error) {
            callback({
                code: 'no-location',
                message: error.message || UNAVAILABLE
            });
            return;
        }
        callback(null, { lat: pos.lat, lon: pos.lon, label: 'your location' });
    });
}

function rememberPlace(ctx, query, places) {
    if (ctx && typeof ctx.cancelled === 'function' && ctx.cancelled()) {
        return;
    }
    var place = places && places[0];
    if (!place || typeof place.lat !== 'number' || typeof place.lng !== 'number') {
        history.clearPlaceFact();
        return;
    }
    history.setPlaceFact({
        name: place.name,
        address: place.address,
        street: place.street,
        lat: place.lat,
        lng: place.lng,
        query: query,
        attribution: ATTRIBUTION,
        at: Date.now()
    });
}

function buildResult(query, origin, places) {
    var top = places.slice(0, MAX_RESULTS);
    return {
        query: query,
        location: origin.label || 'your location',
        count: places.length,
        attribution: ATTRIBUTION,
        places: top
    };
}

function coordsText(origin) {
    return origin.lat.toFixed(4) + ', ' + origin.lon.toFixed(4);
}

// There is no reverse-geocode endpoint behind the Google Maps search the app
// already uses. The nearest result still gives us a real street address and
// its containing city/district, so use that: a close business names the spot,
// a distant one falls back to its city. No second provider, no chat model.
function currentLocation(ctx, callback) {
    resolveOrigin(ctx, function(err, origin) {
        if (err) {
            callback({ ok: false, error: err.message || UNAVAILABLE });
            return;
        }
        fetchShared(CURRENT_QUERY, origin, ctx, function(fetchErr, places) {
            if (fetchErr) {
                callback({ ok: false, error: fetchErr.message || UNAVAILABLE });
                return;
            }
            var measured = measure(places, origin.lat, origin.lon, ctx && ctx.units);
            var nearest = measured[0] || null;
            log.info('location.current', {
                nearest: nearest && nearest.name,
                meters: nearest && nearest.meters,
                city: nearest && nearest.city
            });
            callback({
                ok: true,
                data: {
                    mode: 'current',
                    location: origin.label || 'your location',
                    place: nearest,
                    coords: coordsText(origin),
                    radius_meters: LOCALITY_RADIUS_METERS,
                    attribution: ATTRIBUTION
                },
                text: null
            });
        });
    });
}

function run(args, ctx, callback) {
    args = args || {};
    // The tool stays visible to Clef when the alpha is off so both "where am
    // I" and "nearest coffee" get the same deterministic off message instead
    // of falling through to chat or web search.
    if (!settings.getBoolean('NEARBY_ALPHA', false)) {
        callback({ ok: false, error: OFF_MESSAGE });
        return;
    }
    // Clairic classifies the request kind. The tool does not inspect the
    // natural-language prompt for words such as "open" or "directions": those
    // are the extractor's job, and a language regex would only work in English.
    var mode = String(args.mode || 'nearby');
    if (mode === 'current') {
        currentLocation(ctx, callback);
        return;
    }
    if (mode === 'named_place') {
        callback({ ok: false, error: 'I can only look near you right now.' });
        return;
    }
    if (mode === 'opening_hours' || mode === 'directions') {
        callback({ ok: false, error: 'I can only find nearby places, not opening hours or directions.' });
        return;
    }
    var query = String(args.query || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    if (!query) {
        callback({ ok: false, error: 'What should I look for nearby?' });
        return;
    }
    resolveOrigin(ctx, function(err, origin) {
        if (err) {
            callback({ ok: false, error: err.message || UNAVAILABLE });
            return;
        }
        var cached = readCache(query, origin.lat, origin.lon, ctx && ctx.language, ctx && ctx.units);
        if (cached) {
            log.info('places.cache-hit', { query: query, count: cached.length });
            rememberPlace(ctx, query, cached);
            callback({ ok: true, data: buildResult(query, origin, cached), text: null });
            return;
        }
        fetchShared(query, origin, ctx, function(fetchErr, places) {
            if (fetchErr) {
                callback({ ok: false, error: fetchErr.message || UNAVAILABLE });
                return;
            }
            var measured = measure(places, origin.lat, origin.lon, ctx && ctx.units);
            writeCache(query, origin.lat, origin.lon, ctx && ctx.language, ctx && ctx.units, measured);
            rememberPlace(ctx, query, measured);
            log.info('places.result', { query: query, count: measured.length });
            callback({ ok: true, data: buildResult(query, origin, measured), text: null });
        });
    });
}

function placesText(result) {
    var data = result.data || {};
    var places = data.places || [];
    var what = text.clean(data.query) || 'places';
    if (!places.length) {
        return replies.noPlaces(what);
    }
    var parts = [];
    for (var i = 0; i < places.length && i < 3; i++) {
        var place = places[i];
        var name = text.clean(place.name);
        if (!name) {
            continue;
        }
        var street = text.clean(place.street) || text.clean(place.address);
        var where = street ? ' @ ' + street : '';
        parts.push(name + ', ' + (place.distance || 'nearby') + where);
    }
    if (!parts.length) {
        return replies.noPlaces(what);
    }
    return parts.join('; ') + '.';
}

function currentLocationText(result) {
    var data = result.data || {};
    var place = data.place;
    var meters = place && typeof place.meters === 'number' ? place.meters : null;
    var radius = typeof data.radius_meters === 'number' ? data.radius_meters : 100;
    if (place && meters !== null && meters <= radius) {
        var name = text.clean(place.name);
        var address = text.clean(place.address);
        if (name && address) {
            return 'You\'re near ' + name + ', ' + address + '.';
        }
        if (address) {
            return 'You\'re near ' + address + '.';
        }
    }
    var city = text.clean(place && (place.city || place.area));
    if (city) {
        return 'You\'re in ' + city + '.';
    }
    var fallbackAddress = text.clean(place && place.address);
    if (fallbackAddress) {
        return 'You\'re near ' + fallbackAddress + '.';
    }
    if (data.coords) {
        return 'You\'re at ' + data.coords + '.';
    }
    return 'I couldn\'t find a nearby place to describe your location.';
}

exports.location = {
    name: 'location',
    description: 'Location services for where the user is now: their current city, neighbourhood, or address, and businesses and services near them with distance and street address. Experimental.',
    criteria: 'Location services for where the user is now: their current city, neighbourhood, address, or coordinates, and businesses, services, or places near them such as coffee, food, a pharmacy, a bank, or a shop, with distance and street address. Use this when the user asks where they are, what city or area they are in, what is near them, or to find a business or service around their current location. Do not use it for directions or navigation, for opening hours or whether a place is open now, for facts about a place, or for the weather. Never use it when the request names a city, neighbourhood, landmark, or address such as "coffee in Taipei"; this tool cannot search a named place.',
    fields: {
        query: {
            type: 'text',
            acceptGrounded: true,
            instructions: 'The business, brand, or service type to search for, as a short term: "coffee", "pharmacy", "ramen", or "Starbucks". A business or brand name is allowed. Do not put a city, neighbourhood, landmark, or street address here. Leave empty when the user gives no type, as in a bare "what is near me", or when they are asking where they are.'
        },
        mode: {
            type: 'enum',
            enum: ['current', 'nearby', 'named_place', 'opening_hours', 'directions'],
            instructions: 'Classify the request. Use current when the user asks where they are, their current city, neighbourhood, or address, or their current location. Use nearby for a business or service around where the user is now. Use named_place if the user names a city, neighbourhood, landmark, or street address to search around. Use opening_hours if the user asks whether a place is open or when it opens or closes. Use directions if the user asks how to get somewhere or for navigation.'
        }
    },
    required: [],
    requiresKeys: [],
    // The deterministic template keeps the distance formatting and the Google
    // attribution consistent. The model should not rewrite a list of shops.
    noSynthesis: true,
    synthesisData: function(result) {
        var data = result.data || {};
        var places = [];
        var source = data.places || [];
        for (var i = 0; i < source.length && i < MAX_SYNTHESIS_RESULTS; i++) {
            var place = source[i] || {};
            places.push({
                name: place.name,
                distance: place.distance,
                categories: place.categories,
                address: place.address,
                street: place.street
            });
        }
        return {
            query: data.query,
            location: data.location,
            places: places,
            attribution: data.attribution
        };
    },
    synthesisNote: 'Lead with the closest place and include its distance. Do not mention places that are not in the result. Do not add an attribution; the app adds it separately.',
    formatResult: function(result) {
        var data = result.data || {};
        if (data.mode === 'current') {
            return {
                text: currentLocationText(result),
                attribution: data.attribution || ''
            };
        }
        var hasPlaces = data.places && data.places.length;
        return {
            text: placesText(result),
            attribution: hasPlaces ? (data.attribution || '') : ''
        };
    },
    thought: function() {
        return replies.progress('Looking nearby');
    },
    run: run
};

exports.ATTRIBUTION = ATTRIBUTION;
exports.UNAVAILABLE = UNAVAILABLE;
exports.OFF_MESSAGE = OFF_MESSAGE;
exports.CURRENT_QUERY = CURRENT_QUERY;
exports.LOCALITY_RADIUS_METERS = LOCALITY_RADIUS_METERS;
exports.currentLocation = currentLocation;
exports.parsePlaces = parsePlaces;
exports.viewportPb = viewportPb;
exports.searchUrl = searchUrl;
exports.distanceText = distanceText;
exports.measure = measure;
exports.localeFor = localeFor;
exports.cacheKey = cacheKey;
exports.MAX_CACHE_ENTRIES = MAX_CACHE_ENTRIES;