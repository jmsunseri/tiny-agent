/**
 * Walking or driving time to a nearby place.
 *
 * The place search and the route are separate services. `nearby` finds the
 * business and remembers the top result in the conversation facts; this tool
 * either looks up a requested business or reuses that remembered place, then
 * asks the route provider for a distance and duration.
 *
 * The reply is deterministic: place name, address, distance, time and travel
 * mode. No language model writes or interprets it.
 */

var history = require('../history');
var location = require('../../location');
var places = require('./places');
var route = require('../route');
var text = require('../text');
var replies = require('../replies');

var ATTRIBUTION = 'courtesy Google Maps; © OpenStreetMap contributors';

function clean(value) {
    return String(value || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
}

function travelMode(args) {
    return args && args.travel_mode === 'driving' ? 'driving' : 'walking';
}

function placeError(message) {
    return { code: 'places-unavailable', message: message };
}

function findPlace(args, ctx, callback) {
    var query = clean(args && args.query);
    if (query) {
        places.location.run({ query: query, mode: 'nearby' }, ctx, function(result) {
            if (!result || !result.ok || !result.data || !result.data.places ||
                !result.data.places.length) {
                callback(placeError((result && result.error) || 'I couldn\'t find that place.'));
                return;
            }
            callback(null, result.data.places[0]);
        });
        return;
    }
    var fact = history.getPlaceFact();
    if (!fact || typeof fact.lat !== 'number' || typeof fact.lng !== 'number') {
        callback({
            code: 'no-destination',
            message: 'I don\'t know which place you mean.'
        });
        return;
    }
    callback(null, fact);
}

function originFor(ctx, callback) {
    if (ctx && ctx.locationError) {
        callback({
            code: 'no-location',
            message: ctx.locationError.message || route.UNAVAILABLE
        });
        return;
    }
    location.request(function(error, pos) {
        if (error) {
            callback({
                code: 'no-location',
                message: error.message || route.UNAVAILABLE
            });
            return;
        }
        callback(null, { lat: pos.lat, lon: pos.lon });
    });
}

function run(args, ctx, callback) {
    args = args || {};
    var mode = travelMode(args);
    if (args.scope === 'named_place') {
        callback({ ok: false, error: 'I can only give directions to places near you.' });
        return;
    }
    findPlace(args, ctx, function(placeErr, place) {
        if (placeErr) {
            callback({ ok: false, error: placeErr.message || 'I couldn\'t find that place.' });
            return;
        }
        originFor(ctx, function(originErr, origin) {
            if (originErr) {
                callback({ ok: false, error: originErr.message || route.UNAVAILABLE });
                return;
            }
            route.route(mode, origin, place, function(routeErr, found) {
                if (routeErr) {
                    callback({ ok: false, error: routeErr.message || route.UNAVAILABLE });
                    return;
                }
                callback({
                    ok: true,
                    text: null,
                    data: {
                        place: {
                            name: text.clean(place.name),
                            address: text.clean(place.address),
                            street: text.clean(place.street)
                        },
                        travel_mode: mode,
                        distance: found.distance,
                        duration: found.duration,
                        distance_text: places.distanceText(found.distance, ctx && ctx.units),
                        duration_text: Math.max(1, Math.round(found.duration / 60)) + ' min',
                        attribution: ATTRIBUTION
                    }
                });
            });
        });
    });
}

function directionsText(result) {
    var data = result.data || {};
    var place = data.place || {};
    var name = text.clean(place.name) || 'That place';
    var address = text.clean(place.street) || text.clean(place.address);
    var where = address ? ' @ ' + address : '';
    var mode = data.travel_mode === 'driving' ? 'drive' : 'walk';
    return name + ' is ' + (data.distance_text || '') + ' away' + where + ', ' +
        (data.duration_text || '') + ' ' + mode + '.';
}

exports.directions = {
    name: 'directions',
    description: 'Walking or driving time and a route summary to a nearby business.',
    criteria: 'Walking or driving time and a route summary to a nearby business, including a follow-up that changes walking to driving for the place just found. Use only when the user asks for directions, travel time, or a change of travel mode. Default to walking unless the user asks to drive. Do not use it to find a place without directions; use nearby for that. Do not use it for opening hours or whether a place is open now.',
    fields: {
        query: {
            type: 'text',
            acceptGrounded: true,
            instructions: 'The business, brand, or service type to travel to, if the user names one. Leave empty when they mean the place just found.'
        },
        travel_mode: {
            type: 'enum',
            enum: ['walking', 'driving'],
            instructions: 'How the user wants to travel. Use walking when they do not name a mode; use driving only when they ask to drive.'
        },
        scope: {
            type: 'enum',
            enum: ['nearby', 'named_place'],
            instructions: 'Use nearby when the destination is a business or place near the user now. Use named_place when the user names a city, neighbourhood, landmark, or street address as the destination area.'
        }
    },
    required: [],
    requiresKeys: [],
    requiresSetting: 'NEARBY_ALPHA',
    noSynthesis: true,
    synthesisData: function(result) {
        var data = result.data || {};
        return {
            place: data.place,
            travel_mode: data.travel_mode,
            distance_text: data.distance_text,
            duration_text: data.duration_text,
            attribution: data.attribution
        };
    },
    synthesisNote: 'Use the place name, address, distance and travel time exactly as given. Do not add an attribution; the app adds it separately.',
    formatResult: function(result) {
        return {
            text: directionsText(result),
            attribution: (result.data && result.data.attribution) || ''
        };
    },
    thought: function() {
        return replies.progress('Checking directions');
    },
    run: run
};

exports.ATTRIBUTION = ATTRIBUTION;