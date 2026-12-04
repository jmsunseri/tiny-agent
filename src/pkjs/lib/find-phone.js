/**
 * Find My Phone.
 *
 * The Pebble app owns the ringing. Subscribing to the built-in `phone` source
 * starts it, and the source reports whether the phone is ringing. Once the
 * subscription exists, the Find My Phone plugin's `ring` and `stop` actions
 * control it. The phone stops by itself after about a minute.
 *
 * This is a Pebble app feature, not the stock PebbleKit JS API. Everything is
 * best-effort: an older app without the source, a disabled plugin, or a
 * refused permission must return a friendly error instead of breaking the
 * conversation.
 */

var log = require('../agent/log');

var PLUGIN_UUID = '00000000-0000-0000-0001-000000000008';
var CATEGORY = 'phone';
var FALLBACK_CATEGORY = 'phone_state';
var ITEM = 'find_my_phone';
var RING = 'ring';
var STOP = 'stop';

var subscribed = false;
var ringing = false;

function available() {
    return typeof Pebble !== 'undefined' &&
        typeof Pebble.subscribeToSource === 'function' &&
        typeof Pebble.invokeAction === 'function';
}

function unavailable() {
    return {
        ok: false,
        code: 'unavailable',
        error: 'This phone cannot ring itself from the watch.'
    };
}

function failure(error) {
    if (error && error.code === 'PERMISSION_DENIED') {
        return {
            ok: false,
            code: 'PERMISSION_DENIED',
            error: 'Allow Find My Phone for the Pebble app, then try again.'
        };
    }
    var detail = error && (error.message || error.error);
    return {
        ok: false,
        code: (error && error.code) || 'failed',
        error: detail ? 'The phone could not ring: ' + detail : 'The phone could not ring.'
    };
}

function ringingFrom(envelope) {
    var instance = envelope && envelope.instances && envelope.instances[0];
    var property = instance && instance.properties && instance.properties.ringing;
    return !!(property && property.boolean && property.boolean.value);
}

/**
 * Subscribe to the phone source. Subscribing is what starts the ring, so this
 * is only called for a ring request, never at startup.
 */
function subscribe(category, onError) {
    subscribed = true;
    try {
        Pebble.subscribeToSource({
            category: category,
            item: ITEM,
            onData: function(envelope) {
                ringing = ringingFrom(envelope);
                log.info('find-phone.state', { ringing: ringing });
            },
            onError: function(error) {
                subscribed = false;
                ringing = false;
                log.warn('find-phone.subscribe.failed', {
                    category: category,
                    code: error && error.code
                });
                // Older Pebble apps use phone_state for the same source.
                if (category !== FALLBACK_CATEGORY &&
                    (!error || error.code !== 'PERMISSION_DENIED')) {
                    subscribe(FALLBACK_CATEGORY, onError);
                    return;
                }
                onError(error);
            }
        });
    } catch (error) {
        subscribed = false;
        ringing = false;
        onError(error);
    }
}

function invoke(action, callback) {
    var request;
    try {
        request = Pebble.invokeAction({
            plugin: PLUGIN_UUID,
            action: action,
            args: {}
        });
    } catch (error) {
        callback(error);
        return;
    }
    if (request && typeof request.then === 'function') {
        request.then(function() {
            callback(null);
        }, function(error) {
            callback(error || { code: 'failed' });
        });
        return;
    }
    callback(null);
}

/**
 * Ring the phone. The first request subscribes to the source, which starts the
 * ringing; later requests use the plugin action. Either way the action is also
 * called, so a refused permission surfaces as a tool error instead of a silent
 * success.
 */
function ring(callback) {
    var done = typeof callback === 'function' ? callback : function() {};
    if (!available()) {
        done(unavailable());
        return;
    }
    var reported = false;
    function finish(result) {
        if (reported) {
            return;
        }
        reported = true;
        done(result);
    }

    if (!subscribed) {
        subscribe(CATEGORY, function(error) {
            finish(failure(error));
        });
    }

    invoke(RING, function(error) {
        // On the first request the subscription itself starts the ring. If it
        // has already reported ringing, a failed extra ring action should not
        // turn a working ring into an error.
        if (error && !ringing) {
            finish(failure(error));
            return;
        }
        ringing = true;
        finish({
            ok: true,
            text: 'Ringing your phone.',
            data: { action: RING, ringing: true }
        });
    });
}

/** Stop a ring started by Tiny or by the built-in Find My Phone app. */
function stop(callback) {
    var done = typeof callback === 'function' ? callback : function() {};
    if (!available()) {
        done(unavailable());
        return;
    }
    invoke(STOP, function(error) {
        if (error) {
            done(failure(error));
            return;
        }
        ringing = false;
        done({
            ok: true,
            text: 'Stopped ringing your phone.',
            data: { action: STOP, ringing: false }
        });
    });
}

exports.PLUGIN_UUID = PLUGIN_UUID;
exports.CATEGORY = CATEGORY;
exports.FALLBACK_CATEGORY = FALLBACK_CATEGORY;
exports.ITEM = ITEM;
exports.RING = RING;
exports.STOP = STOP;
exports.available = available;
exports.isRinging = function() {
    return ringing;
};
exports.isSubscribed = function() {
    return subscribed;
};
exports.ring = ring;
exports.stop = stop;
exports.reset = function() {
    subscribed = false;
    ringing = false;
};
