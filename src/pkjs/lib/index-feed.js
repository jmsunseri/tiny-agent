/**
 * Copy notes into the user's Pebble notes destination.
 *
 * The built-in "Notes (Index)" plugin's create_note action creates the note.
 * When no destination is passed, the Pebble app sends it to the notes app the
 * user selected in the Index Agent settings (Index Notes, Notion, Obsidian,
 * Apple Notes, a plugin, and so on). Passing "Index Notes" here would force
 * the built-in feed instead.
 *
 * Shopping lists still use the built-in "Lists (Index)" plugin's
 * create_list_item action. Clef decides between a note and a shopping list.
 * Shopping-list items are sent one at a time, and only items that were added
 * since the previous local version are sent. The note destination has no
 * update or delete action, so each copy is a new item containing the note's
 * full text; deleting a local note leaves the copy alone.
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

var LIST_PLUGIN_UUID = '00000000-0000-0000-0002-000000000005';
var CREATE_LIST_ITEM = 'create_list_item';
// The provider's title is "Built-in" on older app versions; current versions
// also match it, even though their lists label is "Index Lists".
var LIST_DESTINATION = 'Built-in';
var SHOPPING_LIST = 'shopping';

var cachedListPlugin = null;
var STATE_KEY = 'ta.indexFeed';
var STATE_LIMIT = 250;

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

/**
 * The built-in Lists plugin is normally 00000000-0000-0000-0002-000000000005,
 * but it is only registered while Index is enabled and some app versions do
 * not expose it at all. Ask the registry which plugin actually offers
 * create_list_item so an older or renamed UUID still works.
 */
function findListPluginUuid() {
    if (cachedListPlugin) {
        return cachedListPlugin;
    }
    if (typeof Pebble === 'undefined' || typeof Pebble.enumeratePlugins !== 'function') {
        cachedListPlugin = LIST_PLUGIN_UUID;
        return cachedListPlugin;
    }
    var plugins = [];
    try {
        plugins = Pebble.enumeratePlugins() || [];
    } catch (error) {
        log.warn('index-feed.plugins.failed', { error: error && error.message });
        cachedListPlugin = LIST_PLUGIN_UUID;
        return cachedListPlugin;
    }
    var summary = [];
    for (var i = 0; i < plugins.length; i++) {
        var plugin = plugins[i] || {};
        var actions = plugin.actions || [];
        var names = [];
        for (var j = 0; j < actions.length; j++) {
            names.push(actions[j] && actions[j].name);
            if (actions[j] && actions[j].name === CREATE_LIST_ITEM) {
                if (!cachedListPlugin) {
                    cachedListPlugin = plugin.uuid || LIST_PLUGIN_UUID;
                }
            }
        }
        summary.push({ uuid: plugin.uuid, name: plugin.name, actions: names });
    }
    log.info('index-feed.plugins', { plugins: summary });
    return cachedListPlugin;
}

function readState() {
    try {
        var raw = localStorage.getItem(STATE_KEY);
        var data = raw ? JSON.parse(raw) : {};
        return data && typeof data === 'object' ? data : {};
    } catch (error) {
        return {};
    }
}

function writeState(state) {
    var keys = Object.keys(state);
    if (keys.length > STATE_LIMIT) {
        keys.sort(function(a, b) {
            return (state[a].at || 0) - (state[b].at || 0);
        });
        while (keys.length > STATE_LIMIT) {
            delete state[keys.shift()];
        }
    }
    try {
        localStorage.setItem(STATE_KEY, JSON.stringify(state));
    } catch (error) {
        // Keep the copy best-effort; a failed write only risks a duplicate.
    }
}

function sentShoppingItems(id) {
    var entry = readState()[id];
    return entry && Object.prototype.toString.call(entry.shopping) === '[object Array]' ?
        entry.shopping : [];
}

function sentNoteText(id) {
    var entry = readState()[id];
    return entry && typeof entry.notes === 'string' ? entry.notes : '';
}

function markShoppingSent(id, items) {
    if (!id) {
        return;
    }
    var state = readState();
    var entry = state[id] || {};
    var sent = Object.prototype.toString.call(entry.shopping) === '[object Array]' ?
        entry.shopping.slice() : [];
    for (var i = 0; i < items.length; i++) {
        var present = false;
        for (var j = 0; j < sent.length; j++) {
            if (sameItem(items[i], sent[j])) {
                present = true;
                break;
            }
        }
        if (!present) {
            sent.push(items[i]);
        }
    }
    entry.shopping = sent;
    entry.at = Date.now();
    state[id] = entry;
    writeState(state);
}

function markNoteSent(id, text) {
    if (!id) {
        return;
    }
    var state = readState();
    var entry = state[id] || {};
    entry.notes = text;
    entry.at = Date.now();
    state[id] = entry;
    writeState(state);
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
 * Send the complete note text to the notes destination the user selected in
 * the Pebble app's Index Agent settings. The plugin is create-only: it cannot
 * replace or delete an existing note, so each update becomes a new copy.
 *
 * No destination is passed on purpose. The built-in Notes (Index) plugin uses
 * the selected destination when the argument is absent; naming "Index Notes"
 * would override the user's choice and force the built-in feed.
 */
function sendNote(note, callback) {
    var text = String(noteText(note) || '').replace(/^\s+|\s+$/g, '');
    if (!text) {
        if (callback) callback({ ok: false, skipped: true });
        return;
    }
    invoke(NOTE_PLUGIN_UUID, CREATE_NOTE, {
        text: text.substring(0, notes.MAX_NOTE_CHARS)
    }, callback);
}

/** Add one item to the built-in Index Shopping list. */
function sendListItem(item, callback) {
    var text = String(item == null ? '' : item).replace(/^\s+|\s+$/g, '');
    if (!text) {
        if (callback) callback({ ok: false, skipped: true });
        return;
    }
    var plugin = findListPluginUuid();
    if (!plugin) {
        log.warn('index-feed.lists.unavailable');
        if (callback) callback({ ok: false, code: 'PLUGIN_UNAVAILABLE' });
        return;
    }
    invoke(plugin, CREATE_LIST_ITEM, {
        list_name: SHOPPING_LIST,
        message: text,
        destination: LIST_DESTINATION
    }, callback);
}

/**
 * Fallback when Clef cannot decide. The title is the strongest signal; an
 * unrecognised list stays in the selected note destination rather than being
 * sent shopping.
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

/** Items that have not been successfully sent to the Index shopping list yet. */
function missingItems(items, sent) {
    var missing = [];
    for (var i = 0; i < items.length; i++) {
        var present = false;
        for (var j = 0; j < sent.length; j++) {
            if (sameItem(items[i], sent[j])) {
                present = true;
                break;
            }
        }
        if (!present) {
            missing.push(items[i]);
        }
    }
    return missing;
}

function sendListItems(noteId, items, callback) {
    var index = 0;
    var sent = 0;
    var sentItems = [];
    function next() {
        if (index >= items.length) {
            if (sentItems.length) {
                markShoppingSent(noteId, sentItems);
            }
            callback({ ok: true, count: sent });
            return;
        }
        var item = items[index++];
        sendListItem(item, function(result) {
            if (result && result.ok !== false) {
                sent++;
                sentItems.push(item);
            }
            next();
        });
    }
    next();
}

/**
 * Copy a note to the user's selected notes destination when the Clay option is
 * on. Clef chooses notes or Shopping; shopping notes send only newly added
 * items.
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
    var id = note.id || '';
    var text = typeof note === 'string' ? note : notes.format(note);
    if (!value.items.length) {
        if (id && sentNoteText(id) === text) {
            done({ ok: true, skipped: true });
            return;
        }
        log.info('index-feed.destination', {
            title: value.title,
            destination: 'notes',
            items: 0
        });
        sendNote(note, function(result) {
            if (id && result && result.ok !== false) {
                markNoteSent(id, text);
            }
            done(result);
        });
        return;
    }
    decideDestination(value, function(destination) {
        log.info('index-feed.destination', {
            title: value.title,
            destination: destination,
            items: value.items.length
        });
        if (destination === 'shopping') {
            var added = missingItems(value.items, id ? sentShoppingItems(id) : []);
            log.info('index-feed.shopping', {
                title: value.title,
                added: added.length
            });
            if (!added.length) {
                done({ ok: true, skipped: true });
                return;
            }
            sendListItems(id, added, done);
            return;
        }
        if (id && sentNoteText(id) === text) {
            done({ ok: true, skipped: true });
            return;
        }
        sendNote(note, function(result) {
            if (id && result && result.ok !== false) {
                markNoteSent(id, text);
            }
            done(result);
        });
    });
}

exports.PLUGIN_UUID = NOTE_PLUGIN_UUID;
exports.ACTION = CREATE_NOTE;
exports.LIST_PLUGIN_UUID = LIST_PLUGIN_UUID;
exports.LIST_ACTION = CREATE_LIST_ITEM;
exports.available = available;
exports.findListPluginUuid = findListPluginUuid;
exports.reset = function() {
    cachedListPlugin = null;
};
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
exports.STATE_KEY = STATE_KEY;
