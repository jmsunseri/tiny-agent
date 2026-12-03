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

function languageTag(language) {
    return String(language || '').replace('_', '-').replace(/^\s+|\s+$/g, '') || 'en';
}

exports.resolve = function(query, language, callback) {
    if (typeof language === 'function') {
        callback = language;
        language = '';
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
        callback(null, {
            lat: place.latitude,
            lon: place.longitude,
            label: place.name || String(query)
        });
    });
};
