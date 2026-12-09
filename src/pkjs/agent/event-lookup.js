/**
 * Event lookup on top of the normal web-search pipeline.
 *
 * A schedule is still a web page: Brave finds it, the shared page reader
 * fetches it, and the JSON-LD Event records say when the next game, concert or
 * show is. This module owns only the event-specific rules — pick the earliest
 * future record, name the other participant, and remember the event so a
 * follow-up can be answered without another search.
 */

var pageextract = require('./tools/pageextract');
var eventTime = require('./event-time');
var history = require('./history');
var log = require('./log');

// A watch turn has a 30-second budget and the snippet path still needs to run
// when no page publishes event data. Two speculative pages, five seconds each,
// is enough to catch an official schedule without spending the whole turn on a
// blocked page.
var MAX_PAGES = 2;
var PAGE_TIMEOUT_MS = 5000;
var MAX_LOOKUP_MS = 9000;

var NEXT_WORD = /\b(next|upcoming|tonight|today|tomorrow|this week|this weekend)\b/i;
var EVENT_NOUN = /\b(game|match|concert|show|gig|performance|festival|tour|race|fixture|playoff|playoffs|event|schedule|launch|premiere|opening)\b/i;
var EVENT_VERB = /\b(play|plays|playing|perform|performs|performing|tour|touring)\b/i;
var ASK_WORD = /\b(who|when|where|what time|which)\b/i;

function trim(value) {
    return String(value || '').replace(/^\s+|\s+$/g, '');
}

function sameName(a, b) {
    var left = trim(a).toLowerCase();
    var right = trim(b).toLowerCase();
    if (!left || !right) {
        return false;
    }
    return left === right || left.indexOf(right) !== -1 || right.indexOf(left) !== -1;
}

function subjectFor(args, ctx) {
    var facts = (ctx && ctx.resolvedFacts) || {};
    var reference = trim(facts.reference);
    var subject = trim(args && args.subject);
    if (!subject) {
        return reference;
    }
    // The extractor may return a short form ("Saints"). The resolver's full
    // reference ("New Orleans Saints") makes the search and the match better.
    if (reference && sameName(reference, subject)) {
        return reference;
    }
    return subject;
}

// Event mode is a policy hint, not a routing decision. It only changes how a
// web result is read: future-only, local time, and one structured-page pass.
function isEventPrompt(prompt, ctx) {
    var value = trim(prompt);
    if (!value) {
        return false;
    }
    if (NEXT_WORD.test(value) && (EVENT_NOUN.test(value) || EVENT_VERB.test(value))) {
        return true;
    }
    if (ASK_WORD.test(value) && EVENT_VERB.test(value)) {
        return true;
    }
    if (EVENT_NOUN.test(value) && EVENT_VERB.test(value) && NEXT_WORD.test(value)) {
        return true;
    }
    // "who do the Saints play next?" has no event noun; the verb plus "next"
    // is the event signal.
    return EVENT_VERB.test(value) && /\b(next|upcoming)\b/i.test(value);
}

// Brave does better with "Pearl Jam schedule" than with the whole dictated
// question. A one-word subject ("Saints", "Kings") is ambiguous, so keep the
// full request in that case and only append the schedule word.
function eventQuery(args, ctx) {
    var facts = (ctx && ctx.resolvedFacts) || {};
    var reference = trim(facts.reference);
    var subject = trim(args && args.subject);
    var query = trim(args && args.query) || trim(ctx && (ctx.resolvedPrompt || ctx.prompt));
    var base = reference || subject;
    if (!base || base.split(/\s+/).length < 2) {
        base = query || base;
    }
    if (!base) {
        return '';
    }
    if (/\bschedule\b/i.test(base)) {
        return base;
    }
    return base + ' schedule';
}

function participant(event, subject) {
    var names = (event.teams || []).concat(event.performers || []);
    for (var i = 0; i < names.length; i++) {
        if (!sameName(names[i], subject)) {
            return names[i];
        }
    }
    return '';
}

function firstFutureEvent(events, subject, now) {
    var best = null;
    var subjectName = trim(subject);
    for (var i = 0; i < (events || []).length; i++) {
        var event = events[i] || {};
        var when = typeof event.when === 'number' ? event.when : Date.parse(event.startDate);
        if (!isFinite(when) || when <= now) {
            continue;
        }
        if (!best || when < best.when) {
            best = {
                name: event.name || '',
                when: when,
                startDate: event.startDate || '',
                endDate: event.endDate || '',
                venue: event.venue || '',
                teams: event.teams || [],
                performers: event.performers || [],
                url: event.url || '',
                description: event.description || '',
                other: participant(event, subjectName)
            };
        }
    }
    return best;
}

function eventText(event, now) {
    if (!event || !isFinite(event.when)) {
        return '';
    }
    // Use the wearer's offset at the event instant, not today's offset. A
    // concert after a daylight-saving change should not shift by an hour.
    var offset = -new Date(event.when).getTimezoneOffset();
    var what = event.other || event.name || 'the event';
    var text = 'Next: ' + what + ', ' + eventTime.formatLocal(event.when, offset, false);
    if (event.venue) {
        text += ' at ' + event.venue;
    }
    return text + '.';
}

function pad(value) {
    return value < 10 ? '0' + value : '' + value;
}

function clockLabel(hours, minutes) {
    var suffix = hours >= 12 ? 'PM' : 'AM';
    var hour = hours % 12;
    if (!hour) {
        hour = 12;
    }
    return hour + ':' + pad(minutes) + ' ' + suffix;
}

function pageUrls(results, max) {
    var urls = [];
    for (var i = 0; i < (results || []).length && urls.length < (max || MAX_PAGES); i++) {
        var url = String((results[i] && results[i].url) || '');
        if (url.indexOf('http://') === 0 || url.indexOf('https://') === 0) {
            urls.push(url);
        }
    }
    return urls;
}

// Read the top search results with the same page reader web search uses. The
// reader supplies the byte cap, URL checks, cache and JSON-LD projection; this
// loop only chooses the first page that has a future event.
function lookup(results, subject, callback) {
    var urls = pageUrls(results);
    var index = 0;
    var started = Date.now();

    function next() {
        if (index >= urls.length || Date.now() - started >= MAX_LOOKUP_MS) {
            callback(null, null);
            return;
        }
        var url = urls[index++];
        pageextract.extract(url, function(err, page) {
            if (err || !page) {
                log.info('event.page.skip', {
                    url: url,
                    code: err && err.code ? err.code : 'page-empty'
                });
                next();
                return;
            }
            var event = firstFutureEvent(page.events || [], subject, Date.now());
            if (!event) {
                next();
                return;
            }
            callback(null, {
                event: event,
                sourceUrl: url,
                pageTitle: page.title || ''
            });
        }, { timeout: PAGE_TIMEOUT_MS });
    }

    next();
}

function remember(event, ctx, sourceUrl, subject) {
    if (!event || !isFinite(event.when)) {
        return;
    }
    if (ctx && typeof ctx.cancelled === 'function' && ctx.cancelled()) {
        return;
    }
    var facts = (ctx && ctx.resolvedFacts) || {};
    var reference = trim(subject) || trim(facts.reference) || event.name || '';
    var offset = -new Date(event.when).getTimezoneOffset();
    var local = eventTime.formatLocal(event.when, offset, false);
    var localDate = new Date(event.when + offset * 60000);
    var localTime = clockLabel(localDate.getUTCHours(), localDate.getUTCMinutes());
    var localIso = localDate.getUTCFullYear() + '-' +
        pad(localDate.getUTCMonth() + 1) + '-' + pad(localDate.getUTCDate());
    var description = eventText(event, new Date());
    var results = [{
        title: event.name || 'Event',
        description: [
            event.other,
            event.venue,
            local
        ].filter(function(value) { return !!value; }).join(' • ')
    }];
    history.setEventFact({
        reference: reference,
        topic: facts.topic || reference,
        question: (ctx && (ctx.resolvedPrompt || ctx.prompt)) || '',
        title: event.name || '',
        description: description,
        results: results,
        answer: event.other || event.name || '',
        time: '',
        zone: eventTime.offsetLabel(offset),
        date: new Date(event.when).toISOString().slice(0, 10),
        timestamp: event.when,
        local: local,
        sourceKind: 'jsonld',
        sourceUrl: sourceUrl || event.url || '',
        fetchedAt: Date.now()
    });
    history.setTimeFact({
        time: localTime,
        zone: eventTime.offsetLabel(offset),
        date: localIso,
        local: local
    });
    log.info('event.remembered', {
        reference: reference,
        title: event.name || '',
        when: new Date(event.when).toISOString(),
        sourceUrl: sourceUrl || event.url || ''
    });
}

exports.isEventPrompt = isEventPrompt;
exports.eventQuery = eventQuery;
exports.subjectFor = subjectFor;
exports.firstFutureEvent = firstFutureEvent;
exports.eventText = eventText;
exports.pageUrls = pageUrls;
exports.lookup = lookup;
exports.remember = remember;
exports.sameName = sameName;
exports.MAX_PAGES = MAX_PAGES;
