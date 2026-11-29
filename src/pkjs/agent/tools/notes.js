/**
 * Notes tools.
 *
 * New notes are saved immediately and their text is polished in the
 * background. Updates are also optimistic: the reply is "Noted" before the
 * model reflows the note, and a failed reflow leaves the note untouched and
 * posts an error into the conversation later.
 *
 * All model work for one note is serialised, so two quick updates compose
 * instead of overwriting each other.
 */

var notes = require('../../lib/notes');
var settings = require('../settings');
var history = require('../history');
var cloudflare = require('../cloudflare');
var log = require('../log');

var UPDATE_FAILED = 'I couldn\'t update your note, so it was left unchanged.';

var CLEAN_PROMPT = [
    'You clean up dictated notes for a Pebble smartwatch.',
    'Rewrite the note so it reads as the user intended when they spoke it.',
    'Remove filler words and false starts such as "um", "uh", "you know", and "I mean".',
    'Resolve corrections made mid-note: when the speaker changes their mind, keep only the final intention.',
    'Remove command lead-ins such as "make a note that" or "remember that".',
    'Keep the speaker\'s meaning, wording, names, numbers, and language.',
    'Do not add facts, opinions, or advice. Do not summarize.',
    'If the note is a list, keep one item per line; otherwise keep it as prose.',
    'Reply with the cleaned note text only, with no quotes or commentary.'
].join(' ');

var EDIT_PROMPT = [
    'You update a note for a Pebble smartwatch.',
    'You are given the current note and a spoken instruction.',
    'Apply the instruction: the speaker may add, remove, reorder, correct, or replace content.',
    'Keep every item and every wording the instruction does not change.',
    'Preserve list items one per line. Do not add an item that is already present, and do not duplicate items.',
    'Do not add facts, opinions, or commentary.',
    'Also apply light dictation cleanup to the instruction: remove filler words and resolve self-corrections.',
    'Reply with the complete updated note text only, with no quotes or commentary.'
].join(' ');

var EDIT_MINIMAL_PROMPT = [
    'You update a note for a Pebble smartwatch.',
    'You are given the current note and a spoken instruction.',
    'Apply only the requested change.',
    'Preserve all other wording, order, line breaks, and punctuation exactly.',
    'Do not duplicate an item that is already in the note.',
    'Do not fix grammar, remove fillers, or rewrite anything else.',
    'Reply with the complete updated note text only, with no quotes or commentary.'
].join(' ');

var queues = {};

function tidy(text) {
    return String(text == null ? '' : text).replace(/^\s+|\s+$/g, '');
}

function wordCount(text) {
    return String(text || '').split(/\s+/).filter(function(word) {
        return !!word;
    }).length;
}

function replacementRequested(change) {
    return /replace|clear|remove all|delete all|start over|scratch|rewrite/i.test(String(change || ''));
}

/**
 * A rewrite is accepted only when it is non-empty, within the note cap, and
 * does not gut a long note without the user asking for a replacement. This
 * rejects bad model output; it never edits the text itself.
 */
function validateRewrite(before, after, change) {
    var text = tidy(after);
    if (!text) {
        return null;
    }
    if (text.length > notes.MAX_NOTE_CHARS) {
        return null;
    }
    if (before && wordCount(before) > 20) {
        var floor = Math.max(3, Math.floor(wordCount(before) * 0.4));
        if (wordCount(text) < floor && !replacementRequested(change)) {
            return null;
        }
    }
    return text;
}

function ask(system, user, callback) {
    // Notes are written in the background after "Noted", so latency is not
    // user-facing. Low effort is the safety setting: DeepSeek at "none" echoed
    // a "no wait ... instead" correction instead of resolving it, while "low"
    // fixed it; both Gemma and DeepSeek pass the full note suite at "low".
    cloudflare.chat(settings.getModelId(), [
        { role: 'system', content: system },
        { role: 'user', content: user }
    ], [], { effort: 'low' }, function(err, response) {
        if (err) {
            callback(err);
            return;
        }
        // Reasoning tokens share the completion budget with the answer. Never
        // write a half-finished note: keep the raw text or leave the old note
        // untouched and report the failure.
        if (response && response.truncated) {
            callback({ code: 'truncated', message: 'The model ran out of room before finishing the note.' });
            return;
        }
        var text = response && response.text ? tidy(response.text) : '';
        if (!text) {
            callback({ code: 'empty', message: 'The model returned no text.' });
            return;
        }
        callback(null, text);
    });
}

function cleanText(raw, callback) {
    ask(CLEAN_PROMPT, raw, function(err, text) {
        if (err) {
            callback(err);
            return;
        }
        var valid = validateRewrite('', text, '');
        if (!valid) {
            callback({ code: 'invalid', message: 'The cleaned note was not usable.' });
            return;
        }
        callback(null, valid);
    });
}

function editText(before, change, polish, callback) {
    var prompt = polish ? EDIT_PROMPT : EDIT_MINIMAL_PROMPT;
    var user = 'Note:\n' + before + '\n\nInstruction:\n' + change;
    ask(prompt, user, function(err, text) {
        if (err) {
            callback(err);
            return;
        }
        var valid = validateRewrite(before, text, change);
        if (!valid) {
            callback({ code: 'invalid', message: 'The updated note was not usable.' });
            return;
        }
        callback(null, valid);
    });
}

function cleanupEnabled() {
    return settings.getNoteCleanup();
}

function notify(ctx, message) {
    if (ctx && typeof ctx.notify === 'function') {
        try {
            ctx.notify(message);
        } catch (e) {
            log.error('notes.notify', e);
        }
    }
}

function pump(id) {
    var queue = queues[id];
    if (!queue || queue.busy) {
        return;
    }
    var job = queue.items.shift();
    if (!job) {
        delete queues[id];
        return;
    }
    queue.busy = true;
    var finished = false;
    function finish() {
        if (finished) {
            return;
        }
        finished = true;
        queue.busy = false;
        pump(id);
    }
    try {
        job(finish);
    } catch (error) {
        log.error('notes.job', error);
        finish();
    }
}

function enqueue(id, job) {
    var queue = queues[id];
    if (!queue) {
        queue = queues[id] = { items: [], busy: false };
    }
    queue.items.push(job);
    pump(id);
}

function runCleanup(id, done) {
    if (!cleanupEnabled()) {
        done();
        return;
    }
    var note = notes.get(id);
    if (!note) {
        done();
        return;
    }
    cleanText(note.raw || note.text, function(err, text) {
        if (err || !text) {
            log.warn('notes.clean.failed', { id: id, error: err && err.message });
            done();
            return;
        }
        var current = notes.get(id);
        if (current && !current.cleaned) {
            notes.setText(id, text, true);
        }
        done();
    });
}

function runEdit(id, change, ctx, done) {
    var note = notes.get(id);
    if (!note) {
        done();
        return;
    }
    editText(note.text, change, cleanupEnabled(), function(err, text) {
        if (err || !text) {
            log.warn('notes.edit.failed', { id: id, change: change, error: err && err.message });
            done();
            notify(ctx, UPDATE_FAILED);
            return;
        }
        if (!notes.get(id)) {
            // The note was deleted while the model was working.
            done();
            return;
        }
        notes.applyEdit(id, text, true);
        done();
    });
}

var ACKS = { Noted: true, Deleted: true, Undone: true };

// Only reach for the previous reply when the request points at it. A bare
// "make a note" with no content must still ask rather than saving an unrelated
// older answer.
function refersToPrevious(prompt) {
    return /\b(that|this|the answer|the information|the result|your (reply|answer|response)|what you (said|found|answered))\b/i.test(String(prompt || ''));
}

/**
 * "Save that to a note" refers to the previous turn, not the current sentence.
 * The extractor usually returns no content for that phrasing, so fall back to
 * the last assistant reply. Command acknowledgements are not useful notes.
 */
function lastAssistantText() {
    var recent = history.recentMessages(6);
    for (var i = recent.length - 1; i >= 0; i--) {
        if (recent[i].role !== 'assistant') {
            continue;
        }
        var text = tidy(recent[i].content);
        if (text && !ACKS[text]) {
            return text;
        }
    }
    return '';
}

function saveNote(args, ctx, callback) {
    var content = tidy(args.content);
    if (!content && ctx && refersToPrevious(ctx.prompt)) {
        content = lastAssistantText();
    }
    if (!content) {
        callback({ ok: false, error: 'What should the note say?' });
        return;
    }
    var note;
    try {
        note = notes.add(content, false);
    } catch (error) {
        callback({ ok: false, error: 'I couldn\'t save that note: ' + error.message });
        return;
    }
    if (cleanupEnabled()) {
        enqueue(note.id, function(done) {
            runCleanup(note.id, done);
        });
    }
    callback({ ok: true, text: 'Noted', data: { id: note.id } });
}

function updateNote(args, ctx, callback) {
    var find = tidy(args.find);
    var change = tidy(args.change);
    if (!change) {
        callback({ ok: false, error: 'What should I change?' });
        return;
    }
    var note = find ? notes.find(find) : null;
    if (!note) {
        // No existing note matched. Keep the thought instead of dropping it:
        // the reference becomes the new note's first line.
        var seed = find ? find + '\n' + change : change;
        try {
            note = notes.add(seed, false);
        } catch (error) {
            callback({ ok: false, error: 'I couldn\'t save that note: ' + error.message });
            return;
        }
        if (cleanupEnabled()) {
            enqueue(note.id, function(done) {
                runCleanup(note.id, done);
            });
        }
        callback({ ok: true, text: 'Noted', data: { id: note.id, created: true } });
        return;
    }
    enqueue(note.id, function(done) {
        runEdit(note.id, change, ctx, done);
    });
    callback({ ok: true, text: 'Noted', data: { id: note.id, created: false } });
}

function preview(text, limit) {
    var flat = String(text || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    if (flat.length > limit) {
        return flat.substring(0, limit - 3) + '...';
    }
    return flat;
}

function getNotes(args, ctx, callback) {
    var find = tidy(args.find);
    if (find) {
        var note = notes.find(find);
        if (!note) {
            callback({ ok: true, text: 'I couldn\'t find a note about that.', data: { notes: [] } });
            return;
        }
        callback({
            ok: true,
            text: note.text,
            data: { id: note.id, text: note.text, notes: [note] }
        });
        return;
    }
    var list = notes.all();
    if (!list.length) {
        callback({ ok: true, text: 'You have no notes.', data: { notes: [] } });
        return;
    }
    var parts = [];
    for (var i = 0; i < list.length && i < 4; i++) {
        parts.push(preview(list[i].text, 120));
    }
    callback({
        ok: true,
        text: list.length + (list.length === 1 ? ' note: ' : ' notes: ') + parts.join('; ') + '.',
        data: { count: list.length, notes: list.slice(0, 4) }
    });
}

function deleteNote(args, ctx, callback) {
    var find = tidy(args.find);
    var note = find ? notes.find(find) : (notes.all()[0] || null);
    if (!note) {
        callback({
            ok: false,
            error: find ? 'I couldn\'t find that note.' : 'You have no notes.'
        });
        return;
    }
    if (!notes.remove(note.id)) {
        callback({ ok: false, error: 'I couldn\'t find that note.' });
        return;
    }
    callback({ ok: true, text: 'Deleted', data: { deleted: note } });
}

function undoNote(args, ctx, callback) {
    var find = tidy(args.find);
    var note = find ? notes.find(find) : notes.lastChanged();
    if (!note) {
        callback({
            ok: true,
            text: find ? 'I couldn\'t find a note about that.' : 'There\'s nothing to undo.',
            data: {}
        });
        return;
    }
    enqueue(note.id, function(done) {
        var restored = notes.undo(note.id);
        done();
        if (restored) {
            callback({ ok: true, text: 'Undone', data: { id: note.id } });
        } else {
            callback({ ok: true, text: 'There\'s nothing to undo.', data: {} });
        }
    });
}

exports.saveNote = {
    name: 'save_note',
    description: 'Save a new note on the phone.',
    criteria: 'Make a new note, start a new list, remember something, or jot down a new item to keep. Use this when the user is starting a note or list rather than referring to one they already have. For example "make a note that I want pizza", "remember to call mum", or "make a shopping list".',
    fields: {
        content: {
            type: 'text',
            acceptGrounded: true,
            instructions: 'The note content exactly as the user dictated it, without the command words. When the request refers back to the conversation ("save that to a note", "remember this", "note that down"), use the information in the assistant\'s most recent reply. For example "I want to have pizza for dinner".'
        }
    },
    required: [],
    requiresKeys: [],
    noSynthesis: true,
    thought: function() {
        return 'Saving the note...';
    },
    run: saveNote
};

exports.updateNote = {
    name: 'update_note',
    description: 'Change an existing note.',
    criteria: 'Change a note the user already has, when they refer to it by name, as "that note", or by a loose description such as "the thing with the milk". Add, remove, reorder, or correct something in it, especially a list such as a grocery list. For example "add carrots to my grocery list" or "remove celery from the grocery note". Do not use this when the user is starting a new note or list.',
    fields: {
        find: {
            type: 'text',
            acceptGrounded: true,
            instructions: 'Words that identify the existing note to change, such as "grocery list" or "the note about the car". Do not include the change itself.'
        },
        change: {
            type: 'text',
            acceptGrounded: true,
            instructions: 'The change to make, exactly as the user stated it. When the request refers to the previous reply ("add that to my list"), use the information in the assistant\'s most recent reply. For example "add carrots and remove celery". Do not include the note reference.'
        }
    },
    required: ['find', 'change'],
    requiresKeys: [],
    noSynthesis: true,
    thought: function() {
        return 'Updating the note...';
    },
    run: updateNote
};

exports.getNotes = {
    name: 'get_notes',
    description: 'Read one note or list the notes.',
    criteria: 'Read a note back or list the user\'s notes. For example "what\'s on my grocery list?" or "what did I note about the car?"',
    fields: {
        find: {
            type: 'text',
            acceptGrounded: true,
            instructions: 'Words that identify the note to read, even when the request is a question. For "what\'s on my grocery list?" use "my grocery list"; for "what did I note about the car?" use "the car". Leave this null only when the user asks to list all notes without naming one, such as "read my notes".'
        }
    },
    required: [],
    requiresKeys: [],
    thought: function() {
        return 'Checking the notes...';
    },
    run: getNotes
};

exports.deleteNote = {
    name: 'delete_note',
    description: 'Delete a note.',
    criteria: 'Delete or forget a note, especially "that note" or the most recent one. For example "delete my grocery note".',
    fields: {
        find: {
            type: 'text',
            acceptGrounded: true,
            instructions: 'Words that identify the note to delete. Leave this null for the most recent note.'
        }
    },
    required: [],
    requiresKeys: [],
    noSynthesis: true,
    thought: function() {
        return 'Deleting the note...';
    },
    run: deleteNote
};

exports.undoNote = {
    name: 'undo_note_change',
    description: 'Undo the last change to a note.',
    criteria: 'Undo the most recent change to a note, for example "undo that last change" or "put that back the way it was".',
    fields: {
        find: {
            type: 'text',
            acceptGrounded: true,
            instructions: 'Words that identify the note whose last change should be undone. Leave this null for the most recently changed note.'
        }
    },
    required: [],
    requiresKeys: [],
    noSynthesis: true,
    thought: function() {
        return 'Undoing the change...';
    },
    run: undoNote
};

exports.cleanText = cleanText;
exports.editText = editText;
exports.validateRewrite = validateRewrite;
exports.UPDATE_FAILED = UPDATE_FAILED;
exports.CLEAN_PROMPT = CLEAN_PROMPT;
exports.EDIT_PROMPT = EDIT_PROMPT;
exports.EDIT_MINIMAL_PROMPT = EDIT_MINIMAL_PROMPT;
