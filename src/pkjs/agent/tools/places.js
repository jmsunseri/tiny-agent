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
var util = require('../util');
var replies = require('../replies');
var cache = require('../cache');

var MAX_RESULTS = 5;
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

// Field 203 is the hours block. [0] holds seven day rows starting with today,
// each `[dayName, weekday, date, [[text, [[openH, openM], [closeH, closeM]]],
// ...]]`, so a split shift is two entries and a 24-hour day is the text
// "Open 24 hours". [1] is today's summary, whose [4] (or [5]) is the status
// line Maps itself shows, such as "Open · Closes 2 AM" or "Closed · Opens
// 11 AM". Both are already localized and formatted by Google, so they are
// shown exactly as they arrive and never re-parsed; a missing block means
// hours are unknown, not a guess.
function dayRanges(day) {
    var ranges = value(day, 3);
    if (!isArray(ranges)) {
        return '';
    }
    var out = [];
    for (var i = 0; i < ranges.length; i++) {
        var label = cleanOrNull(value(ranges[i], 0));
        if (label) {
            out.push(label);
        }
    }
    return out.join(', ');
}

function parseHours(node) {
    if (!isArray(node)) {
        return null;
    }
    var days = value(node, 0);
    var today = isArray(days) && days.length ? dayRanges(days[0]) : '';
    var status = cleanOrNull(value(node, 1, 4, 0)) || cleanOrNull(value(node, 1, 5, 0));
    if (!today && !status) {
        return null;
    }
    return {
        today: today,
        status: status
    };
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
            placeId: placeId,
            hours: parseHours(value(item, 203))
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

function readCacheStore() {
    return cache.readEntries(CACHE_KEY);
}

function writeCacheStore(entries) {
    cache.writeEntries(CACHE_KEY, entries, function(e) {
        log.warn('places.cache-failed', e);
    });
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
    cache.evictOldest(entries, MAX_CACHE_ENTRIES);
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
    util.withPosition(ctx, function(error, pos) {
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
        distance: place.distance || '',
        meters: typeof place.meters === 'number' ? place.meters : null,
        hours: place.hours || null,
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
        // The current-location query shares the nearby cache. Distances are
        // re-measured from this turn's origin below, so a cached hit still
        // reports where the places are from here now; the cache key rounds
        // the origin to about a kilometre, bounding how stale they can be.
        var cached = readCache(CURRENT_QUERY, origin.lat, origin.lon,
            ctx && ctx.language, ctx && ctx.units);
        if (cached) {
            answer(measure(cached, origin.lat, origin.lon, ctx && ctx.units));
            return;
        }
        fetchShared(CURRENT_QUERY, origin, ctx, function(fetchErr, places) {
            if (fetchErr) {
                callback({ ok: false, error: fetchErr.message || UNAVAILABLE });
                return;
            }
            var measured = measure(places, origin.lat, origin.lon, ctx && ctx.units);
            writeCache(CURRENT_QUERY, origin.lat, origin.lon,
                ctx && ctx.language, ctx && ctx.units, measured);
            answer(measured);
        });

        function answer(measured) {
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
        }
    });
}

function searchTerm(args) {
    return String(args.query || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
}

// One nearby fetch shared by the list and the opening-hours answers: same
// origin, same cache, same measured order, same remembered place.
function lookup(query, ctx, build, callback) {
    resolveOrigin(ctx, function(err, origin) {
        if (err) {
            callback({ ok: false, error: err.message || UNAVAILABLE });
            return;
        }
        var cached = readCache(query, origin.lat, origin.lon, ctx && ctx.language, ctx && ctx.units);
        if (cached) {
            log.info('places.cache-hit', { query: query, count: cached.length });
            rememberPlace(ctx, query, cached);
            callback(build(query, origin, cached));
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
            callback(build(query, origin, measured));
        });
    });
}

function nearbyBuild(query, origin, places) {
    return { ok: true, data: buildResult(query, origin, places), text: null };
}

// Opening hours are answered from the same search: the closest matching
// business is the one the user is asking about, and its hours come from the
// payload. Only the closest is returned, so a wrong branch cannot be quoted.
// Google still matches a business named in another city, so the distance is
// dropped when it falls outside the search box: "2097.7 km" is noise on a
// watch, and the name the user gave is the identification that matters.
function hoursResult(place, query, origin) {
    var near = typeof place.meters === 'number' && place.meters <= SPAN_METERS;
    return {
        ok: true,
        text: null,
        data: {
            mode: 'hours',
            query: query || text.clean(place.query) || text.clean(place.name),
            location: (origin && origin.label) || 'your location',
            attribution: ATTRIBUTION,
            place: {
                name: place.name,
                address: place.address,
                street: place.street,
                distance: near ? place.distance : '',
                meters: near ? place.meters : null,
                hours: place.hours || null
            }
        }
    };
}

function hoursBuild(query, origin, places) {
    var place = places && places[0];
    if (!place) {
        return { ok: false, error: 'I couldn\'t find ' + query + ' near you.' };
    }
    return hoursResult(place, query, origin);
}

// A follow-up such as "what time does it close" names no place: it points at
// the one just shown, which is what the place fact from the previous turn
// holds. Answering from the fact needs no second search and cannot drift to a
// different branch. A resolved reference or an explicit query covers a place
// the fact does not describe.
function hoursLookup(args, ctx, callback) {
    var query = searchTerm(args);
    var fact = history.getPlaceFact();
    var known = fact && fact.hours && text.clean(fact.name);
    if (known && (!query || text.clean(fact.name) === query || text.clean(fact.query) === query)) {
        callback(hoursResult(fact));
        return;
    }
    if (!query && fact && text.clean(fact.name)) {
        query = text.clean(fact.name);
    }
    if (!query) {
        query = searchTerm({ query: ctx && ctx.resolvedFacts && ctx.resolvedFacts.reference });
    }
    if (!query) {
        callback({ ok: false, error: 'Which place should I check?' });
        return;
    }
    lookup(query, ctx, hoursBuild, callback);
}

// "What's its address?" names no place: it points at the one just shown, which
// is exactly what the place fact from the last lookup holds. Answering from
// the fact needs no network and cannot drift to another restaurant. A resolved
// reference or an explicit query covers a place the fact does not describe.
function addressResult(place) {
    return {
        ok: true,
        text: null,
        data: {
            mode: 'address',
            query: text.clean(place.name),
            attribution: ATTRIBUTION,
            place: {
                name: place.name,
                street: place.street,
                address: place.address,
                distance: '',
                meters: null
            }
        }
    };
}

function addressBuild(query, origin, places) {
    var place = places && places[0];
    if (!place) {
        return { ok: false, error: 'I couldn\'t find ' + query + ' near you.' };
    }
    var near = typeof place.meters === 'number' && place.meters <= SPAN_METERS;
    var result = addressResult(place);
    result.data.place.distance = near ? place.distance : '';
    result.data.place.meters = near ? place.meters : null;
    return result;
}

function addressLookup(args, ctx, callback) {
    var fact = history.getPlaceFact();
    var known = fact && (cleanOrNull(fact.street) || cleanOrNull(fact.address));
    var query = searchTerm(args);
    if (!query && known) {
        callback(addressResult(fact));
        return;
    }
    if (!query) {
        query = searchTerm({ query: ctx && ctx.resolvedFacts && ctx.resolvedFacts.reference });
    }
    if (!query) {
        callback({ ok: false, error: 'Which place should I get the address for?' });
        return;
    }
    // The fact already describes this place when the request repeats its name
    // or the search term that found it, so no second lookup is needed.
    if (known && (text.clean(fact.name) === query || text.clean(fact.query) === query)) {
        callback(addressResult(fact));
        return;
    }
    lookup(query, ctx, addressBuild, callback);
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
    if (mode === 'directions') {
        callback({ ok: false, error: 'I can only find nearby places, not directions.' });
        return;
    }
    var query = searchTerm(args);
    if (mode === 'opening_hours') {
        hoursLookup(args, ctx, callback);
        return;
    }
    if (mode === 'address') {
        addressLookup(args, ctx, callback);
        return;
    }
    if (!query) {
        callback({ ok: false, error: 'What should I look for nearby?' });
        return;
    }
    lookup(query, ctx, nearbyBuild, callback);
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
    return parts.join(' • ') + '.';
}

// The status line Maps shows today already reads as an answer ("Open · Closes
// 10 PM", "Closed · Opens 11 AM"), so it is used as it arrives. It names only
// the next transition though: while a place is open it says when the place
// closes and never when it opened, so the day's own ranges follow it unless
// they repeat it. A place with no status line still has its day ranges; a
// place with neither is reported as unknown rather than guessed.
function hoursText(result) {
    var data = result.data || {};
    var place = data.place;
    if (!place) {
        return replies.noPlaces(text.clean(data.query) || 'places');
    }
    var name = text.clean(place.name) || 'That place';
    var hours = place.hours || {};
    var status = text.clean(hours.status);
    var today = text.clean(hours.today);
    var where = text.clean(place.distance) ? ', ' + text.clean(place.distance) : '';
    if (status) {
        var ranges = today && today !== status ? ' Today ' + today + '.' : '';
        return name + where + '. ' + status + '.' + ranges;
    }
    if (today) {
        return name + where + '. Today ' + today + '.';
    }
    return 'I don\'t have opening hours for ' + name + '.';
}

// The address answer is the place and its street, both already from Maps.
function addressText(result) {
    var data = result.data || {};
    var place = data.place;
    if (!place) {
        return replies.noPlaces(text.clean(data.query) || 'places');
    }
    var name = text.clean(place.name) || 'That place';
    var where = text.clean(place.street) || text.clean(place.address);
    if (!where) {
        return 'I don\'t have the address for ' + name + '.';
    }
    return name + ' @ ' + where + '.';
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
    description: 'Location services for where the user is now: their current city, neighbourhood, or address, and businesses and services near them with distance, street address, and opening hours. Experimental.',
    criteria: 'Location services for where the user is now: their current city, neighbourhood, address, or coordinates, and businesses, services, or places near them such as coffee, food, a pharmacy, a bank, or a shop, with distance, street address, and today\'s opening hours. Use this when the user asks where they are, what city or area they are in, what is near them, to find a business or service around their current location, whether a named business or a place near them is open now or when it opens or closes, or the street address of the place they were just shown. Do not use it for directions or navigation, for facts about a place other than opening hours or its address, or for the weather. Never use it when the request names a city, neighbourhood, landmark, or address such as "coffee in Taipei"; this tool searches for a business, not around a named area.',
    fields: {
        query: {
            type: 'text',
            acceptGrounded: true,
            instructions: 'The business, brand, or service type to search for, as a short term: "coffee", "pharmacy", "ramen", or "Starbucks". A business or brand name is allowed, and opening-hours questions put the business name here. Do not put a city, neighbourhood, landmark, or street address here. Leave empty when the user gives no type, as in a bare "what is near me", when they are asking where they are, or when they are asking about the place just shown, such as "what time does it close" or "what\'s its address".'
        },
        mode: {
            type: 'enum',
            enum: ['current', 'nearby', 'named_place', 'opening_hours', 'address', 'directions'],
            instructions: 'Classify the request. Use current when the user asks where they are, their current city, neighbourhood, or address, or their current location. Use nearby for a business or service around where they are now. Use named_place if the user names a city, neighbourhood, landmark, or street address to search around. Use opening_hours if the user asks whether a place is open or when it opens or closes, including about the place just shown. Use address if the user asks for the street address of the place just shown, such as "what is its address" or "where is that". Use directions if the user asks how to get somewhere or for navigation.'
        }
    },
    required: [],
    requiresKeys: [],
    // The deterministic template keeps the distance formatting and the Google
    // attribution consistent. The model should not rewrite a list of shops.
    noSynthesis: true,
    formatResult: function(result) {
        var data = result.data || {};
        if (data.mode === 'current') {
            return {
                text: currentLocationText(result),
                attribution: data.attribution || ''
            };
        }
        if (data.mode === 'hours') {
            return {
                text: hoursText(result),
                attribution: data.place ? (data.attribution || '') : ''
            };
        }
        if (data.mode === 'address') {
            return {
                text: addressText(result),
                attribution: data.place ? (data.attribution || '') : ''
            };
        }
        var hasPlaces = data.places && data.places.length;
        return {
            text: placesText(result),
            attribution: hasPlaces ? (data.attribution || '') : ''
        };
    },
    run: run
};

exports.ATTRIBUTION = ATTRIBUTION;
exports.UNAVAILABLE = UNAVAILABLE;
exports.OFF_MESSAGE = OFF_MESSAGE;
exports.parsePlaces = parsePlaces;
exports.parseHours = parseHours;
exports.hoursText = hoursText;
exports.addressText = addressText;
exports.searchUrl = searchUrl;
exports.distanceText = distanceText;
exports.measure = measure;
exports.localeFor = localeFor;
exports.MAX_CACHE_ENTRIES = MAX_CACHE_ENTRIES;