/**
 * Reminders are stored on the phone. The watch schedules a wakeup so it can
 * alert even when the app is closed.
 */

var STORAGE_KEY = 'ta.reminders';
var EXPIRED_TTL = 24 * 60 * 60 * 1000;

function load() {
    var stored = localStorage.getItem(STORAGE_KEY);
    try {
        return stored ? JSON.parse(stored) : [];
    } catch (error) {
        return [];
    }
}

function save(reminders) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(reminders));
}

function cleanup(reminders) {
    var cutoff = (new Date()).getTime() - EXPIRED_TTL;
    var active = reminders.filter(function(reminder) {
        return (new Date(reminder.time)).getTime() > cutoff;
    });
    if (active.length !== reminders.length) {
        save(active);
    }
    return active;
}

function add(text, time) {
    var reminders = cleanup(load());
    var record = {
        id: 'tiny-reminder-' + Math.random().toString(16).slice(2),
        what: text,
        time: (new Date(time)).toISOString(),
        watchId: null
    };
    reminders.push(record);
    save(reminders);
    return record;
}

function setWatchId(id, watchId) {
    var reminders = load();
    for (var i = 0; i < reminders.length; i++) {
        if (reminders[i].id === id) {
            reminders[i].watchId = watchId || null;
            save(reminders);
            return true;
        }
    }
    return false;
}

function remove(id) {
    var reminders = cleanup(load());
    var index = -1;
    for (var i = 0; i < reminders.length; i++) {
        if (reminders[i].id === id) {
            index = i;
            break;
        }
    }
    if (index === -1) {
        return false;
    }
    reminders.splice(index, 1);
    save(reminders);
    return true;
}

function all() {
    var reminders = cleanup(load());
    reminders.sort(function(a, b) {
        return new Date(a.time) - new Date(b.time);
    });
    var now = new Date();
    return reminders.filter(function(reminder) {
        return new Date(reminder.time) > now;
    });
}

function last() {
    var reminders = cleanup(load());
    return reminders.length ? reminders[reminders.length - 1] : null;
}

function clear() {
    localStorage.removeItem(STORAGE_KEY);
}

module.exports = {
    add: add,
    setWatchId: setWatchId,
    remove: remove,
    all: all,
    last: last,
    clear: clear
};
