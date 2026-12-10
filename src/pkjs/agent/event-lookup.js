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
var timeConvert = require('./time-convert');
var history = require('./history');
var log = require('./log');
var util = require('./util');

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

var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
var DATE_ROW = /(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*\s*[.,]?\s+)?(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?/gi;
var TIME_ROW = /(\d{1,2}):(\d{2})\s*(a\.?m\.?|p\.?m\.?)/i;
var ZONE_ROW = /\b(ET|EST|EDT|CT|CST|CDT|MT|MST|MDT|PT|PST|PDT|UTC|GMT|[+-]\d{2}:?\d{2})\b/i;
// US league sites publish their national schedule in Eastern time even when a
// localized header says otherwise. The printed zone on a row still wins.
var US_SPORTS_HOST = /(?:^|\.)(?:nba\.com|espn\.com|cbssports\.com|basketball-reference\.com|thescore\.com|sports\.yahoo\.com|si\.com|usatoday\.com)$/i;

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
                other: event.other || participant(event, subjectName),
                sourceKind: event.sourceKind || 'jsonld'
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



function monthIndex(name) {
    var short = String(name || '').toLowerCase().slice(0, 3);
    for (var i = 0; i < MONTHS.length; i++) {
        if (MONTHS[i].toLowerCase().slice(0, 3) === short) {
            return i;
        }
    }
    return -1;
}

// A schedule table rarely prints the year on every row. Pick the occurrence
// closest to now: October is last October, January is next January.
function closestYear(month, day, now) {
    var year = new Date(now).getFullYear();
    var best = year;
    var bestDistance = Infinity;
    for (var candidate = year - 1; candidate <= year + 1; candidate++) {
        var value = Date.UTC(candidate, month, day, 12);
        var distance = Math.abs(value - now);
        if (distance < bestDistance) {
            bestDistance = distance;
            best = candidate;
        }
    }
    return best;
}

function hostOf(url) {
    return String(url || '').replace(/^https?:\/\//i, '').split(/[\/?#]/)[0].toLowerCase();
}

function zoneForRow(afterTime, text, url) {
    var printed = afterTime.match(ZONE_ROW);
    if (printed) {
        return printed[1];
    }
    if (US_SPORTS_HOST.test(hostOf(url))) {
        return 'ET';
    }
    var header = String(text || '').match(
        /\b(?:all\s+)?times?\s+(?:are\s+)?(?:in\s+)?(ET|EST|EDT|CT|CST|CDT|MT|MST|MDT|PT|PST|PDT|UTC|GMT)\b/i
    );
    return header ? header[1] : '';
}

function opponentFrom(beforeTime, afterTime, subject) {
    var at = beforeTime.match(/@\s*([A-Z][A-Za-z.'-]*(?:\s+[A-Z][A-Za-z.'-]*)*)/);
    if (at) {
        return at[1].replace(/^\s+|\s+$/g, '');
    }
    var homeAway = afterTime.match(/\b(?:Away|Home)\s+([\s\S]{0,120})/i);
    if (!homeAway) {
        return '';
    }
    // CBS prints both teams and their records: "Away Pelicans (7-17) Nets
    // (7-15)". The parentheses separate the two teams.
    var parts = homeAway[1].split(/\([^)]*\)/).map(function(part) {
        return part.replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    }).filter(function(part) { return !!part; });
    if (parts.length > 1) {
        for (var i = 0; i < parts.length; i++) {
            var firstWords = parts[i].split(/\s+(?:TV|Radio|Watch|Buy|Tickets)\b/i)[0];
            var name = firstWords.replace(/^\s+|\s+$/g, '');
            if (name && !sameName(name, subject) && !/^(Away|Home)$/i.test(name)) {
                return name;
            }
        }
    }

    // NBA.com's row is "Away Brooklyn Nets Barclays Center" with no record
    // parentheses. Keep the city and team, but not the venue.
    var words = homeAway[1].replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ')
        .replace(/^\s+|\s+$/g, '').split(' ');
    if (!words.length) {
        return '';
    }
    var team = words[0];
    if (words[1] && !/^(Arena|Center|Stadium|Field|Garden|Pavilion|Coliseum|Park)$/i.test(words[1])) {
        team += ' ' + words[1];
    }
    return sameName(team, subject) ? '' : team;
}

// Many league schedule pages publish no schema.org Event objects at all. Their
// visible table still has the answer: a date and a clock time per row, usually
// with an explicit zone on CBS and Eastern time implied on ESPN/NBA. Read that
// table deterministically so "next" does not depend on whichever snippet the
// homepage happened to expose.
function scheduleEvents(text, url, subject, now) {
    var value = String(text || '');
    var markers = [];
    var match;
    DATE_ROW.lastIndex = 0;
    while ((match = DATE_ROW.exec(value)) !== null) {
        markers.push({
            index: match.index,
            end: DATE_ROW.lastIndex,
            month: monthIndex(match[1]),
            day: Number(match[2]),
            year: match[3] ? Number(match[3]) : 0
        });
        if (markers.length >= 100) {
            break;
        }
    }

    var events = [];
    var seen = {};
    for (var i = 0; i < markers.length; i++) {
        var marker = markers[i];
        if (marker.month < 0 || !marker.day) {
            continue;
        }
        var next = markers[i + 1] ? markers[i + 1].index : Math.min(value.length, marker.end + 180);
        var segment = value.substring(marker.end, next);
        var time = TIME_ROW.exec(segment);
        if (!time) {
            continue;
        }
        var afterTime = segment.substring(time.index + time[0].length);
        var zone = zoneForRow(afterTime, value, url);
        if (!zone) {
            continue;
        }
        var year = marker.year || closestYear(marker.month, marker.day, now);
        var date = year + '-' + util.pad(marker.month + 1) + '-' + util.pad(marker.day);
        var suffix = time[3].toLowerCase().replace(/\./g, '');
        var clock = time[1] + ':' + time[2] + ' ' + suffix.toUpperCase();
        var converted = timeConvert.convert({
            time: clock,
            from: zone,
            to: 'UTC',
            date: date
        });
        if (!converted.ok || !(converted.timestamp > now)) {
            continue;
        }
        var key = converted.timestamp + '\n' + date;
        if (seen[key]) {
            continue;
        }
        seen[key] = true;
        var beforeTime = segment.substring(0, time.index);
        var other = opponentFrom(beforeTime, afterTime, subject);
        events.push({
            name: other || 'the event',
            startDate: date,
            when: converted.timestamp,
            venue: '',
            teams: [],
            performers: [],
            url: url,
            description: (beforeTime + ' ' + time[0] + ' ' + afterTime).replace(/\s+/g, ' ').slice(0, 240),
            other: other,
            sourceKind: 'text'
        });
    }
    return events;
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
// reader supplies the byte cap, URL checks, cache and JSON-LD projection.
// The pages are independent, so they are fetched in parallel, each bounded
// by the remaining lookup budget, and the earliest future event wins (ties
// keep URL order, matching firstFutureEvent).
function lookup(results, subject, callback) {
    var urls = pageUrls(results);
    if (!urls.length) {
        callback(null, null);
        return;
    }
    var started = Date.now();
    var foundByIndex = [];
    var remaining = urls.length;

    function finish() {
        var best = null;
        for (var i = 0; i < foundByIndex.length; i++) {
            var found = foundByIndex[i];
            if (found && (!best || found.event.when < best.event.when)) {
                best = found;
            }
        }
        callback(null, best);
    }

    for (var start = 0; start < urls.length; start++) {
        (function(position) {
            var url = urls[position];
            var budget = MAX_LOOKUP_MS - (Date.now() - started);
            var timeout = Math.max(1, Math.min(PAGE_TIMEOUT_MS, budget));
            var settledOne = false;
            pageextract.extract(url, function(err, page) {
                if (settledOne) {
                    return;
                }
                settledOne = true;
                if (err || !page) {
                    log.info('event.page.skip', {
                        url: url,
                        code: err && err.code ? err.code : 'page-empty'
                    });
                } else {
                    var candidates = (page.events || []).concat(
                        scheduleEvents(page.text || '', url, subject, Date.now())
                    );
                    var event = firstFutureEvent(candidates, subject, Date.now());
                    if (event) {
                        foundByIndex[position] = {
                            event: event,
                            sourceUrl: url,
                            pageTitle: page.title || ''
                        };
                    }
                }
                remaining--;
                if (!remaining) {
                    finish();
                }
            }, { timeout: timeout });
        })(start);
    }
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
    var localTime = util.clockLabel(localDate.getUTCHours(), localDate.getUTCMinutes());
    var localIso = localDate.getUTCFullYear() + '-' +
        util.pad(localDate.getUTCMonth() + 1) + '-' + util.pad(localDate.getUTCDate());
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
        sourceKind: event.sourceKind || 'jsonld',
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
exports.scheduleEvents = scheduleEvents;
exports.eventText = eventText;
exports.lookup = lookup;
exports.remember = remember;
