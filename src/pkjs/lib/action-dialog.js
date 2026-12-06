/**
 * Action dialogs on the watch.
 *
 * The watch owns the screen and the phone owns the decision. A tool asks for
 * one choice with `ask(action, callback)`; the phone sends `Action` over
 * AppMessage and the watch answers `ActionResult` with the chosen option key.
 *
 * Every pending dialog expires, so a turn can never hang on a watch that went
 * away, and a dialog that cannot be delivered answers `unavailable` instead of
 * silently leaving the caller waiting. Callers decide what is safe without an
 * answer; a destructive action is treated as declined.
 *
 * The payload is bounded here rather than in the tool, because AppMessage
 * gives the whole message 1 kB and a note title is 80 characters at most.
 */

var TIMEOUT_MS = 60000;
var MAX_TITLE = 40;
var MAX_BODY = 80;
var MAX_OPTIONS = 8;
var MAX_LABEL = 28;

var nextId = 1;
var waiting = {};

function clip(text, limit) {
    var lines = String(text == null ? '' : text).split('\n');
    for (var i = 0; i < lines.length; i++) {
        lines[i] = lines[i].replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    }
    var value = lines.join('\n').replace(/^\n+|\n+$/g, '');
    if (value.length > limit) {
        value = value.substring(0, limit - 3) + '...';
    }
    return value;
}

function finish(id, key) {
    var entry = waiting[id];
    if (!entry) {
        return;
    }
    delete waiting[id];
    if (entry.timer) {
        clearTimeout(entry.timer);
    }
    entry.callback({ key: key });
}

/**
 * Bound one action for the wire. Returns null when there is nothing to show,
 * so a malformed request never becomes an empty dialog on the watch.
 */
function payloadFor(action) {
    var list = action && action.options ? action.options : [];
    var options = [];
    for (var i = 0; i < list.length && options.length < MAX_OPTIONS; i++) {
        var option = list[i];
        if (!option || option.key == null || !option.label) {
            continue;
        }
        options.push({
            key: String(option.key),
            label: clip(option.label, MAX_LABEL)
        });
    }
    if (!options.length) {
        return null;
    }
    return {
        title: clip(action.title || '', MAX_TITLE),
        body: clip(action.body || '', MAX_BODY),
        options: options,
        selected: Math.max(0, Math.min(Number(action.selected) || 0, options.length - 1))
    };
}

exports.ask = function(action, callback) {
    var payload = payloadFor(action);
    if (!payload) {
        callback({ key: 'unavailable' });
        return;
    }
    var id = 'ask-' + (new Date()).getTime().toString(16) + '-' + (nextId++).toString(16);
    payload.id = id;
    waiting[id] = {
        callback: callback,
        timer: setTimeout(function() {
            // The watch has no expiry of its own, so closing the dialog is our
            // job: send it before running the caller's timeout path. Without
            // this the watch sits on a question nobody is waiting for.
            try {
                Pebble.sendAppMessage(
                    { ActionResult: JSON.stringify({ id: id, key: 'timeout' }) },
                    function() {},
                    function() {}
                );
            } catch (error) {
            }
            finish(id, 'timeout');
        }, TIMEOUT_MS)
    };
    try {
        Pebble.sendAppMessage(
            { Action: JSON.stringify(payload) },
            function() {},
            function() {
                // The watch app is not running, so nobody can answer.
                finish(id, 'unavailable');
            }
        );
    } catch (error) {
        finish(id, 'unavailable');
    }
};

Pebble.addEventListener('appmessage', function(event) {
    var payload = event && event.payload ? event.payload : {};
    if (typeof payload.ActionResult !== 'string') {
        return;
    }
    var result;
    try {
        result = JSON.parse(payload.ActionResult);
    } catch (error) {
        return;
    }
    if (!result || typeof result.id !== 'string') {
        return;
    }
    finish(result.id, typeof result.key === 'string' && result.key ? result.key : 'cancel');
});

exports.TIMEOUT_MS = TIMEOUT_MS;

// Tests only: clear pending dialogs so one case cannot leak into the next.
exports.reset = function() {
    for (var id in waiting) {
        if (waiting.hasOwnProperty(id)) {
            if (waiting[id].timer) {
                clearTimeout(waiting[id].timer);
            }
            delete waiting[id];
        }
    }
};

exports.waitingCount = function() {
    var count = 0;
    for (var id in waiting) {
        if (waiting.hasOwnProperty(id)) {
            count++;
        }
    }
    return count;
};
