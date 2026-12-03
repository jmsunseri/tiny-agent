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

var BASE = 'https://routing.openstreetmap.de/';
var PROFILES = {
    walking: 'routed-foot',
    driving: 'routed-car'
};
var TIMEOUT_MS = 15000;
var UNAVAILABLE = 'Directions are unavailable right now.';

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
        callback(null, {
            distance: route.distance,
            duration: route.duration,
            profile: PROFILES[profile] ? profile : 'walking',
            provider: 'OSRM/OpenStreetMap'
        });
    });
};

exports.UNAVAILABLE = UNAVAILABLE;
exports.PROFILES = PROFILES;
exports.routeUrl = routeUrl;
