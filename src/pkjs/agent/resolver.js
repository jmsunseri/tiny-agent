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
var util = require('./util');
var text = require('./text');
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
    weekday: {
        type: 'enum',
        enum: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'],
        instructions: 'The weekday the user names as the window, for example "this Sunday" or "on Friday". Leave empty when the request uses another time word such as today, tomorrow, tonight, or this week, and when no weekday is named.'
    },
    place: {
        type: 'text',
        instructions: 'The place the user means, resolving "here" using the user location. Leave empty if no place is needed.'
    },
    reference: {
        type: 'text',
        instructions: 'The person, thing, or event the current request is about. For a comparison, use the entity being asked about in the current request, not the thing it is compared with (for example, Osaka in "How much smaller is Osaka?"). For a pronoun such as he, she, it, or that, resolve it to the specific value from the previous answer when one is named (for example, Node.js 26.13.0), not just the general topic. Leave empty if there is no reference.'
    },
    attribute: {
        type: 'text',
        instructions: 'The property or relation the user asks about, using a word from the request: for example height, population, price, start time, opponent, venue, or date. Do not repeat the reference. Leave empty if there is no property.'
    },
    compare_to: {
        type: 'text',
        instructions: 'Only for a comparison: the entity or value from the previous turn that the current request compares against. For example, for "Is that taller than Denali?" after a question about Kilimanjaro, use Mount Kilimanjaro. Leave empty when this is not a comparison.'
    },
    prior_value: {
        type: 'text',
        instructions: 'For a follow-up that refers to a specific value from the previous answer, copy that exact value here, for example Node.js 26.13.0 or 14.27 million people. Leave empty when the current request does not refer to a specific previous value.'
    },
    prior_subject: {
        type: 'text',
        instructions: 'When the current request refers back to the previous answer with a pronoun or a short reference, copy the person, thing, or event that answer is about, using the exact words from that answer. Never use a number, date, clock time, or location. Leave empty when the request does not refer back.'
    },
    relation: {
        type: 'enum',
        enum: ['compare', 'lookup', 'follow_up', 'news', 'time', 'none'],
        instructions: 'The kind of request. Use compare when the request compares the current reference with an earlier entity or value.'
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

function contextState(context, prompt) {
    var parts = [];
    if (context) {
        parts.push('Previous conversation:');
        parts.push(context);
        parts.push('');
    }
    parts.push('Current local time: ' + timeConvert.localNow() + '.');
    parts.push('Preferred units: ' + (settings.getUnits() || 'not specified'));
    parts.push('Location available: ' +
        (location.isReady() ? 'yes' : (location.isPending() ? 'pending' : 'no')));
    parts.push(util.locationLine());
    parts.push('');
    parts.push('User: ' + prompt);
    return parts.join('\n');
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
        var kind = normalizeWindow(answers.window && answers.window.value);
        callback(null, {
            date: date,
            place: usable(answers.place),
            reference: usable(answers.reference),
            // Attribute and topic are query words, not the answer. A slightly
            // lower floor keeps a grounded "co-found" or "Cloudflare" without
            // admitting the sub-0.4 noise the last resolver test pins.
            attribute: usable(answers.attribute, 0.4),
            compareTo: usable(answers.compare_to),
            priorValue: usablePrior(answers.prior_value),
            priorSubject: usablePrior(answers.prior_subject),
            relation: normalizeRelation(answers.relation && answers.relation.value),
            topic: usable(answers.topic, 0.4),
            window: timeWindow.build(kind, date, Date.now(), offset,
                answers.weekday && answers.weekday.value)
        });
    });
}

// Clairic often returns the reference again as the topic ("New Orleans
// Pelicans" + "New Orleans Pelicans game"), and the old equality check let the
// name through twice. Compare by containment so a query never repeats a phrase.
function overlaps(haystack, needle) {
    var outer = util.normalized(haystack).toLowerCase();
    var inner = util.normalized(needle).toLowerCase();
    if (!outer || !inner) {
        return false;
    }
    return outer.indexOf(inner) !== -1 || inner.indexOf(outer) !== -1;
}

// A resolver field is only usable when its own answer is confident. Clairic
// reports p_null and confidence for every field, but facts() used to copy the
// raw value, so a low-confidence guess still steered the search.
function usable(answer, minConfidence) {
    if (!answer || answer.value === null || typeof answer.value === 'undefined') {
        return '';
    }
    if (extract.isUncertain({
        type: 'text',
        minConfidence: typeof minConfidence === 'number' ? minConfidence : undefined
    }, answer)) {
        return '';
    }
    return util.normalized(answer.value);
}

// A prior value is a copy, not a guess: when Clairic grounds it to a literal
// span, keep it even if it is unsure whether the request refers back to it.
// build() still checks that the span came from an assistant answer, which is
// what stops a number scraped from the user's location or the clock.
function usablePrior(answer) {
    if (!answer || answer.value === null || typeof answer.value === 'undefined') {
        return '';
    }
    var grounded = answer.grounding_method === 'literal_source' ||
        (Object.prototype.toString.call(answer.span) === '[object Array]');
    if (!grounded) {
        return usable(answer);
    }
    return util.normalized(answer.value);
}

var WINDOW_KINDS = {
    today: 'today',
    day: 'today',
    tomorrow: 'tomorrow',
    yesterday: 'yesterday',
    tonight: 'tonight',
    evening: 'tonight',
    this_week: 'this_week',
    week: 'this_week',
    now: 'now',
    next: 'next',
    none: 'none'
};

// The window field is free text, so a decoder can return a fragment such as
// "y". Anything outside the known set means "no relative time", not a guess.
function normalizeWindow(value) {
    var text = util.normalized(value).toLowerCase().replace(/\s+/g, '_');
    return WINDOW_KINDS[text] || 'none';
}

// `relation` is an enum field. Validate the model's value; do not parse
// English words from the user or from free text.
var RELATIONS = {
    compare: true,
    lookup: true,
    follow_up: true,
    news: true,
    time: true,
    none: true
};

function normalizeRelation(value) {
    var text = util.normalized(value).toLowerCase();
    return RELATIONS[text] ? text : '';
}

function distinctEntities(left, right) {
    var a = util.normalized(left);
    var b = util.normalized(right);
    return !!a && !!b && !overlaps(a, b);
}

// A previous value must be copied from an earlier answer. Grounding alone
// accepts any matching text, including the clock or the GPS coordinates.
function fromAssistant(value, messages) {
    var needle = util.normalized(value).toLowerCase();
    if (!needle) {
        return false;
    }
    for (var i = 0; i < (messages || []).length; i++) {
        if (messages[i].role !== 'assistant') {
            continue;
        }
        if (String(messages[i].content || '').toLowerCase().indexOf(needle) !== -1) {
            return true;
        }
    }
    return false;
}

function comparisonRequested(relation) {
    return normalizeRelation(relation) === 'compare';
}

function hasWord(value, word) {
    var words = util.normalized(value).toLowerCase().split(' ');
    return words.indexOf(word) !== -1;
}

function dedupeWords(value) {
    var words = util.normalized(value).split(' ');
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
// property that was asked for instead of the raw dictated sentence. A
// comparison also carries the earlier entity, so the search does not collapse
// into a search for the new name alone.
function queryBase(values, prompt, target) {
    var base = util.normalized(values.reference);
    var attribute = util.normalized(values.attribute);
    var topic = util.normalized(values.topic);
    var compareTo = util.normalized(values.compare_to) || util.normalized(values.compareTo);
    var priorSubject = util.normalized(values.prior_subject) || util.normalized(values.priorSubject);
    if (/^(supported|support|supported until|support ends)$/i.test(attribute)) {
        attribute = 'end of life';
    }
    // A junk reference such as Clairic's "21" span must not become the search
    // subject. A pronoun follow-up carries the named prior subject instead;
    // the previous answer's *value* is evidence, not a query word.
    var replacedReference = false;
    if ((!base || !text.hasLetter(base)) && priorSubject) {
        base = priorSubject;
        replacedReference = true;
    }
    var property = attribute || topic;
    if (property && !overlaps(base, property)) {
        base += (base ? ' ' : '') + property;
    }
    // When the reference was junk and the prior subject supplied the subject,
    // the topic is the other named thing ("Matthew Prince" + "co-found" +
    // "Cloudflare"). A generic topic such as "peak" is not appended when the
    // reference was already a real name.
    if (replacedReference && topic && !overlaps(base, topic) &&
        !(property && overlaps(property, topic))) {
        base += (base ? ' ' : '') + topic;
    }
    if (compareTo && !overlaps(base, compareTo)) {
        base += (base ? ' ' : '') + 'vs ' + compareTo;
    }
    if (!base) {
        base = util.normalized(prompt);
    }
    if (target === 'time' && !hasWord(base, 'time') &&
        !/end of life|eol|lifecycle|support/i.test(base)) {
        base += ' start time';
    }
    return dedupeWords(base);
}

// An exchange whose user turn names the reference is the anchor. An assistant
// answer that leads with the reference is a strong secondary. A later answer
// that only mentions the reference in passing is weak; that distinction is
// what keeps "very close to Kyoto" from beating the turn where Kyoto was the
// subject.
function exchangeScore(group, messages, needle) {
    var user = '';
    var assistant = '';
    for (var i = group[0]; i <= group[1]; i++) {
        if (messages[i].role === 'user') {
            user += ' ' + String(messages[i].content || '');
        } else {
            assistant += ' ' + String(messages[i].content || '');
        }
    }
    var score = 0;
    if (user.toLowerCase().indexOf(needle) !== -1) {
        score += 10;
    }
    var at = assistant.toLowerCase().indexOf(needle);
    if (at !== -1) {
        score += at < 40 ? 6 : 2;
    }
    return score;
}

function selectContext(reference, messages, compareTo) {
    var needles = [];
    var candidates = [reference, compareTo];
    for (var n = 0; n < candidates.length; n++) {
        var candidate = util.normalized(candidates[n]).toLowerCase();
        if (candidate && needles.indexOf(candidate) === -1) {
            needles.push(candidate);
        }
    }
    if (!needles.length) {
        return transcript(messages.slice(-2));
    }
    // Group the transcript into whole exchanges. Selecting one message from a
    // pair can return the previous assistant answer without its question.
    var groups = [];
    for (var i = 0; i < messages.length; i++) {
        if (messages[i].role !== 'user') {
            continue;
        }
        var end = i;
        while (end + 1 < messages.length && messages[end + 1].role !== 'user') {
            end++;
        }
        groups.push([i, end]);
        i = end;
    }
    // Pick the best exchange for each named entity independently. This keeps
    // both sides of a comparison without letting a newer incidental mention
    // replace the older anchor.
    var chosen = [];
    for (var h = 0; h < needles.length; h++) {
        var best = -1;
        var bestScore = 0;
        for (var g = groups.length - 1; g >= 0; g--) {
            var score = exchangeScore(groups[g], messages, needles[h]);
            if (score > bestScore) {
                bestScore = score;
                best = g;
            }
        }
        if (best !== -1 && chosen.indexOf(best) === -1) {
            chosen.push(best);
        }
    }
    if (!chosen.length) {
        return transcript(messages.slice(-2));
    }
    var picked = [];
    for (var c = 0; c < chosen.length; c++) {
        var group = groups[chosen[c]];
        for (var j = group[0]; j <= group[1]; j++) {
            if (picked.indexOf(j) === -1) {
                picked.push(j);
            }
        }
    }
    picked.sort(function(a, b) { return a - b; });
    var lines = [];
    for (var k = 0; k < picked.length; k++) {
        lines.push(transcript([messages[picked[k]]]));
    }
    return lines.join('\n');
}

function build(prompt, messages, signal, values) {
    values = values || {};
    var reference = util.normalized(values.reference);
    var attribute = util.normalized(values.attribute);
    var compareTo = util.normalized(values.compareTo || values.compare_to);
    var priorValue = util.normalized(values.priorValue || values.prior_value);
    var relation = util.normalized(values.relation);
    var topic = util.normalized(values.topic);
    var place = util.normalized(values.place);

    // A comparison needs two distinct entities. Clairic sometimes returns the
    // reference again as compare_to, which collapses the query to one subject
    // and searches for the wrong thing. Treat that as unresolved instead.
    if (!distinctEntities(reference, compareTo)) {
        compareTo = '';
    }
    // A previous value must be copied from an earlier answer. Grounding alone
    // accepts any matching text, including a GPS coordinate or the clock.
    if (priorValue && !fromAssistant(priorValue, messages)) {
        priorValue = '';
    }
    var priorSubject = util.normalized(values.priorSubject || values.prior_subject);
    if (!priorValue && signal.needsContext &&
        (!reference || !text.hasLetter(reference)) &&
        priorSubject && text.hasLetter(priorSubject) &&
        fromAssistant(priorSubject, messages)) {
        priorValue = priorSubject;
    }
    var inconsistent = comparisonRequested(relation) && !compareTo;
    var clean = {
        reference: reference,
        attribute: attribute,
        compareTo: compareTo,
        priorValue: priorValue,
        priorSubject: priorSubject,
        relation: relation,
        topic: topic,
        place: place
    };
    var base = inconsistent ? '' : queryBase(clean, prompt, signal.target);
    var selected = signal.needsContext ? selectContext(reference, messages, compareTo) : '';
    return {
        needed: true,
        needsContext: signal.needsContext,
        needsResolution: signal.needsResolution,
        prompt: prompt,
        queryBase: base,
        queries: inconsistent ? [] : timeWindow.queries(base, values.window),
        window: values.window || null,
        context: selected,
        reference: reference,
        attribute: attribute,
        compareTo: compareTo,
        priorValue: priorValue,
        priorSubject: priorSubject,
        relation: relation,
        topic: topic,
        place: place,
        targetKind: signal.target,
        polar: signal.polar,
        inconsistent: inconsistent
    };
}

// The router answers the resolution questions in its own Clef call. When it
// says no resolution is needed, its decision is already the turn's routing
// decision, so the engine does not need a second Clef pass. When it does need
// resolution, Clairic extracts the facts; the engine still reuses this
// decision unless the facts contradict it, and only then routes again.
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
        // A routed tool that extracts its own arguments and never reads the
        // resolved facts does not need this pass: the window/reference it
        // would build is discarded, and the extraction state already carries
        // the prompt verbatim (the clock tools extract their own structured
        // minute and window/weekday/date fields alongside the datetime, so
        // the day is resolved in that same pass). Skipping removes one
        // sequential Clairic round trip from in front of the reply. A
        // context-dependent request still resolves: its arguments may come
        // from the previous turn. Tools with their own resolveArgs
        // (websearch, weather, get_agenda) read the facts directly and keep
        // the pass, as does the time tool, whose resolved place reroutes
        // referential questions away from the watch clock. A multi verdict
        // is rejected without the facts at all.
        var routedTool = decision.kind === 'tool' ? tools.find(decision.tool) : null;
        if (decision.kind === 'multi' ||
            (routedTool && routedTool.noSynthesis && !routedTool.resolveArgs &&
                !routedTool.ignoresResolvedPlace &&
                !decision.usesPrior && !signal.needsContext)) {
            log.info('resolver.clean', { prompt: prompt, tool: decision.tool });
            callback(null, { needed: false, needsContext: false, decision: decision });
            return;
        }
        function finish(values) {
            var result = build(prompt, messages, signal, values);
            // Keep the preflight decision so the engine can reuse it on this
            // turn (and fall back to it when the facts are inconsistent).
            result.decision = decision;
            log.info('resolver.result', result);
            callback(null, result);
        }
        facts(prompt, signal.needsContext ? context : '', function(factErr, values) {
            // A rate limit or a system-call miss here means the rest of the
            // turn will hit the same wall. Report it instead of routing into a
            // burst of calls that can only fail.
            if (factErr && (factErr.status === 429 || factErr.code === 'deadline')) {
                callback(factErr);
                return;
            }
            finish(values);
        });
    });
}

exports.resolve = resolveWithRouter;
// The unit-test setup stubs exports.resolve so a turn never reaches the
// network by accident. preflight is the same function under a name the stub
// does not replace, so the combined-call behaviour can still be tested.
exports.preflight = resolveWithRouter;
exports.facts = facts;
exports.build = build;
exports.queryBase = queryBase;
exports.overlaps = overlaps;
exports.selectContext = selectContext;
exports.transcript = transcript;
