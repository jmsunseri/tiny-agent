/**
 * Watch command bridge.
 *
 * The phone owns the agent, but the watch owns timers and alarms. Commands
 * carry an id; the watch answers with CommandResult. If the watch is not
 * running the send fails, and the caller gets a normal error to show.
 */

var nextId = 1;
var pending = {};

function finish(id, result) {
    var entry = pending[id];
    if (!entry) {
        return;
    }
    delete pending[id];
    if (entry.timer) {
        clearTimeout(entry.timer);
    }
    if (entry.callback) {
        entry.callback(result);
    }
}

function send(command, callback) {
    var id = 'cmd-' + (new Date()).getTime().toString(16) + '-' + (nextId++).toString(16);
    command.id = id;

    pending[id] = {
        callback: callback,
        timer: setTimeout(function() {
            finish(id, { ok: false, error: 'The watch did not answer.' });
        }, 2500)
    };

    Pebble.sendAppMessage(
        { Command: JSON.stringify(command) },
        function() {},
        function(error) {
            finish(id, { ok: false, error: 'The watch is not connected.' });
        }
    );
}

Pebble.addEventListener('appmessage', function(event) {
    var payload = event.payload || {};
    if (typeof payload.CommandResult !== 'string') {
        return;
    }
    var result;
    try {
        result = JSON.parse(payload.CommandResult);
    } catch (error) {
        return;
    }
    if (result && result.id) {
        finish(result.id, result);
    }
});

// The watch keeps only what it needs to fire an alert with no phone in reach:
// the target in milliseconds plus the two lines the alert draws. Everything
// else about a timer, including what it is called, is decided here.
exports.set = function(kind, target, title, sub, callback) {
    send({ action: 'set', kind: kind, target: target, title: title || '', sub: sub || '' }, callback);
};


exports.list = function(kind, callback) {
    send({ action: 'list', kind: kind }, callback);
};

exports.cancel = function(id, callback) {
    send({ action: 'cancel', id: id }, callback);
};
