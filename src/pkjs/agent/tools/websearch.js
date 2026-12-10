/**
 * Web search. Brave is used when the user has configured an API key; the free
 * Wikipedia search is the fallback. Results always go through the synthesis
 * LLM: raw JSON snippets are not useful on a watch screen.
 */

var http = require('../http');
var settings = require('../settings');
var log = require('../log');
var webResult = require('../web-result');
var eventLookup = require('../event-lookup');
var wikipedia = require('./wikipedia');
var text = require('../text');
var util = require('../util');
var cache = require('../cache');

var MAX_RESULTS = 10;
// Brave's extra snippets are only returned on its AI plans. Keep asking for
// them when they are available, but do not depend on them: on the free plan
// the description is the only evidence we get.
var MAX_EXTRA_SNIPPETS = 3;
var MAX_RESULT_TEXT = 600;
// A page read for evidence gets one result, so it can afford the whole
// readable projection. Snippets still use the tighter synthesis budget.
var MAX_PAGE_TEXT = 6000;

function plainText(value) {
    return text.clean(value);
}

// Flatten the description and Brave's extra snippets into the single text
// block the synthesis model sees. Capping keeps one verbose result from
// crowding the other four out of the prompt.
function resultText(raw, limit) {
    raw = raw || {};
    var max = limit || MAX_RESULT_TEXT;
    var parts = [];
    var description = plainText(raw.description);
    if (description) {
        parts.push(description);
    }
    var extras = raw.extra_snippets;
    if (Object.prototype.toString.call(extras) === '[object Array]') {
        for (var i = 0; i < extras.length && i < MAX_EXTRA_SNIPPETS; i++) {
            var extra = plainText(extras[i]);
            if (extra && parts.indexOf(extra) === -1) {
                parts.push(extra);
            }
        }
    }
    var text = parts.join(' ');
    if (text.length > max) {
        text = text.substring(0, max - 3) + '...';
    }
    return text;
}

function queryFor(args, ctx) {
    var query = String(args.query || '').replace(/^\s+|\s+$/g, '');
    // A keyword-only extraction loses the qualifiers that make a search
    // useful ("Taiwan dollar" instead of the actual conversion question).
    if (!query || query.split(/\s+/).length < 3) {
        query = String(ctx.prompt || query).replace(/^\s+|\s+$/g, '');
    }
    return query;
}

// Brave's plan may allow bursts, so calls are not serialized. A 429 is still
// handled: the turn falls back to Wikipedia and a 60 s cooldown avoids
// hammering the same limit.
var BRAVE_COOLDOWN_MS = 60 * 1000;
var braveCooldownUntil = 0;

function resetBraveCooldown() {
    braveCooldownUntil = 0;
}

// Short result caches: a repeat question within a few minutes ("what about
// tomorrow?", the same lookup after a failed synthesis) should not pay a
// second provider round-trip. Brave gets five minutes because news moves;
// Wikipedia extracts get ten. Failures are never cached. Keys are the
// normalized query text, so only an identical repeat hits.
var BRAVE_CACHE_KEY = 'ta.brave';
var BRAVE_CACHE_TTL_MS = 5 * 60 * 1000;
var WIKIPEDIA_CACHE_KEY = 'ta.wikipedia';
var WIKIPEDIA_CACHE_TTL_MS = 10 * 60 * 1000;
var SEARCH_MAX_CACHE_ENTRIES = 8;

function searchCacheKey(value) {
    return util.normalized(value).toLowerCase();
}

function readSearchCache(storeKey, ttlMs, key) {
    var entries = cache.readEntries(storeKey);
    var entry = entries[key];
    if (!entry || typeof entry.at !== 'number' || !entry.results) {
        return null;
    }
    if (Date.now() - entry.at > ttlMs) {
        delete entries[key];
        cache.writeEntries(storeKey, entries);
        return null;
    }
    return entry.results;
}

function writeSearchCache(storeKey, key, results) {
    var entries = cache.readEntries(storeKey);
    entries[key] = { at: Date.now(), results: results };
    cache.evictOldest(entries, SEARCH_MAX_CACHE_ENTRIES);
    cache.writeEntries(storeKey, entries);
}

// Wikipedia's index works better with keywords than with a dictated question.
// Build them from the plan when the same extraction supplied a subject and a
// property; otherwise keep the normal query.
function wikipediaQuery(args, ctx) {
    var subject = String(args && args.subject || '').replace(/^\s+|\s+$/g, '');
    var property = String(args && args.property || '').replace(/^\s+|\s+$/g, '');
    var against = String(args && args.against || '').replace(/^\s+|\s+$/g, '');
    if (against && against.toLowerCase() === subject.toLowerCase()) {
        against = '';
    }
    if (subject && (property || against)) {
        var parts = [subject];
        if (property) {
            parts.push(property);
        }
        if (against) {
            parts.push(against);
        }
        return parts.join(' ');
    }
    return queryFor(args, ctx);
}

function braveSearch(query, callback) {
    var cacheKey = searchCacheKey(query);
    var cachedResults = readSearchCache(BRAVE_CACHE_KEY, BRAVE_CACHE_TTL_MS, cacheKey);
    if (cachedResults) {
        callback(null, cachedResults);
        return;
    }
    var key = settings.getBraveKey();
    var url = 'https://api.search.brave.com/res/v1/web/search?q=' +
        encodeURIComponent(query) + '&count=10&text_decorations=false&result_filter=web&extra_snippets=true';
    if (braveCooldownUntil > Date.now()) {
        callback({
            code: 'brave-cooldown',
            status: 429,
            message: 'Brave is cooling down after a rate limit.'
        });
        return;
    }
    http.getJson(url, {
        'Accept': 'application/json',
        'X-Subscription-Token': key
    }, 20000, function(err, status, text, json) {
        if (err) {
            callback(err);
            return;
        }
        if (status === 401 || status === 403) {
            callback({ code: 'brave-auth', status: status, message: 'Brave rejected the API key.' });
            return;
        }
        if (status === 429) {
            braveCooldownUntil = Date.now() + BRAVE_COOLDOWN_MS;
            callback({ code: 'brave-rate', status: 429, message: 'Brave is rate limited.' });
            return;
        }
        if (status !== 200 || !json) {
            callback({
                code: 'brave-http',
                status: status,
                message: 'Brave search failed (HTTP ' + status + ').'
            });
            return;
        }
        var raw = (json.web && json.web.results) || [];
        var results = [];
        for (var i = 0; i < raw.length && i < MAX_RESULTS; i++) {
            var extras = [];
            var incoming = raw[i].extra_snippets;
            if (Object.prototype.toString.call(incoming) === '[object Array]') {
                for (var j = 0; j < incoming.length && j < MAX_EXTRA_SNIPPETS; j++) {
                    var extra = plainText(incoming[j]);
                    if (extra) {
                        extras.push(extra);
                    }
                }
            }
            results.push({
                title: raw[i].title || '',
                url: raw[i].url || '',
                description: plainText(raw[i].description || ''),
                extra_snippets: extras
            });
        }
        if (!results.length) {
            callback({ code: 'brave-empty', message: 'Brave found no web results.' });
            return;
        }
        writeSearchCache(BRAVE_CACHE_KEY, cacheKey, results);
        callback(null, results);
    });
}

function firstResultText(source, results) {
    var first = results[0] || {};
    var prefix = source === 'wikipedia' ? 'Wikipedia: ' : 'Top result: ';
    return prefix + first.title + '. ' + resultText(first);
}

function wikipediaQueries(args, ctx) {
    var subject = String(args && args.subject || '').replace(/^\s+|\s+$/g, '');
    var against = String(args && args.against || '').replace(/^\s+|\s+$/g, '');
    if (against && against.toLowerCase() === subject.toLowerCase()) {
        against = '';
    }
    if (subject && against) {
        // One page per side. A combined query often returns the team or an
        // unrelated event instead of the two player articles.
        return [subject, against];
    }
    return [wikipediaQuery(args, ctx)];
}

function wikipediaSearch(args, ctx, callback) {
    var queries = wikipediaQueries(args, ctx);
    var results = [];
    var failures = [];
    var perQuery = queries.length > 1 ? 1 : 2;
    var useSubject = queries.length > 1 ||
        !!(args && args.subject && queries[0] === args.subject);
    var fetcher = useSubject ? wikipedia.subjectSearch : wikipedia.search;
    var wikiCacheKey = (useSubject ? 'subject:' : 'search:') +
        queries.map(searchCacheKey).join('|');

    // Comparison subjects are independent, so fetch them in parallel (the
    // readAll pattern in smart-home.js) and assemble in query order: subject
    // first, per-query cap, title dedup and the two-result cap all match the
    // old serial loop. Within one subject opensearch still resolves the
    // title before the page fetch, which is a real dependency.
    var byQuery = [];
    var errorsByQuery = [];
    var remaining = queries.length;

    function finish() {
        if (results.length) {
            writeSearchCache(WIKIPEDIA_CACHE_KEY, wikiCacheKey, results);
            log.info('websearch.result', {
                query: queries.join(' | '),
                source: 'wikipedia',
                count: results.length
            });
            callback({
                ok: true,
                data: {
                    query: queries.join(' | '),
                    source: 'wikipedia',
                    results: results
                },
                text: firstResultText('wikipedia', results)
            });
            return;
        }
        log.warn('websearch.wikipedia.failed', failures);
        var empty = failures.length && failures.every(function(item) {
            return !item || item.code === 'wikipedia-empty';
        });
        callback({
            ok: false,
            error: empty ?
                'I searched Wikipedia but nothing came up. Add a Brave Search API key in settings for better results.' :
                'I couldn\'t reach Wikipedia. Add a Brave Search API key in settings for better results.'
        });
    }

    function assemble() {
        for (var q = 0; q < queries.length; q++) {
            if (errorsByQuery[q]) {
                failures.push(errorsByQuery[q]);
            }
        }
        for (var s = 0; s < queries.length; s++) {
            var list = byQuery[s] || [];
            var added = 0;
            for (var i = 0; i < list.length && added < perQuery && results.length < 2; i++) {
                var item = list[i];
                var seen = false;
                for (var j = 0; j < results.length; j++) {
                    if (results[j].title === item.title) {
                        seen = true;
                        break;
                    }
                }
                if (!seen) {
                    results.push(item);
                    added++;
                }
            }
        }
        finish();
    }

    var cachedWiki = readSearchCache(WIKIPEDIA_CACHE_KEY, WIKIPEDIA_CACHE_TTL_MS, wikiCacheKey);
    if (cachedWiki) {
        for (var hit = 0; hit < cachedWiki.length; hit++) {
            results.push(cachedWiki[hit]);
        }
        finish();
        return;
    }

    if (!remaining) {
        assemble();
        return;
    }
    for (var start = 0; start < queries.length; start++) {
        (function(position) {
            var settledOne = false;
            fetcher(queries[position], function(err, data) {
                if (settledOne) {
                    return;
                }
                settledOne = true;
                if (err) {
                    errorsByQuery[position] = err;
                } else if (data && data.results) {
                    byQuery[position] = data.results;
                }
                remaining--;
                if (!remaining) {
                    assemble();
                }
            });
        })(start);
    }
}

function eventMode(args, ctx) {
    var prompt = ctx && (ctx.resolvedPrompt || ctx.prompt);
    return eventLookup.isEventPrompt(prompt, ctx) ||
        eventLookup.isEventPrompt(args && args.query, ctx);
}

function eventResult(query, found) {
    return {
        ok: true,
        authoritative: true,
        data: {
            query: query,
            source: 'event',
            sourceUrl: found.sourceUrl,
            event: found.event,
            results: [{
                title: found.event.name || found.pageTitle || 'Event',
                description: eventLookup.eventText(found.event),
                url: found.sourceUrl
            }]
        },
        text: eventLookup.eventText(found.event)
    };
}

function run(args, ctx, callback) {
    var query = queryFor(args, ctx);
    if (!query) {
        callback({ ok: false, error: 'What should I search for?' });
        return;
    }
    // Event mode is a property of this search, not of the whole turn: it
    // travels on the result (data.eventMode) for the web flow and synthesis
    // to read, instead of being written onto the shared turn ctx.
    var isEventMode = eventMode(args, ctx);
    var searchQuery = isEventMode ?
        (eventLookup.eventQuery(args, ctx) || query) : query;

    function wikipediaResult(result) {
        if (result && result.ok && result.data && isEventMode) {
            result.data.eventMode = true;
        }
        callback(result);
    }

    // Wikipedia is the free search option when no Brave key is present. With a
    // key, Brave is normally the sole provider: a rejected key or an empty
    // result is reported as such rather than quietly answered from Wikipedia.
    // A 429 is the exception: the turn falls back to Wikipedia so a rate limit
    // or an exhausted quota does not end the loop.
    if (!settings.getBraveKey()) {
        wikipediaSearch(args, ctx, wikipediaResult);
        return;
    }

    braveSearch(searchQuery, function(err, results) {
        if (err) {
            log.warn('websearch.brave.failed', err);
            if (err.status === 429) {
                log.info('websearch.brave.fallback', { code: err.code || 'brave-rate' });
                wikipediaSearch(args, ctx, wikipediaResult);
                return;
            }
            callback({ ok: false, error: err.message || 'Web search failed.' });
            return;
        }

        function deliver(event) {
            if (event) {
                callback(event);
                return;
            }
            // The controller already chooses the one result that answers the
            // question, and it sees the question while this ranker did not.
            // Running both doubled the Cloudflare calls per search and was the
            // call that tipped a burst of questions into a 429. Keep all
            // candidates for the controller; only the focused result reaches
            // synthesis.
            log.info('websearch.result', {
                query: query,
                searchQuery: searchQuery,
                source: 'brave',
                candidates: results.length,
                count: results.length,
                eventMode: isEventMode
            });
            var delivered = {
                query: query, searchQuery: searchQuery, source: 'brave', results: results
            };
            if (isEventMode) {
                delivered.eventMode = true;
            }
            callback({
                ok: true,
                data: delivered,
                text: firstResultText('brave', results)
            });
        }

        if (!isEventMode) {
            deliver(null);
            return;
        }

        // Event questions are different from fact questions: a schedule page
        // with JSON-LD is evidence, not a candidate. Read the top pages before
        // handing snippets to the controller, and answer directly when a future
        // event is found.
        var subject = eventLookup.subjectFor(args, ctx);
        eventLookup.lookup(results, subject, function(lookupErr, found) {
            if (lookupErr || !found) {
                deliver(null);
                return;
            }
            eventLookup.remember(found.event, ctx, found.sourceUrl, subject);
            log.info('event.result', {
                subject: subject,
                source: found.sourceUrl,
                name: found.event.name,
                other: found.event.other,
                when: new Date(found.event.when).toISOString(),
                venue: found.event.venue
            });
            deliver(eventResult(query, found));
        });
    });
}

exports.websearch = {
    name: 'websearch',
    description: 'Search the web for current facts, news, or anything that needs an up-to-date source. Also finds the next scheduled game, concert, show, conference, or other event. Uses Brave when an API key is configured, otherwise free Wikipedia search.',
    criteria: 'Look something up on the web, current events, facts that need a source, or anything not covered by another tool. Also the next scheduled game, concert, show, conference, or other event for a named team, artist, venue, or event, including the opponent or participant and when it happens.',
    fields: {
        query: {
            type: 'text',
            question: 'What should I search for?',
            questions: [
                'What should I search for?',
                'Search for what?',
                'What should I look up?'
            ],
            instructions: 'A complete web search query that preserves every important term and qualifier from the request, including names, numbers, currencies, dates, and locations. Do not shorten the request to a keyword or drop words that change the question. For exchange-rate questions, include both currencies and the words "exchange rate".',
            acceptGrounded: true
        },
        // The same extraction call that builds the query also supplies the
        // plan's subject and property. This gives a clean web turn a fact plan
        // without a second model call.
        subject: {
            type: 'text',
            instructions: 'The main person, thing, or event the question is about, using the user\'s words. Do not use a number, date, clock time, or location. Leave empty when the question names no subject.',
            acceptGrounded: true
        },
        property: {
            type: 'text',
            instructions: 'The property or relation the question asks about, using a word from the request, for example population, height, price, release date, or status. Do not repeat the subject. Leave empty when there is no property.',
            acceptGrounded: true
        },
        against: {
            type: 'text',
            instructions: 'Only for a comparison: the other person, thing, or value the question compares the subject with. Do not repeat the subject. For example, for "Who is taller Trey Murphy or Zion Williamson?" use Zion Williamson. Leave empty when this is not a comparison.',
            acceptGrounded: true
        }
    },
    required: ['query'],
    requiresKeys: [],
    alwaysSynthesis: true,
    // A watch answer needs the snippet and the title that identifies it. The
    // query is already in the prompt and a URL cannot be followed from the
    // wrist, so both are dropped before synthesis. Measured: ~20% fewer prompt
    // tokens with no change in answer correctness across four models.
    synthesisData: function(result) {
        var data = result.data || {};
        if (data.event) {
            return {
                results: [{
                    title: data.event.name || 'Event',
                    description: eventLookup.eventText(data.event)
                }]
            };
        }
        var raw = data.results || [];
        var limit = data.source === 'page' || data.source === 'wikipedia' ?
            MAX_PAGE_TEXT : MAX_RESULT_TEXT;
        var results = [];
        for (var i = 0; i < raw.length; i++) {
            results.push({
                title: raw[i].title || '',
                description: resultText(raw[i], limit)
            });
        }
        var payload = { results: results };
        if (data.evidence && data.evidence.length) {
            payload.evidence = data.evidence;
        }
        return payload;
    },
    synthesisNote: function(result) {
        var source = result && result.data && result.data.source;
        if (result && result.data && result.data.eventMode) {
            return 'This is an upcoming event. Answer with the event or opponent and the time in the user\'s local time. Do not give the source timezone instead of the local time, and do not use an event that has already happened.';
        }
        if (source === 'wikipedia') {
            return 'If the article text does not answer the question, reply exactly: "I searched Wikipedia but nothing came up." Do not guess.';
        }
        if (result && result.data && result.data.evidence && result.data.evidence.length) {
            return 'The result includes an evidence list restating the values for each side. Use it to compare those values; do not invent a value that is not in the result. If no result gives the requested value, say you could not find an answer instead of guessing.';
        }
        return 'If a result contains the answer, lead with it. If the question asks for a time and the result gives a timezone, call the convert_time tool; do not calculate it yourself. If no result gives the requested value, say you could not find an answer instead of guessing.';
    },
    formatResult: function(result) {
        return { text: result.text || 'I found some results, but could not summarise them.' };
    },
    // Web results need their own answer flow. The engine hands the tool the
    // pipeline operations it needs instead of branching on the tool name.
    resultFlow: webResult.handle,
    resolveArgs: webResult.resolveArgs,
    onExtractIssue: webResult.onExtractIssue,
    onArgsResolved: function(args, ctx) {
        webResult.upgradePlanFromExtraction(ctx, args);
    },
    run: run
};

exports.queryFor = queryFor;
exports.eventMode = eventMode;
exports.wikipediaQuery = wikipediaQuery;
exports.wikipediaQueries = wikipediaQueries;
exports.resetBraveCooldown = resetBraveCooldown;