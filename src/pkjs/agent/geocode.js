/**
 * Place-name to coordinates, via Open-Meteo's keyless geocoding API.
 *
 * Weather and nearby-places both accept a named place instead of "here", and
 * both need the same answer, so the lookup lives here rather than twice.
 */

var http = require('./http');

exports.resolve = function(query, callback) {
    var url = 'https://geocoding-api.open-meteo.com/v1/search?name=' +
        encodeURIComponent(query) + '&count=1&language=en&format=json';
    http.getJson(url, null, 15000, function(err, status, text, json) {
        if (err) {
            callback(err);
            return;
        }
        if (status !== 200 || !json || !json.results || !json.results.length) {
            callback({ code: 'no-place', message: 'I couldn\'t find that place.' });
            return;
        }
        var place = json.results[0];
        callback(null, {
            lat: place.latitude,
            lon: place.longitude,
            label: place.name
        });
    });
};
