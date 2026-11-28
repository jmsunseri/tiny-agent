/**
 * Reminders. The phone owns the list; the watch schedules the wakeup so it can
 * alert even when the app is closed.
 */

var lib = require('../../lib/reminders');
var watch = require('../../lib/watch');
var timeTool = require('./time');

function formatWhen(value) {
    var date = new Date(value);
    if (isNaN(date.getTime())) {
        return String(value);
    }
    return timeTool.formatDate(date) + ' at ' + timeTool.formatTime(date);
}

function setReminder(args, ctx, callback) {
    if (!args.what || !args.when) {
        callback({ ok: false, error: 'What should I remind you about, and when?' });
        return;
    }
    var when = args.when;
    var date = new Date(when);
    if (!isNaN(date.getTime()) && date.getTime() <= (new Date()).getTime()) {
        date = new Date(date.getTime() + 24 * 60 * 60 * 1000);
        when = date.toISOString();
    }
    var record;
    try {
        record = lib.add(args.what, when);
    } catch (error) {
        callback({ ok: false, error: 'I couldn\'t save that reminder: ' + error.message });
        return;
    }
    watch.setReminder(when, args.what, function(result) {
        var scheduled = !!(result && result.ok);
        if (scheduled && result.data && result.data.id)
            lib.setWatchId(record.id, result.data.id);
        var text = 'Reminder set: ' + args.what + ' on ' + formatWhen(when) + '.';
        if (!scheduled)
            text += ' It is saved on this phone; it will be scheduled when the watch is connected.';
        callback({
            ok: true,
            text: text,
            data: { what: args.what, when: when, watchId: scheduled ? result.data.id : null }
        });
    });
}

function getReminders(args, ctx, callback) {
    var reminders = lib.all();
    if (!reminders.length) {
        callback({ ok: true, text: 'You have no reminders.', data: { reminders: [] } });
        return;
    }
    var parts = [];
    for (var i = 0; i < reminders.length && i < 4; i++) {
        parts.push(reminders[i].what + ' (' + formatWhen(reminders[i].time) + ')');
    }
    callback({
        ok: true,
        text: reminders.length + (reminders.length === 1 ? ' reminder: ' : ' reminders: ') + parts.join('; ') + '.',
        data: { reminders: reminders }
    });
}

function deleteReminder(args, ctx, callback) {
    var reminders = lib.all();
    var wanted = String(args.what || '').toLowerCase();
    var match = null;
    if (wanted) {
        for (var i = 0; i < reminders.length; i++) {
            var text = String(reminders[i].what || '').toLowerCase();
            if (text.indexOf(wanted) !== -1 || wanted.indexOf(text) !== -1) {
                match = reminders[i];
                break;
            }
        }
    } else {
        match = lib.last();
    }
    if (!match) {
        callback({ ok: false, error: 'I couldn\'t find that reminder.' });
        return;
    }
    try {
        if (!lib.remove(match.id)) {
            callback({ ok: false, error: 'I couldn\'t find that reminder.' });
            return;
        }
    } catch (error) {
        callback({ ok: false, error: 'I couldn\'t remove that reminder: ' + error.message });
        return;
    }
    watch.cancel('reminder', match.watchId || match.what || 'last', function() {
        callback({ ok: true, text: 'Reminder deleted.', data: { deleted: match } });
    });
}

exports.setReminder = {
    name: 'set_reminder',
    description: 'Set a reminder for a future time.',
    criteria: 'Remind the user to do something at a future time.',
    fields: {
        what: {
            type: 'text',
            instructions: 'What the user should be reminded about, phrased briefly.'
        },
        when: {
            type: 'datetime',
            instructions: 'The local date and time the reminder should arrive, in ISO 8601. If the time has already passed today, use tomorrow.'
        }
    },
    required: ['what', 'when'],
    requiresKeys: [],
    thought: function() {
        return 'Setting the reminder...';
    },
    run: setReminder
};

exports.getReminders = {
    name: 'get_reminders',
    description: 'List current reminders.',
    criteria: 'Ask what reminders exist, or what is coming up.',
    fields: null,
    required: [],
    requiresKeys: [],
    thought: function() {
        return 'Checking the reminders...';
    },
    run: getReminders
};

exports.deleteReminder = {
    name: 'delete_reminder',
    description: 'Delete a reminder.',
    criteria: 'Cancel or delete a reminder, especially "that reminder" or the most recent one.',
    fields: {
        what: {
            type: 'text',
            instructions: 'Optional words from the reminder. Leave it out for the most recent reminder.'
        }
    },
    required: [],
    requiresKeys: [],
    thought: function() {
        return 'Deleting the reminder...';
    },
    run: deleteReminder
};
