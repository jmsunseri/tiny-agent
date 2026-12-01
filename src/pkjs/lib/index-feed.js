/**
 * Copy notes into the Pebble Index feed.
 *
 * The mobile app exposes its built-in Index notes servlet as the plugin
 * "Notes (Index)" (uuid 00000000-0000-0000-0002-000000000003). That plugin
 * has one action, create_note, which is the only way to add an item to the
 * feed. It cannot update or delete an existing feed item, so an update here
 * is copied as a new feed note with the note's current text, and deleting a
 * local note leaves the feed copy alone.
 *
 * The copy is best-effort: the local note is always the source of truth, and
 * Index being disabled or refusing the action must never fail a note turn.
 */

var notes = require('./notes');
var settings = require('../agent/settings');
var log = require('../agent/log');

var PLUGIN_UUID = '00000000-0000-0000-0002-000000000003';
var ACTION = 'create_note';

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

/**
 * Send one note. `note` may be a stored note object or the text itself.
 * The callback is optional; failures are logged rather than thrown.
 */
function send(note, callback) {
    var done = typeof callback === 'function' ? callback : function() {};
    if (!settings.getIndexNotes()) {
        done({ ok: false, skipped: true });
        return;
    }
    var text = typeof note === 'string' ? note : (note ? notes.format(note) : '');
    text = String(text == null ? '' : text).replace(/^\s+|\s+$/g, '');
    if (!text) {
        done({ ok: false, skipped: true });
        return;
    }
    if (!available()) {
        log.warn('index-feed.unavailable');
        done({ ok: false, code: 'unavailable' });
        return;
    }
    var request;
    try {
        request = Pebble.invokeAction({
            plugin: PLUGIN_UUID,
            action: ACTION,
            args: {
                text: text.substring(0, notes.MAX_NOTE_CHARS),
                // Force the built-in feed even when the user's default note
                // destination is Notion, Obsidian, or another plugin.
                destination: 'Index Notes'
            }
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

exports.PLUGIN_UUID = PLUGIN_UUID;
exports.ACTION = ACTION;
exports.available = available;
exports.send = send;
