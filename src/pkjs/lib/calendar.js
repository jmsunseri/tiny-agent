/**
 * The user's calendar, read from the Pebble app's built-in Calendar plugin.
 *
 * The plugin exposes the `calendar/event` source: one instance per upcoming
 * event across the calendars the user enabled for Pebble sync, soonest first.
 * The source is subscription-based, so a one-shot read subscribes, takes the
 * first envelope, and unsubscribes. Everything is best-effort: an older Pebble
 * app, a refused Calendar permission, or a source that never answers must
 * return a friendly error instead of breaking the turn.
 *
 * The source only covers the near future (the built-in plugin uses an 8-day
 * window). That is enough for "today", "tomorrow" and "this week", but a date
 * further out falls back to the web tools.
 */

var log = require('../agent/log');

var CATEGORY = 'calendar';
var ITEM = 'event';
var TIMEOUT_MS = 8000;
var LIMIT = 50;
var PROPERTIES = [
    'name', 'location', 'starts_at', 'ends_at',
    'all_day', 'calendar', 'description'
];

function available() {
    return typeof Pebble !== 'undefined' &&
        typeof Pebble.subscribeToSource === 'function';
}

function failure(error) {
    if (error && error.code === 'PERMISSION_DENIED') {
        return {
            ok: false,
            code: 'PERMISSION_DENIED',
            error: 'Allow Calendar for the Pebble app, then try again.'
        };
    }
    if (error && (error.code === 'PLUGIN_UNAVAILABLE' || error.code === 'unavailable')) {
        return {
            ok: false,
            code: 'PLUGIN_UNAVAILABLE',
            error: 'This phone cannot share its calendar with the watch.'
        };
    }
    if (error && error.code === 'TIMEOUT') {
        return {
            ok: false,
            code: 'TIMEOUT',
            error: 'Your calendar did not answer in time.'
        };
    }
    var detail = error && (error.message || error.error);
    return {
        ok: false,
        code: (error && error.code) || 'failed',
        error: detail ? 'I could not read your calendar: ' + detail : 'I could not read your calendar.'
    };
}

function propertyText(property) {
    if (!property) {
        return '';
    }
    if (property.shortText && property.shortText.text != null) {
        return String(property.shortText.text);
    }
    if (property.longText && property.longText.text != null) {
        return String(property.longText.text);
    }
    return '';
}

function propertyTimestamp(property) {
    if (!property || !property.timestamp || property.timestamp.value == null) {
        return NaN;
    }
    var seconds = Number(property.timestamp.value);
    return isFinite(seconds) ? seconds * 1000 : NaN;
}

function propertyBoolean(property) {
    return !!(property && property.boolean && property.boolean.value);
}

/**
 * Turn one source instance into the small event shape the tool formats. An
 * event with no readable start is dropped: it cannot be placed in a window or
 * shown with a time.
 */
function normalize(instance) {
    var properties = (instance && instance.properties) || {};
    var start = propertyTimestamp(properties.starts_at);
    if (!isFinite(start)) {
        return null;
    }
    var end = propertyTimestamp(properties.ends_at);
    return {
        id: instance && instance.instanceId != null ? String(instance.instanceId) : '',
        title: propertyText(properties.name),
        location: propertyText(properties.location),
        calendar: propertyText(properties.calendar),
        description: propertyText(properties.description),
        allDay: propertyBoolean(properties.all_day),
        start: start,
        end: isFinite(end) ? end : start
    };
}

function read(callback) {
    var done = typeof callback === 'function' ? callback : function() {};
    if (!available()) {
        done(failure({ code: 'unavailable' }));
        return;
    }

    var finished = false;
    var timer = null;
    var subscription = null;

    function unsubscribe() {
        if (subscription && typeof subscription.unsubscribe === 'function') {
            try {
                subscription.unsubscribe();
            } catch (error) {
                // The subscription is already over.
            }
        }
        subscription = null;
    }

    function finish(error, instances) {
        if (finished) {
            return;
        }
        finished = true;
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        unsubscribe();
        if (error) {
            done(failure(error));
            return;
        }
        var events = [];
        var list = Object.prototype.toString.call(instances) === '[object Array]' ?
            instances : [];
        for (var i = 0; i < list.length; i++) {
            var event = normalize(list[i]);
            if (event) {
                events.push(event);
            }
        }
        log.info('calendar.read', { count: events.length });
        done({ ok: true, events: events });
    }

    timer = setTimeout(function() {
        finish({ code: 'TIMEOUT' });
    }, TIMEOUT_MS);

    try {
        subscription = Pebble.subscribeToSource({
            category: CATEGORY,
            item: ITEM,
            properties: PROPERTIES,
            limit: LIMIT,
            onData: function(envelope) {
                finish(null, envelope && envelope.instances ? envelope.instances : []);
            },
            onError: function(error) {
                finish(error || { code: 'failed' });
            }
        });
        // A mock or an unusually fast host may answer before subscribe returns.
        if (finished) {
            unsubscribe();
        }
    } catch (error) {
        finish(error || { code: 'failed' });
    }
}

exports.CATEGORY = CATEGORY;
exports.ITEM = ITEM;
exports.PROPERTIES = PROPERTIES;
exports.available = available;
exports.failure = failure;
exports.normalize = normalize;
exports.read = read;
