/**
 * Pre-tool disambiguation without a generation call.
 *
 * Clef decides whether the request needs a resolved window or prior context.
 * Clairic extracts the grounded window, date, place, reference and topic.
 * time-window.js turns the window into absolute UTC instants. The engine
 * builds date-specific search queries from the reference and topic, so no
 * chat model is needed before the tool runs.
 */

var cloudflare = require('./cloudflare');
var timeConvert = require('./time-convert');
var timeWindow = require('./time-window');
var extract = require('./extract');
var router = require('./router');
var tools = require('./tools');
var location = require('../location');
var settings = require('./settings');
var log = require('./log');

var FACTS = {
    window: {
        type: 'text',
        instructions: 'Which relative time window does the user mean? Reply with one of: today, tomorrow, yesterday, tonight, this_week, next, now, none. Use today for "today" or an unspecified current day. Use next for "the next ..." or "the next event"; it means the first event after now. Use none when there is no relative time.'
    },
    date: {
        type: 'date',
        instructions: 'An explicit date the user names, if any. Leave empty when the date comes from a relative word like today or tomorrow.'
    },
    place: {
        type: 'text',
        instructions: 'The place the user means, resolving "here" using the user location. Leave empty if no place is needed.'
    },
    reference: {
        type: 'text',
        instructions: 'The person, thing, or event the user refers to, using the previous conversation. Prefer the subject of the earlier question over a detail that only appeared in the earlier answer. Leave empty if there is no reference.'
    },
    topic: {
        type: 'text',
        instructions: 'The key noun or object the user asks about, using a word from the request.'
    }
};

function transcript(messages) {
    var lines = [];
    for (var i = 0; i < messages.length; i++) {
        var message = messages[i];
        lines.push((message.role === 'user' ? 'User' : 'Assistant') + ': ' + message.content);
    }
    return lines.join('\n');
}

function locationLine() {
    if (location.isReady()) {
        var pos = location.getPos();
        if (pos && typeof pos.lat === 'number' && typeof pos.lon === 'number') {
            return 'User location (latitude, longitude): ' + pos.lat.toFixed(4) + ', ' + pos.lon.toFixed(4) + '.';
        }
    }
    return 'User location: unavailable.';
}

function contextState(context, prompt) {
    var parts = [];
    if (context) {
        parts.push('Previous conversation:');
        parts.push(context);
        parts.push('');
    }
    parts.push('Current local time: ' + timeConvert.localNow() + '.');
    parts.push('Preferred units: ' + (settings.getUnits() || 'automatic'));
    parts.push('Location available: ' + (location.isReady() ? 'yes' : 'no'));
    parts.push(locationLine());
    parts.push('');
    parts.push('User: ' + prompt);
    return parts.join('\n');
}

function detect(prompt, context, callback) {
    // The router owns the resolution questions so one Clef call can answer
    // both "which tool?" and "does this need resolving?". detect() remains
    // available for callers that only want the resolution signal.
    cloudflare.clef(contextState(context, prompt), router.resolutionQuestions(), function(err, response) {
        if (err) {
            callback(err);
            return;
        }
        callback(null, router.evaluateResolution(response.answers || {}));
    });
}

function facts(prompt, context, callback) {
    cloudflare.clairic(contextState(context, prompt), FACTS, extract.referenceDate(), function(err, result) {
        if (err) {
            callback(err);
            return;
        }
        var answers = result.answers || {};
        var offset = -(new Date()).getTimezoneOffset();
        var date = answers.date && answers.date.value;
        var kind = answers.window && answers.window.value;
        callback(null, {
            date: date,
            place: answers.place && answers.place.value,
            reference: answers.reference && answers.reference.value,
            topic: answers.topic && answers.topic.value,
            window: timeWindow.build(kind, date, Date.now(), offset)
        });
    });
}

function normalized(value) {
    return String(value || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
}

// Clairic often returns the reference again as the topic ("New Orleans
// Pelicans" + "New Orleans Pelicans game"), and the old equality check let the
// name through twice. Compare by containment so a query never repeats a phrase.
function overlaps(haystack, needle) {
    var outer = normalized(haystack).toLowerCase();
    var inner = normalized(needle).toLowerCase();
    if (!outer || !inner) {
        return false;
    }
    return outer.indexOf(inner) !== -1 || inner.indexOf(outer) !== -1;
}

function hasWord(value, word) {
    var words = normalized(value).toLowerCase().split(' ');
    return words.indexOf(word) !== -1;
}

function dedupeWords(value) {
    var words = normalized(value).split(' ');
    var out = [];
    for (var i = 0; i < words.length; i++) {
        if (i && words[i].toLowerCase() === words[i - 1].toLowerCase()) {
            continue;
        }
        out.push(words[i]);
    }
    return out.join(' ');
}

// The query is built from the grounded pieces, so it stays a name plus the
// property that was asked for instead of the raw dictated sentence.
function queryBase(values, prompt, target) {
    var base = normalized(values.reference);
    var topic = normalized(values.topic);
    if (topic && !overlaps(base, topic)) {
        base += (base ? ' ' : '') + topic;
    }
    if (!base) {
        base = normalized(prompt);
    }
    if (target === 'time' && !hasWord(base, 'time')) {
        base += ' start time';
    }
    return dedupeWords(base);
}

function selectContext(reference, messages) {
    var needle = String(reference || '').toLowerCase();
    if (needle) {
        for (var i = messages.length - 1; i >= 0; i--) {
            var text = String(messages[i].content || '').toLowerCase();
            if (text.indexOf(needle) !== -1) {
                var start = Math.max(0, i - 1);
                return transcript(messages.slice(start, i + 1));
            }
        }
    }
    return transcript(messages.slice(-2));
}

function build(prompt, messages, signal, values) {
    values = values || {};
    var base = queryBase(values, prompt, signal.target);
    var selected = signal.needsContext ? selectContext(values.reference, messages) : '';
    return {
        needed: true,
        needsContext: signal.needsContext,
        needsResolution: signal.needsResolution,
        prompt: prompt,
        queryBase: base,
        queries: timeWindow.queries(base, values.window),
        window: values.window || null,
        context: selected,
        reference: values.reference || '',
        topic: values.topic || '',
        place: values.place || '',
        targetKind: signal.target,
        polar: signal.polar
    };
}

// The router answers the resolution questions in its own Clef call. When it
// says no resolution is needed, its decision is already the turn's routing
// decision, so the engine does not need a second Clef pass. When it does need
// resolution, Clairic extracts the facts and the engine routes again with the
// resolved state.
function resolveWithRouter(prompt, recentMessages, callback) {
    var messages = recentMessages || [];
    var context = transcript(messages);
    router.decide(contextState(context, prompt), tools.criteria(), function(err, decision) {
        if (err) {
            callback(err);
            return;
        }
        var signal = {
            needed: !!decision.needed,
            needsResolution: !!decision.needsResolution,
            needsContext: !!decision.needsContext,
            target: decision.targetKind || 'other',
            polar: !!decision.polar
        };
        if (!signal.needed) {
            log.info('resolver.clean', { prompt: prompt });
            callback(null, { needed: false, needsContext: false, decision: decision });
            return;
        }
        facts(prompt, signal.needsContext ? context : '', function(factErr, values) {
            // A rate limit here means the rest of the turn will hit the same
            // wall. Report it instead of routing into a burst of calls that
            // can only fail.
            if (factErr && factErr.status === 429) {
                callback(factErr);
                return;
            }
            var result = build(prompt, messages, signal, values);
            log.info('resolver.result', result);
            callback(null, result);
        });
    });
}

exports.resolve = resolveWithRouter;
// The unit-test setup stubs exports.resolve so a turn never reaches the
// network by accident. preflight is the same function under a name the stub
// does not replace, so the combined-call behaviour can still be tested.
exports.preflight = resolveWithRouter;
exports.detect = detect;
exports.facts = facts;
exports.build = build;
exports.queryBase = queryBase;
exports.overlaps = overlaps;
exports.selectContext = selectContext;
exports.transcript = transcript;
exports.contextState = contextState;
