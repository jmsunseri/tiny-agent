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

exports.setTimer = function(seconds, name, callback) {
    send({ action: 'set', kind: 'timer', seconds: seconds, name: name || null }, callback);
};

exports.setAlarm = function(time, name, callback) {
    send({ action: 'set', kind: 'alarm', time: time, name: name || null }, callback);
};

exports.setReminder = function(time, name, callback) {
    send({ action: 'set', kind: 'reminder', time: time, name: name || null }, callback);
};

exports.list = function(kind, callback) {
    send({ action: 'list', kind: kind }, callback);
};

exports.cancel = function(kind, target, callback) {
    send({ action: 'cancel', kind: kind, target: target || 'last' }, callback);
};
