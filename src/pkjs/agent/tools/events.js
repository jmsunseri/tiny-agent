/**
 * Next-event lookup from structured schedule pages.
 *
 * Search snippets are the wrong place to answer "who do they play next?" or
 * "when is the next ...?": the answer is on the official schedule page, and a
 * snippet often stops before it. Many of those pages publish schema.org Event
 * data as JSON-LD, including the exact UTC start, the teams or performers, and
 * the venue. This tool reads that data and picks the earliest future event.
 *
 * The phone can only read pages that allow CORS. The NFL team sites do; some
 * other sites do not. When no page can be read, the tool fails and the engine
 * falls back to the snippet path, so a missing CORS header is not a dead end.
 */

var http = require('../http');
var log = require('../log');
var eventTime = require('../event-time');
var websearch = require('./websearch');
var replies = require('../replies');

// Two pages and eight seconds each keep the worst case inside the watch's
// 30-second turn budget even when the first page blocks CORS.
var MAX_PAGES = 2;
var PAGE_TIMEOUT_MS = 8000;
var MAX_PAGE_BYTES = 1500000;
var MAX_EVENTS = 100;

function sameName(a, b) {
    var left = String(a || '').toLowerCase();
    var right = String(b || '').toLowerCase();
    if (!left || !right) {
        return false;
    }
    return left === right || left.indexOf(right) !== -1 || right.indexOf(left) !== -1;
}

function subjectOf(args, ctx) {
    var subject = String(args.subject || '').replace(/^\s+|\s+$/g, '');
    var facts = ctx.resolvedFacts || {};
    var reference = String(facts.reference || '').replace(/^\s+|\s+$/g, '');
    if (!subject) {
        return reference;
    }
    // "Saints" is fine for matching but a weak search query. Prefer the full
    // resolved reference when the extractor returned a shorter form of it.
    if (reference && sameName(reference, subject)) {
        return reference;
    }
    return subject;
}

// Schema.org dates may carry a Z or an offset. The official NFL pages publish
// UTC without the trailing Z, so a zone-less value is treated as UTC. A page
// that means venue-local time should include an offset, which schema.org
// allows; that offset wins when present.
function eventDate(value) {
    if (!value) {
        return NaN;
    }
    var text = String(value).replace(/^\s+|\s+$/g, '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
        return Date.parse(text + 'T00:00:00Z');
    }
    if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(text)) {
        return Date.parse(text);
    }
    return Date.parse(text + 'Z');
}

function isEventType(type) {
    var text = Object.prototype.toString.call(type) === '[object Array]' ?
        type.join(' ') : String(type || '');
    return text.indexOf('Event') !== -1 || text.indexOf('Festival') !== -1;
}

function flatten(value, out) {
    if (Object.prototype.toString.call(value) === '[object Array]') {
        for (var i = 0; i < value.length; i++) {
            flatten(value[i], out);
        }
        return;
    }
    if (!value || typeof value !== 'object') {
        return;
    }
    out.push(value);
    if (Object.prototype.toString.call(value['@graph']) === '[object Array]') {
        flatten(value['@graph'], out);
    }
}

function teamNames(item) {
    var names = [];
    if (item.homeTeam && item.homeTeam.name) {
        names.push(String(item.homeTeam.name));
    }
    if (item.awayTeam && item.awayTeam.name) {
        names.push(String(item.awayTeam.name));
    }
    return names;
}

function collectEvents(html, subject, now) {
    var events = [];
    var saw = false;
    var pattern = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    var match;
    while ((match = pattern.exec(html)) !== null) {
        var data;
        try {
            data = JSON.parse(match[1]);
        } catch (error) {
            continue;
        }
        var items = [];
        flatten(data, items);
        for (var i = 0; i < items.length; i++) {
            var item = items[i];
            if (!isEventType(item['@type'])) {
                continue;
            }
            saw = true;
            var when = eventDate(item.startDate);
            if (isNaN(when) || when <= now) {
                continue;
            }
            var names = teamNames(item);
            var other = '';
            for (var j = 0; j < names.length; j++) {
                if (!sameName(names[j], subject)) {
                    other = names[j];
                    break;
                }
            }
            events.push({
                name: item.name ? String(item.name) : '',
                when: when,
                other: other,
                venue: item.location && item.location.name ? String(item.location.name) : '',
                url: item.url ? String(item.url) : ''
            });
            if (events.length >= MAX_EVENTS) {
                return { events: events, saw: saw };
            }
        }
    }
    return { events: events, saw: saw };
}

function eventText(event) {
    var offset = -(new Date()).getTimezoneOffset();
    var what = event.other || event.name || 'the event';
    var text = 'Next: ' + what + ', ' + eventTime.formatLocal(event.when, offset, false);
    if (event.venue) {
        text += ' at ' + event.venue;
    }
    return text + '.';
}

function firstEvent(events) {
    var best = null;
    for (var i = 0; i < events.length; i++) {
        if (!best || events[i].when < best.when) {
            best = events[i];
        }
    }
    return best;
}

function fetchPage(url, callback) {
    http.getText(url, { 'Accept': 'text/html' }, PAGE_TIMEOUT_MS, function(err, status, text) {
        if (err || status !== 200 || !text) {
            callback(null);
            return;
        }
        if (text.length > MAX_PAGE_BYTES) {
            log.warn('events.page.too-large', { url: url, bytes: text.length });
            callback(null);
            return;
        }
        callback(text);
    });
}

function pageUrls(results) {
    var urls = [];
    for (var i = 0; i < results.length && urls.length < MAX_PAGES; i++) {
        var url = String(results[i].url || '');
        if (url.indexOf('http://') === 0 || url.indexOf('https://') === 0) {
            urls.push(url);
        }
    }
    return urls;
}

function run(args, ctx, callback) {
    var subject = subjectOf(args, ctx);
    if (!subject) {
        callback({ ok: false, error: 'What event should I look up?' });
        return;
    }
    var query = subject + ' schedule';
    log.info('events.search', { subject: subject, query: query });
    websearch.braveSearch(query, function(err, results) {
        if (err) {
            log.warn('events.search.failed', err);
            callback({ ok: false, error: err.message || 'I could not search for a schedule.' });
            return;
        }
        var urls = pageUrls(results || []);
        if (!urls.length) {
            callback({ ok: false, error: 'I could not find a schedule page.' });
            return;
        }
        var sawEvents = false;

        function next(index) {
            if (index >= urls.length) {
                if (sawEvents) {
                    callback({
                        ok: true,
                        data: { event: null },
                        text: replies.noEvents()
                    });
                    return;
                }
                callback({ ok: false, error: 'I could not read a schedule page.' });
                return;
            }
            var url = urls[index];
            fetchPage(url, function(html) {
                if (!html) {
                    next(index + 1);
                    return;
                }
                var found = collectEvents(html, subject, Date.now());
                if (found.saw) {
                    sawEvents = true;
                }
                var event = firstEvent(found.events);
                if (!event) {
                    next(index + 1);
                    return;
                }
                log.info('events.result', {
                    subject: subject,
                    source: url,
                    name: event.name,
                    other: event.other,
                    when: new Date(event.when).toISOString(),
                    venue: event.venue
                });
                callback({
                    ok: true,
                    data: {
                        event: event,
                        source: url
                    },
                    text: eventText(event)
                });
            });
        }

        next(0);
    });
}

module.exports = {
    name: 'events',
    description: 'Find the next scheduled game, concert, show, conference, or other event for a team, artist, venue, or event.',
    criteria: 'The next scheduled game, concert, show, conference, or other event for a named team, artist, venue, or event, including the opponent or participant and when it happens.',
    fields: {
        subject: {
            type: 'text',
            question: 'Which team, artist, or event?',
            questions: [
                'Which team, artist, or event?',
                'Who or what should I look up?',
                'Which one? Team, artist, show.'
            ],
            instructions: 'The team, artist, venue, or event to look up. Use the name from the request, or the resolved reference in the state for a follow-up such as "who do they play next?".',
            acceptGrounded: true
        }
    },
    required: ['subject'],
    requiresKeys: ['BRAVE_API_KEY'],
    noSynthesis: true,
    // Only the router's fast path calls this. A chat round that retries a
    // failed page read is a loop with no exit.
    noChat: true,
    // The structured page may be missing CORS or event data. That is a reason
    // to use snippet search, not to end the turn. The engine keeps this
    // generic: a tool names its fallback and the pipeline reruns normally.
    onFailure: function() {
        return { tool: 'websearch' };
    },
    // The resolver already extracted the subject. Asking Clairic for it again
    // is a second model pass that can take tens of seconds and add nothing.
    resolveArgs: function(ctx) {
        if (ctx.resolvedFacts && ctx.resolvedFacts.reference) {
            return { args: { subject: ctx.resolvedFacts.reference } };
        }
        return null;
    },
    thought: function() {
        return replies.progress('Checking the schedule');
    },
    run: run
};

module.exports.events = module.exports;
module.exports.collectEvents = collectEvents;
module.exports.eventDate = eventDate;
module.exports.eventText = eventText;
module.exports.subjectOf = subjectOf;
module.exports.sameName = sameName;