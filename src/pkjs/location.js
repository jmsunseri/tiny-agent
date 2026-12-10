/**
 * Phone location for weather questions.
 *
 * PebbleKit JS exposes the standard browser geolocation API. The one-shot
 * update at startup can race the permission prompt or the first GPS fix, so
 * weather requests ask for a fresh position and wait for it.
 */

var log = require('./agent/log');

var cachedLat;
var cachedLon;
var cachedAt = 0;
var pending = null;
var REQUEST_TIMEOUT = 12000;

function restore() {
    if (typeof cachedLat === 'number' && typeof cachedLon === 'number')
        return;
    var lat = parseFloat(localStorage.getItem('oldLat'));
    var lon = parseFloat(localStorage.getItem('oldLon'));
    var at = parseInt(localStorage.getItem('oldLocationAt'), 10);
    if (isFinite(lat) && isFinite(lon)) {
        cachedLat = lat;
        cachedLon = lon;
        cachedAt = isFinite(at) ? at : 0;
    }
}

function save(position) {
    cachedLat = position.coords.latitude;
    cachedLon = position.coords.longitude;
    cachedAt = Date.now();
    localStorage.setItem('oldLat', cachedLat);
    localStorage.setItem('oldLon', cachedLon);
    localStorage.setItem('oldLocationAt', cachedAt);
}

function errorMessage(error, fallback) {
    if (error && error.code === 1)
        return "Location permission was denied. Allow location access for the Pebble app on your phone.";
    if (error && error.code === 2)
        return "The phone couldn't get a location fix. Move somewhere with a clearer view of the sky and try again.";
    if (error && error.code === 3)
        return "Getting your location took too long. Try again in a moment.";
    return fallback || "I couldn't get your location.";
}

function finish(error, value) {
    var callbacks = pending;
    pending = null;
    if (!callbacks)
        return;
    for (var i = 0; i < callbacks.length; i++)
        callbacks[i](error, value);
}

function request(callback) {
    restore();
    if (typeof cachedLat === 'number' && typeof cachedLon === 'number' && Date.now() - cachedAt < 60000) {
        callback(null, { lat: cachedLat, lon: cachedLon });
        return;
    }
    if (pending) {
        pending.push(callback);
        return;
    }
    pending = [callback];
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
        finish({ code: 0, message: "Location isn't available on this phone." });
        return;
    }
    var done = false;
    var timer = setTimeout(function() {
        if (done)
            return;
        done = true;
        finish({ code: 3, message: "Getting your location took too long. Try again in a moment." });
    }, REQUEST_TIMEOUT);
    function complete(error, value) {
        if (done)
            return;
        done = true;
        clearTimeout(timer);
        finish(error, value);
    }
    try {
        navigator.geolocation.getCurrentPosition(function(position) {
            save(position);
            log.info('location.cached', { lat: cachedLat, lon: cachedLon });
            complete(null, { lat: cachedLat, lon: cachedLon });
        }, function(error) {
            log.warn('location.failed', error);
            complete({ code: error && error.code, message: errorMessage(error) });
        }, {
            enableHighAccuracy: true,
            maximumAge: 60000,
            timeout: 10000,
        });
    }
    catch (error) {
        log.error('location.exception', error);
        complete({ code: 0, message: "Location isn't available on this phone." });
    }
}

exports.update = function() {
    request(function() {});
};

exports.request = request;

exports.isReady = function() {
    restore();
    return typeof cachedLat === 'number' && typeof cachedLon === 'number' &&
        cachedAt > 0 && Date.now() - cachedAt < 15 * 60 * 1000;
};

exports.isPending = function() {
    return pending !== null;
};

exports.getPos = function() {
    restore();
    return { lon: cachedLon, lat: cachedLat };
};

