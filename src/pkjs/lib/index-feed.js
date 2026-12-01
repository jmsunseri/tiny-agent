/**
 * Copy notes into the Pebble Index feed.
 *
 * The mobile app has two useful destinations:
 *  - Notes to Self: the built-in "Notes (Index)" plugin's create_note action.
 *  - Shopping: the built-in "Lists (Index)" plugin's create_list_item action.
 *
 * Clef decides which one a note belongs in. Shopping-list items are sent one
 * at a time, and only items that were added since the previous local version
 * are sent. Notes to Self has no update or delete action, so each copy is a
 * new item containing the note's full text; deleting a local note leaves the
 * Index copy alone.
 *
 * The copy is best-effort: the local note is always the source of truth, and
 * Index being disabled, Clef failing, or a permission being refused must never
 * fail a note turn.
 */

var notes = require('./notes');
var settings = require('../agent/settings');
var cloudflare = require('../agent/cloudflare');
var log = require('../agent/log');

var NOTE_PLUGIN_UUID = '00000000-0000-0000-0002-000000000003';
var CREATE_NOTE = 'create_note';
var NOTES_DESTINATION = 'Index Notes';

var LIST_PLUGIN_UUID = '00000000-0000-0000-0002-000000000005';
var CREATE_LIST_ITEM = 'create_list_item';
var LIST_DESTINATION = 'Index Lists';
var SHOPPING_LIST = 'shopping';

var DESTINATION_QUESTION = {
    destination: {
        type: 'choice',
        instructions: 'Where should this note be copied in the Pebble Index app?',
        criteria: {
            notes: 'A general note, idea, reminder, prose, or a list that is not a shopping list.',
            shopping: 'A shopping list or grocery list whose items are things to buy.'
        }
    }
};

function available() {
    return typeof Pebble !== 'undefined' && typeof Pebble.invokeAction === 'function';
}

function report(result, callback) {
    if (result && result.ok === false) {
        log.warn('index-feed.refused', {
            code: result.code || 'unknown',
            message: result.message || ''
        });
    }
    callback(result || { ok: true });
}

function invoke(plugin, action, args, callback) {
    var done = typeof callback === 'function' ? callback : function() {};
    if (!available()) {
        log.warn('index-feed.unavailable');
        done({ ok: false, code: 'unavailable' });
        return;
    }
    var request;
    try {
        request = Pebble.invokeAction({
            plugin: plugin,
            action: action,
            args: args
        });
    } catch (error) {
        log.warn('index-feed.failed', { error: error && error.message });
        done({ ok: false, code: 'failed' });
        return;
    }
    if (request && typeof request.then === 'function') {
        request.then(function(result) {
            report(result, done);
        }, function(error) {
            log.warn('index-feed.failed', { error: error && error.message });
            done({ ok: false, code: 'failed' });
        });
        return;
    }
    done({ ok: true });
}

function noteText(note) {
    return typeof note === 'string' ? note : (note ? notes.format(note) : '');
}

/**
 * Send the complete note text to Notes to Self. This is the only note write
 * the Index plugin exposes: it creates a new feed item and cannot replace or
 * delete an existing one.
 */
function sendNote(note, callback) {
    var text = String(noteText(note) || '').replace(/^\s+|\s+$/g, '');
    if (!text) {
        if (callback) callback({ ok: false, skipped: true });
        return;
    }
    invoke(NOTE_PLUGIN_UUID, CREATE_NOTE, {
        text: text.substring(0, notes.MAX_NOTE_CHARS),
        destination: NOTES_DESTINATION
    }, callback);
}

/** Add one item to the built-in Index Shopping list. */
function sendListItem(item, callback) {
    var text = String(item == null ? '' : item).replace(/^\s+|\s+$/g, '');
    if (!text) {
        if (callback) callback({ ok: false, skipped: true });
        return;
    }
    invoke(LIST_PLUGIN_UUID, CREATE_LIST_ITEM, {
        list_name: SHOPPING_LIST,
        message: text,
        destination: LIST_DESTINATION
    }, callback);
}

/**
 * Fallback when Clef cannot decide. The title is the strongest signal; an
 * unrecognised list stays in Notes to Self rather than being sent shopping.
 */
function fallbackDestination(value) {
    var text = [value.title || '', value.content || ''].join(' ').toLowerCase();
    return /\b(?:grocer(?:y|ies)?|shopping|supermarket)\b/.test(text) ? 'shopping' : 'notes';
}

function decideDestination(value, callback) {
    var state = [
        'Note title: ' + (value.title || '(none)'),
        'Note content: ' + (value.content || '(none)'),
        'Note items:',
        value.items.length ?
            value.items.map(function(item) { return '- ' + item; }).join('\n') :
            '(none)'
    ].join('\n');
    try {
        cloudflare.clef(state, DESTINATION_QUESTION, function(err, result) {
            if (err) {
                log.warn('index-feed.clef.failed', { error: err.message || String(err) });
                callback(fallbackDestination(value));
                return;
            }
            var answer = (result && result.answers && result.answers.destination) || {};
            var choice = answer.choice;
            var probabilities = answer.probabilities || {};
            if (choice === 'shopping' &&
                (typeof probabilities.shopping !== 'number' || probabilities.shopping >= 0.5)) {
                callback('shopping');
                return;
            }
            callback('notes');
        });
    } catch (error) {
        log.warn('index-feed.clef.failed', { error: error && error.message });
        callback(fallbackDestination(value));
    }
}

function sameItem(a, b) {
    return notes.normalizeItems([a, b]).length === 1;
}

/** Items that were not in the previous version, so an update does not re-add
 *  every unchanged item to the Index shopping list. */
function addedItems(note, items) {
    var previous = note && note.previous &&
        Object.prototype.toString.call(note.previous.items) === '[object Array]' ?
        note.previous.items : [];
    var added = [];
    for (var i = 0; i < items.length; i++) {
        var present = false;
        for (var j = 0; j < previous.length; j++) {
            if (sameItem(items[i], previous[j])) {
                present = true;
                break;
            }
        }
        if (!present) {
            added.push(items[i]);
        }
    }
    return added;
}

function sendListItems(items, callback) {
    var index = 0;
    var sent = 0;
    function next() {
        if (index >= items.length) {
            callback({ ok: true, count: sent });
            return;
        }
        sendListItem(items[index++], function(result) {
            if (result && result.ok !== false) {
                sent++;
            }
            next();
        });
    }
    next();
}

/**
 * Copy a note to the Index feed when the Clay option is on. Clef chooses
 * Notes to Self or Shopping; shopping notes send only newly added items.
 */
function copy(note, callback) {
    var done = typeof callback === 'function' ? callback : function() {};
    if (!settings.getIndexNotes()) {
        done({ ok: false, skipped: true });
        return;
    }
    if (!note) {
        done({ ok: false, skipped: true });
        return;
    }
    var value = notes.normalizeValue(note);
    if (!value.items.length) {
        log.info('index-feed.destination', {
            title: value.title,
            destination: 'notes',
            items: 0
        });
        sendNote(note, done);
        return;
    }
    decideDestination(value, function(destination) {
        log.info('index-feed.destination', {
            title: value.title,
            destination: destination,
            items: value.items.length
        });
        if (destination === 'shopping') {
            var added = addedItems(note, value.items);
            log.info('index-feed.shopping', {
                title: value.title,
                added: added.length
            });
            if (!added.length) {
                done({ ok: true, skipped: true });
                return;
            }
            sendListItems(added, done);
            return;
        }
        sendNote(note, done);
    });
}

exports.PLUGIN_UUID = NOTE_PLUGIN_UUID;
exports.ACTION = CREATE_NOTE;
exports.LIST_PLUGIN_UUID = LIST_PLUGIN_UUID;
exports.LIST_ACTION = CREATE_LIST_ITEM;
exports.available = available;
exports.send = function(note, callback) {
    var done = typeof callback === 'function' ? callback : function() {};
    if (!settings.getIndexNotes()) {
        done({ ok: false, skipped: true });
        return;
    }
    sendNote(note, done);
};
exports.sendNote = sendNote;
exports.sendListItem = sendListItem;
exports.copy = copy;
exports.decideDestination = decideDestination;
exports.fallbackDestination = fallbackDestination;
exports.addedItems = addedItems;
