/**
 * Notes tools.
 *
 * A note is structured: a short title, optional prose content, and a list of
 * items. New notes are saved immediately and polished in the background.
 * Updates are also optimistic: the reply is "Noted" before the note changes,
 * and a failed update leaves the note untouched and posts an error later.
 *
 * Simple add/remove instructions are applied deterministically to the item
 * list. Only instructions that need interpretation go to the model, and all
 * model work for one note is serialised so two quick updates compose instead
 * of overwriting each other.
 */

var notes = require('../../lib/notes');
var noteItems = require('../../lib/note-items');
var indexFeed = require('../../lib/index-feed');
var settings = require('../settings');
var history = require('../history');
var cloudflare = require('../cloudflare');
var log = require('../log');
var replies = require('../replies');

var UPDATE_FAILED = 'I couldn\'t update your note, so it was left unchanged.';

var NOTE_SHAPE = '{"title":"short name for the note","content":"general prose, or empty","items":["one list item","another"]}';

var CLEAN_PROMPT = [
    'You clean up dictated notes for a Pebble smartwatch.',
    'Rewrite the note so it reads as the user intended when they spoke it.',
    'Remove filler words and false starts such as "um", "uh", "you know", and "I mean".',
    'Resolve corrections made mid-note: when the speaker changes their mind, keep only the final intention.',
    'Remove command lead-ins such as "make a note that" or "remember that".',
    'Keep the speaker\'s meaning, wording, names, numbers, and language.',
    'Do not add facts, opinions, or advice. Do not summarize.',
    'Use the title for a short name, 2 to 6 words, that identifies the note.',
    'Use content for general prose that is not a list.',
    'Use items for a collection the user will add to or remove from, such as a shopping list or packing list.',
    'Reply with JSON only, in this shape: ' + NOTE_SHAPE + '.',
    'Do not wrap the JSON in code fences or add commentary.'
].join(' ');

var EDIT_PROMPT = [
    'You update a note for a Pebble smartwatch.',
    'You are given the current note as JSON and a spoken instruction.',
    'Apply the instruction: the speaker may add, remove, reorder, correct, or replace content.',
    'Keep every item and every wording the instruction does not change.',
    'Put list entries in items, one entry per array element. Put general prose in content.',
    'Do not add an item that is already present, and do not duplicate items.',
    'Keep the title unless the instruction renames the note.',
    'Do not add facts, opinions, or commentary.',
    'Also apply light dictation cleanup to the instruction: remove filler words and resolve self-corrections.',
    'Reply with the complete updated note as JSON only, in this shape: ' + NOTE_SHAPE + '.',
    'Do not wrap the JSON in code fences or add commentary.'
].join(' ');

var EDIT_MINIMAL_PROMPT = [
    'You update a note for a Pebble smartwatch.',
    'You are given the current note as JSON and a spoken instruction.',
    'Apply only the requested change.',
    'Preserve all other wording, order, and punctuation exactly.',
    'Keep list entries in items and general prose in content.',
    'Do not duplicate an item that is already in the note.',
    'Do not fix grammar, remove fillers, or rewrite anything else.',
    'Reply with the complete updated note as JSON only, in this shape: ' + NOTE_SHAPE + '.',
    'Do not wrap the JSON in code fences or add commentary.'
].join(' ');

// A model applying an unrelated change can quietly "improve" the title, which
// loses the name the user chose. A title is replaced only when a System One
// model is more than 90% sure the instruction itself asked for the rename.
var RENAME_THRESHOLD = 0.90;

var RENAME_QUESTIONS = {
    rename: {
        type: 'noul',
        instructions: 'Did the user explicitly ask to change the title of this note? Answer yes only when the instruction itself asks to rename the note or gives it a new name, as in "rename it to Weekend plans" or "call this note Groceries". Answer no when the instruction only adds, removes, reorders, or rewrites the note content, or when the suggested new title merely summarizes the change.'
    }
};

// Clairic answers the same question through p_null: a non-null span is the
// rename request itself, quoted from the instruction. It is consulted when
// Clef is unavailable or below the threshold.
var RENAME_FIELDS = {
    rename: {
        type: 'text',
        instructions: 'The words in the instruction that ask to change the note title, quoted exactly. Leave empty when the instruction does not rename the note.'
    }
};

var queues = {};
var idleWaiters = [];

function tidy(text) {
    return String(text == null ? '' : text).replace(/^\s+|\s+$/g, '');
}

function wordCount(text) {
    return String(text || '').split(/\s+/).filter(function(word) {
        return !!word;
    }).length;
}

function replacementRequested(change) {
    var text = String(change || '').toLowerCase();
    var words = ['replace', 'clear', 'remove all', 'delete all', 'start over', 'scratch', 'rewrite'];
    for (var i = 0; i < words.length; i++) {
        if (text.indexOf(words[i]) !== -1) {
            return true;
        }
    }
    return false;
}

function deriveTitle(value) {
    if (value.title) {
        return value.title;
    }
    var source = value.content || value.items.join(', ');
    var flat = String(source || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    if (!flat) {
        return '';
    }
    var words = flat.split(' ').slice(0, 5).join(' ');
    var title = words.replace(/[.,;:!?。、，；：！？]+$/g, '');
    if (title.length > notes.MAX_TITLE_CHARS) {
        title = title.substring(0, notes.MAX_TITLE_CHARS);
    }
    if (value.content && title.toLowerCase() === value.content.toLowerCase()) {
        return '';
    }
    return title;
}

/**
 * The model is asked for JSON, but a small model occasionally returns prose or
 * a fenced block. Fall back to the text parser so a note is never lost.
 */
function parseModelNote(text) {
    var raw = tidy(text);
    var start = raw.indexOf('{');
    var end = raw.lastIndexOf('}');
    if (start !== -1 && end > start) {
        try {
            var parsed = JSON.parse(raw.substring(start, end + 1));
            if (parsed && parsed.note && typeof parsed.note === 'object') {
                parsed = parsed.note;
            }
            if (parsed && (typeof parsed.title === 'string' ||
                typeof parsed.content === 'string' ||
                typeof parsed.items === 'string' ||
                Object.prototype.toString.call(parsed.items) === '[object Array]')) {
                var value = notes.normalizeValue(parsed);
                value.title = deriveTitle(value);
                return value;
            }
        } catch (error) {
            // Fall through to the plain-text parser.
        }
    }
    var fallback = raw;
    var fence = raw.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/i);
    if (fence) {
        fallback = fence[1];
    }
    return notes.parseText(fallback);
}

/**
 * A rewrite is accepted only when it has a title, prose, or items, stays
 * within the note cap, and does not gut a long note without the user asking
 * for a replacement. This rejects bad model output; it never edits the text.
 */
function validateNote(before, after, change) {
    var value = notes.normalizeValue(after);
    if (!value.title && !value.content && !value.items.length) {
        return null;
    }
    var text = notes.format(value);
    if (text.length > notes.MAX_NOTE_CHARS) {
        return null;
    }
    var previous = notes.normalizeValue(before || {});
    var previousText = notes.format(previous);
    if (replacementRequested(change)) {
        return value;
    }
    if (previous.items.length) {
        var floorItems = Math.max(1, Math.ceil(previous.items.length * 0.4));
        if (value.items.length < floorItems) {
            return null;
        }
    }
    if (wordCount(previousText) > 20) {
        var floor = Math.max(3, Math.floor(wordCount(previousText) * 0.4));
        if (wordCount(text) < floor) {
            return null;
        }
    }
    return value;
}

function validateRewrite(before, after, change) {
    var value = validateNote(before ? notes.parseText(before) : null, notes.parseText(after), change);
    return value ? notes.format(value) : null;
}

function titleKey(title) {
    return tidy(title).toLowerCase().replace(/\s+/g, ' ').replace(/[.,;:!?。、，；：！？]+$/g, '');
}

/**
 * True when the model is replacing an existing title. Naming a note that had
 * no title is cleanup, not a rename, and needs no approval.
 */
function titleChanged(before, after) {
    var were = titleKey(before);
    return !!were && were !== titleKey(after);
}

/**
 * Ask both System One models whether the instruction asked for this title.
 * Clef returns the probability directly in `noul`. Clairic reports p_null for
 * a quoted rename span, so 1 - p_null is its probability. Clef alone can
 * approve the rename; when it is not above 90%, Clairic gets the same
 * question. With no usable answer from either model the rename is refused, so
 * a model failure can never rename a note.
 */
function renameApproved(before, after, change, callback) {
    var state = 'Current note title: ' + tidy(before) +
        '\nInstruction: ' + tidy(change) +
        '\nNew title suggested by the note model: ' + tidy(after);

    function decide(probability) {
        log.info('notes.rename', {
            from: before, to: after, probability: probability,
            approved: probability > RENAME_THRESHOLD
        });
        callback(probability > RENAME_THRESHOLD);
    }

    function askClairic(clefProbability) {
        // Clairic sees only the instruction: the suggested title in the Clef
        // state is not something the user said, and must not be extracted as
        // a rename request.
        cloudflare.clairic('Instruction: ' + tidy(change), RENAME_FIELDS, null,
            function(err, extraction) {
                var field = extraction && extraction.answers ? extraction.answers.rename : null;
                var pNull = field && typeof field.p_null === 'number' ? field.p_null : null;
                if (pNull === null) {
                    log.warn('notes.rename.clairic.failed', {
                        from: before, to: after, error: err && err.message
                    });
                    decide(clefProbability === null ? 0 : clefProbability);
                    return;
                }
                var clairicProbability = 1 - pNull;
                decide(Math.max(clefProbability === null ? 0 : clefProbability, clairicProbability));
            });
    }

    cloudflare.clef(state, RENAME_QUESTIONS, function(err, result) {
        var answer = result && result.answers ? result.answers.rename : null;
        var probability = answer && typeof answer.noul === 'number' ? answer.noul : null;
        if (probability === null) {
            log.warn('notes.rename.clef.failed', {
                from: before, to: after, error: err && err.message
            });
            askClairic(null);
            return;
        }
        if (probability > RENAME_THRESHOLD) {
            decide(probability);
            return;
        }
        askClairic(probability);
    });
}

function keepTitle(current, value, change, callback) {
    if (!titleChanged(current.title, value.title)) {
        callback(value);
        return;
    }
    renameApproved(current.title, value.title, change, function(approved) {
        if (!approved) {
            log.info('notes.rename.refused', { from: current.title, to: value.title });
            value.title = current.title;
        }
        callback(value);
    });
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

function cleanNote(raw, callback) {
    ask(CLEAN_PROMPT, raw, function(err, text) {
        if (err) {
            callback(err);
            return;
        }
        var value = parseModelNote(text);
        var valid = validateNote(null, value, '');
        if (!valid) {
            callback({ code: 'invalid', message: 'The cleaned note was not usable.' });
            return;
        }
        callback(null, valid);
    });
}

function editNote(before, change, polish, callback) {
    var prompt = polish ? EDIT_PROMPT : EDIT_MINIMAL_PROMPT;
    var current = notes.normalizeValue(before);
    var user = 'Note:\n' + JSON.stringify({
        title: current.title,
        content: current.content,
        items: current.items
    }) + '\n\nInstruction:\n' + change;
    ask(prompt, user, function(err, text) {
        if (err) {
            callback(err);
            return;
        }
        var value = parseModelNote(text);
        var valid = validateNote(current, value, change);
        if (!valid) {
            callback({ code: 'invalid', message: 'The updated note was not usable.' });
            return;
        }
        keepTitle(current, valid, change, function(gated) {
            callback(null, gated);
        });
    });
}

// Older callers and the component eval use the text form. The structured
// functions above are the real implementation.
function cleanText(raw, callback) {
    cleanNote(raw, function(err, value) {
        callback(err, err ? '' : notes.format(value));
    });
}

function editText(before, change, polish, callback) {
    editNote(before, change, polish, function(err, value) {
        callback(err, err ? '' : notes.format(value));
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

/**
 * Copy the note's current text into the user's selected notes destination
 * when the Clay option is on. The destination has no update action, so each
 * update becomes a new note. Deletion is intentionally not mirrored. Failures
 * are logged by index-feed and never change the local note.
 */
function copyToIndex(id) {
    if (!settings.getIndexNotes()) {
        return;
    }
    var note = notes.get(id);
    if (note) {
        indexFeed.copy(note);
    }
}

function queueState() {
    for (var id in queues) {
        if (queues.hasOwnProperty(id)) {
            return true;
        }
    }
    return false;
}

function releaseIdle() {
    if (queueState() || !idleWaiters.length) {
        return;
    }
    var waiters = idleWaiters;
    idleWaiters = [];
    for (var i = 0; i < waiters.length; i++) {
        try {
            waiters[i]();
        } catch (error) {
            log.error('notes.idle', error);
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
        releaseIdle();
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
    var start = notes.get(id);
    if (!start) {
        done();
        return;
    }
    cleanNote(start.raw || notes.format(start), function(err, value) {
        if (err || !value) {
            log.warn('notes.clean.failed', { id: id, error: err && err.message });
            done();
            return;
        }
        // A title the user dictated (or supplied when starting the note) wins
        // over the cleanup model's suggestion.
        if (start.title) {
            value.title = start.title;
        }
        var current = notes.get(id);
        // Apply only if the note was not changed or edited while the model
        // was working, so cleanup cannot overwrite a newer update.
        if (current && !current.cleaned && current.updatedAt === start.updatedAt) {
            notes.setNote(id, value, true);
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
    var direct = noteItems.applyChange(note, change);
    if (direct) {
        if (notes.format(direct) !== notes.format(note)) {
            notes.applyEdit(id, direct, note.cleaned);
            copyToIndex(id);
        }
        done();
        return;
    }
    editNote(note, change, cleanupEnabled(), function(err, value) {
        if (err || !value) {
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
        var before = notes.format(note);
        var updated = notes.applyEdit(id, value, true);
        if (updated && notes.format(updated) !== before) {
            copyToIndex(id);
        }
        done();
    });
}

var ACKS = { Noted: true, Deleted: true, Undone: true };

function isAcknowledgement(text) {
    return !!ACKS[text] || /^Deleted(?: all \d+ notes?| the note)?\.?$/.test(text);
}

/**
 * "Save that to a note" refers to the previous turn, not the current sentence.
 * The router already answers uses_prior for the turn, so the extractor and
 * this fallback share one Clef decision. Command acknowledgements are not
 * useful notes.
 */
function lastAssistantText() {
    var recent = history.recentMessages(6);
    for (var i = recent.length - 1; i >= 0; i--) {
        if (recent[i].role !== 'assistant') {
            continue;
        }
        var text = tidy(recent[i].content);
        if (text && !isAcknowledgement(text)) {
            return text;
        }
    }
    return '';
}

function referenceTitle(find) {
    var title = tidy(find)
        .replace(/^(?:my|our|the|a|an)\s+/i, '')
        .replace(/\s+(?:note|notes|list|lists)$/i, '')
        .replace(/[.,;:!?。、，；：！？]+$/g, '');
    if (!title) {
        return '';
    }
    return title.charAt(0).toUpperCase() + title.slice(1);
}

function displayTitle(title) {
    var value = tidy(title).replace(/[:：]\s*$/, '');
    if (!value) {
        return '';
    }
    return value.charAt(0).toUpperCase() + value.slice(1);
}

/**
 * Recover a title the extractor missed from the command itself:
 * "make a grocery list with milk" -> "Grocery list". A bare "make a note"
 * has no name, so cleanup supplies one.
 */
function titleFromPrompt(prompt) {
    var match = tidy(prompt).match(
        /\b(?:make|create|start|new)\s+(?:me\s+)?(?:a|an|my|the)?\s*([a-z0-9'\- ]*?)\s*(list|note)\b/i
    );
    if (!match) {
        return '';
    }
    var prefix = tidy(match[1]);
    if (!prefix || /^(?:a|an|the|my|of|for|to|new)$/i.test(prefix)) {
        return '';
    }
    return displayTitle(prefix + ' ' + match[2].toLowerCase());
}

/**
 * Resolve a note for read/update/delete. A generic reference means the most
 * recently changed note; a named reference must match a note, otherwise the
 * caller creates a new one rather than guessing at an unrelated list.
 */
function resolveNote(find) {
    if (!find || notes.isGeneric(find)) {
        return notes.mostRecent();
    }
    // A named reference must match the note. Falling back to "the only list
    // note" would let an unrelated list swallow the change, which is worse
    // than creating a new note.
    return notes.find(find);
}

function noteFromChange(find, change) {
    var title = referenceTitle(find);
    var parsed = noteItems.parseInstruction(change);
    if (parsed.direct && parsed.add.length && !parsed.remove.length) {
        return { title: title, content: '', items: parsed.add };
    }
    var value = notes.parseText(change);
    value.title = title;
    return value;
}

function saveNote(args, ctx, callback) {
    var content = tidy(args.content);
    if (!content && ctx && ctx.usePrior) {
        content = lastAssistantText();
    }
    if (!content) {
        callback({ ok: false, error: 'What should the note say?' });
        return;
    }
    var value = notes.parseText(content);
    var title = tidy(args.title);
    if (title) {
        value.title = displayTitle(title);
    } else if (ctx && ctx.prompt) {
        var derived = titleFromPrompt(ctx.prompt);
        if (derived) {
            value.title = derived;
        }
    }
    var note;
    try {
        note = notes.add(value, false);
    } catch (error) {
        callback({ ok: false, error: 'I couldn\'t save that note: ' + error.message });
        return;
    }
    if (cleanupEnabled()) {
        enqueue(note.id, function(done) {
            runCleanup(note.id, function() {
                copyToIndex(note.id);
                done();
            });
        });
    } else {
        copyToIndex(note.id);
    }
    callback({
        ok: true,
        text: replies.noted(),
        data: { id: note.id, title: note.title, content: note.content, items: note.items }
    });
}

function createFromChange(find, change, ctx, callback) {
    // No existing note matched. Keep the thought instead of dropping it.
    var seed = noteFromChange(find, change);
    if (!seed.title && !seed.content && !seed.items.length) {
        seed.content = change;
    }
    var note;
    try {
        note = notes.add(seed, false);
    } catch (error) {
        callback({ ok: false, error: 'I couldn\'t save that note: ' + error.message });
        return;
    }
    if (cleanupEnabled()) {
        enqueue(note.id, function(done) {
            runCleanup(note.id, function() {
                copyToIndex(note.id);
                done();
            });
        });
    } else {
        copyToIndex(note.id);
    }
    callback({
        ok: true,
        text: replies.noted(),
        data: { id: note.id, title: note.title, items: note.items, created: true }
    });
}

function applyToNote(note, change, ctx, callback) {
    enqueue(note.id, function(done) {
        runEdit(note.id, change, ctx, done);
    });
    var current = notes.get(note.id) || note;
    callback({
        ok: true,
        text: replies.noted(),
        data: {
            id: note.id,
            title: current.title,
            content: current.content,
            items: current.items,
            created: false
        }
    });
}

function updateNote(args, ctx, callback) {
    var find = tidy(args.find);
    var change = tidy(args.change);
    if (!change) {
        callback({ ok: false, error: 'What should I change?' });
        return;
    }

    // A generic reference ("that note", "the note", or no reference at all)
    // means the most recently changed note. Only a named reference that does
    // not match starts a new note.
    var generic = !find || notes.isGeneric(find);
    var note = generic ? notes.mostRecent() : resolveNote(find);
    var canAsk = ctx && typeof ctx.ask === 'function';

    if (!note) {
        // A named reference can be a near miss rather than a new list. Offer
        // the notes that share a word with it, plus a new note, instead of
        // guessing or silently duplicating one.
        if (canAsk && noteChoices(find)) {
            chooseNote(find, change, ctx, callback);
            return;
        }
        createFromChange(find, change, ctx, callback);
        return;
    }

    // A confident match can still be a coin flip between two similar notes.
    if (canAsk && noteChoices(find)) {
        chooseNote(find, change, ctx, callback);
        return;
    }

    applyToNote(note, change, ctx, callback);
}

function preview(text, limit) {
    var flat = String(text || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    if (flat.length > limit) {
        return flat.substring(0, limit - 3) + '...';
    }
    return flat;
}

function label(note) {
    if (note.title) {
        return note.title;
    }
    return preview(notes.format(note), 80);
}

/**
 * The delete confirmation asks about the note by name: one sentence, no second
 * line. The watch ellipsizes what does not fit, but it would cut the question
 * mark with it, so the name is clipped here where the sentence is built. The
 * prose stands in when a note has no title.
 */
function deleteTitle(note) {
    var name = tidy(note.title) || preview(note.content || note.items.join(', '), 30);
    if (!name)
        name = 'this note';
    if (name.length > 30)
        name = name.slice(0, 27).replace(/[\s.,;:。、，；：]+$/, '') + '...';
    return 'Delete ' + name + '?';
}

/**
 * A named reference is ambiguous when no note clearly answers it, or when two
 * notes answer it about equally well. Both cases ask instead of guessing,
 * because a wrong guess edits the wrong list or creates a duplicate. A bare
 * reference ("add bread") is not ambiguous: it means the most recent note.
 */
function noteChoices(find) {
    if (!find || notes.isGeneric(find)) {
        return null;
    }
    var scored = notes.candidates(find, 7);
    if (!scored.length) {
        return null;
    }
    if (scored[0].score < notes.MATCH_THRESHOLD) {
        return scored;
    }
    if (scored.length > 1 && scored[1].score >= scored[0].score - notes.MATCH_MARGIN) {
        return scored;
    }
    return null;
}

/**
 * Ask the watch which note to change. A note id applies the change there,
 * "new" creates the note the single-match path would have created, and any
 * other answer leaves every note untouched. The dialog only exists because the
 * reference did not settle the note, so starting a new one is always offered.
 */
function chooseNote(find, change, ctx, callback) {
    var options = [];
    var scored = noteChoices(find) || [];
    for (var i = 0; i < scored.length; i++) {
        var note = scored[i].note;
        options.push({ key: note.id, label: label(note) });
    }
    options.push({ key: 'new', label: 'New note' });
    ctx.ask({
        title: 'Pick one',
        options: options
    }, function(answer) {
        var key = answer && answer.key;
        if (key === 'new') {
            createFromChange(find, change, ctx, callback);
            return;
        }
        var target = key ? notes.get(key) : null;
        if (target) {
            applyToNote(target, change, ctx, callback);
            return;
        }
        callback({ ok: true, text: 'Nothing changed.', data: { cancelled: true } });
    });
}

function getNotes(args, ctx, callback) {
    var find = tidy(args.find);
    if (find) {
        var note = resolveNote(find);
        if (!note) {
            callback({ ok: true, text: 'I couldn\'t find a note about that.', data: { notes: [] } });
            return;
        }
        callback({
            ok: true,
            text: notes.format(note),
            data: {
                id: note.id,
                title: note.title,
                content: note.content,
                items: note.items,
                text: notes.format(note),
                notes: [note]
            }
        });
        return;
    }
    var list = notes.all();
    if (!list.length) {
        callback({ ok: true, text: replies.noNotes(), data: { notes: [] } });
        return;
    }
    var parts = [];
    for (var i = 0; i < list.length && i < 4; i++) {
        parts.push(label(list[i]));
    }
    callback({
        ok: true,
        text: list.length + (list.length === 1 ? ' note: ' : ' notes: ') + parts.join('; ') + '.',
        data: { count: list.length, notes: list.slice(0, 4) }
    });
}

var ALL_TARGET = /\b(?:all\s+(?:of\s+)?(?:them|these|those|my\s+notes?|the\s+notes?|notes?)|every\s+(?:single\s+)?(?:note|one\s+of\s+them)|each\s+(?:of\s+)?(?:the\s+|my\s+)?notes?|(?:them|these|those)\s+all)\b/i;
var ALL_BARE = /^\s*(?:delete|forget|erase)\s+(?:all|everything)\s*[.!]?\s*$/i;

/**
 * "Delete all of them" after a note list means every note. The extractor often
 * drops the optional find field for this wording, so the original prompt is
 * part of the check; without it the tool would delete only the newest note and
 * still say "Deleted".
 */
function allNotesRequested(find, prompt) {
    var candidates = [tidy(prompt), tidy(find)];
    for (var i = 0; i < candidates.length; i++) {
        var text = candidates[i];
        if (text && (ALL_BARE.test(text) || ALL_TARGET.test(text))) {
            return true;
        }
    }
    return false;
}

function deleteNote(args, ctx, callback) {
    var find = tidy(args.find);
    var request = ctx && (ctx.prompt || ctx.resolvedPrompt);
    if (allNotesRequested(find, request)) {
        var list = notes.all();
        if (!list.length) {
            callback({ ok: false, error: replies.noNotes() });
            return;
        }
        var count = notes.removeAll();
        if (!count) {
            callback({ ok: false, error: 'I couldn\'t delete your notes.' });
            return;
        }
        callback({
            ok: true,
            text: count === 1 ? 'Deleted the note.' : 'Deleted all ' + count + ' notes.',
            data: { deleted: list, count: count }
        });
        return;
    }
    var note = find ? resolveNote(find) : notes.mostRecent();
    if (!note) {
        callback({
            ok: false,
            error: find ? 'I couldn\'t find that note.' : replies.noNotes()
        });
        return;
    }

    function remove() {
        if (!notes.remove(note.id)) {
            callback({ ok: false, error: 'I couldn\'t find that note.' });
            return;
        }
        callback({ ok: true, text: replies.deleted(), data: { deleted: note } });
    }

    // A note cannot be restored by voice (undo only covers edits), so a
    // deletion is proposed on the watch first. Declining, closing the watch or
    // an undelivered dialog all leave the note alone.
    if (!ctx || typeof ctx.ask !== 'function') {
        remove();
        return;
    }
    ctx.ask({
        title: deleteTitle(note),
        selected: 0,
        options: [
            { key: 'cancel', label: 'Keep' },
            { key: 'confirm', label: 'Delete' }
        ]
    }, function(answer) {
        if (answer && answer.key === 'confirm') {
            remove();
            return;
        }
        callback({ ok: true, text: 'Kept it.', data: { cancelled: note } });
    });
}

function undoNote(args, ctx, callback) {
    var find = tidy(args.find);
    var note = (!find || notes.isGeneric(find)) ? notes.lastChanged() : resolveNote(find);
    if (!note) {
        callback({
            ok: true,
            text: find ? 'I couldn\'t find a note about that.' : 'There\'s nothing to undo.',
            data: {}
        });
        return;
    }
    enqueue(note.id, function(done) {
        var current = notes.get(note.id);
        var before = current ? notes.format(current) : '';
        var restored = notes.undo(note.id);
        if (restored && notes.format(restored) !== before) {
            copyToIndex(note.id);
        }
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
    criteria: 'Save a new note, start a new list, or remember something, but only when the user explicitly asks to save, note, or remember it. Do not use this for an ordinary statement of fact ("the main phrase is blue heron") or a conversational reply. For example "make a note that I want pizza", "remember to call mum", or "make a shopping list".',
    fields: {
        content: {
            type: 'text',
            acceptGrounded: true,
            instructions: 'The note content exactly as the user dictated it, without the command words. When the request refers back to the conversation ("save that to a note", "remember this", "note that down"), use the information in the assistant\'s most recent reply. For example "I want to have pizza for dinner".'
        },
        title: {
            type: 'text',
            instructions: 'A short name for the note when the user gives one, such as "Groceries" for "make a grocery list". Leave this null when the user does not name the note.'
        }
    },
    required: [],
    requiresKeys: [],
    noSynthesis: true,
    earlyFinishOnSuccess: true,
    thought: function() {
        return replies.progress('Saving the note');
    },
    run: saveNote
};

exports.updateNote = {
    name: 'update_note',
    description: 'Change an existing note.',
    criteria: 'Change a note the user already has, including adding an item to a list or removing one. Use this when they name the note, or when they say "that note" or "the note" after a note was just saved or read, and also when they simply say "add carrots" or "remove celery" after taking a note. For example "add carrots to my grocery list", "remove celery from the grocery note", or "add bread to that note". Do not use this when the user is starting a new note or list.',
    fields: {
        find: {
            type: 'text',
            acceptGrounded: true,
            instructions: 'The note\'s name, or words from its title, such as "grocery list" or "the car note". Leave this null when the user says "that note", "the note", "it", or does not name a note at all, so the most recent note is used.'
        },
        change: {
            type: 'text',
            acceptGrounded: true,
            question: 'What should I change?',
            questions: [
                'What should I change?',
                'Change what?',
                'What is the change?'
            ],
            instructions: 'The change to make, exactly as the user stated it. When the request refers to the previous reply ("add that to my list"), use the information in the assistant\'s most recent reply. For example "add carrots and remove celery". Do not include the note reference.'
        }
    },
    required: ['change'],
    requiresKeys: [],
    noSynthesis: true,
    earlyFinishOnSuccess: true,
    thought: function() {
        return replies.progress('Updating the note');
    },
    run: updateNote
};

exports.getNotes = {
    name: 'get_notes',
    description: 'Read one note or list the notes.',
    criteria: 'Read a note back or list the user\'s notes, but only when the user explicitly asks to read a note or list. Do not use this for a question about something said earlier in the conversation. For example "what\'s on my grocery list?" or "what did I note about the car?"',
    fields: {
        find: {
            type: 'text',
            acceptGrounded: true,
            instructions: 'The note\'s name, or words from its title, even when the request is a question. For "what\'s on my grocery list?" use "my grocery list"; for "what did I note about the car?" use "the car note". Leave this null only when the user asks to list all notes without naming one, such as "read my notes".'
        }
    },
    required: [],
    requiresKeys: [],
    thought: function() {
        return replies.progress('Checking the notes');
    },
    run: getNotes
};

exports.deleteNote = {
    name: 'delete_note',
    description: 'Delete one note or every note.',
    criteria: 'Delete or forget a note, especially "that note" or the most recent one, or delete all notes. For example "delete my grocery note" or "delete all of them".',
    fields: {
        find: {
            type: 'text',
            acceptGrounded: true,
            instructions: 'Words that identify the note to delete. Leave this null for the most recent note, or when the user says "all", "all of them", or "everything".'
        }
    },
    required: [],
    requiresKeys: [],
    noSynthesis: true,
    earlyFinishOnSuccess: true,
    thought: function() {
        return replies.progress('Deleting the note');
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
    earlyFinishOnSuccess: true,
    thought: function() {
        return replies.progress('Undoing the change');
    },
    run: undoNote
};

exports.cleanNote = cleanNote;
exports.editNote = editNote;
exports.cleanText = cleanText;
exports.editText = editText;
exports.parseModelNote = parseModelNote;
exports.validateNote = validateNote;
exports.validateRewrite = validateRewrite;
exports.whenIdle = function(callback) {
    if (!queueState()) {
        callback();
        return;
    }
    idleWaiters.push(callback);
};
exports.reset = function() {
    queues = {};
    idleWaiters = [];
};
exports.UPDATE_FAILED = UPDATE_FAILED;
exports.CLEAN_PROMPT = CLEAN_PROMPT;
exports.EDIT_PROMPT = EDIT_PROMPT;
exports.EDIT_MINIMAL_PROMPT = EDIT_MINIMAL_PROMPT;
exports.RENAME_THRESHOLD = RENAME_THRESHOLD;
exports.RENAME_QUESTIONS = RENAME_QUESTIONS;
exports.RENAME_FIELDS = RENAME_FIELDS;