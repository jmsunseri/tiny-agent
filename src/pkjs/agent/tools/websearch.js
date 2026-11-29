/**
 * Web search. Brave is used when the user has configured an API key; the free
 * Wikipedia search is the fallback. Results always go through the synthesis
 * LLM: raw JSON snippets are not useful on a watch screen.
 */

var http = require('../http');
var settings = require('../settings');
var cloudflare = require('../cloudflare');
var log = require('../log');
var wikipedia = require('./wikipedia');

var MAX_RESULTS = 10;
// Clef ranks all snippets from both date queries. Keep ten for synthesis:
// the specific "how to watch" page can rank below several generic schedule
// pages, and dropping it would lose the only explicit game time.
var MAX_SYNTHESIS_RESULTS = 10;
// Brave's extra snippets are only returned on its AI plans. Keep asking for
// them when they are available, but do not depend on them: on the free plan
// the description is the only evidence we get.
var MAX_EXTRA_SNIPPETS = 3;
var MAX_RESULT_TEXT = 600;

var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
var RELATIVE_TIME = /\b(?:today|tonight|tomorrow|yesterday|this (?:morning|afternoon|evening|week|weekend)|next (?:week|weekend)|right now|currently)\b/i;
var TIME_INTENT = /\b(?:what time|when (?:is|does|do|are)|kickoff|start time|game time|schedule)\b/i;
var EXPLICIT_DATE = /\b(?:19|20)\d{2}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i;

function dateLabel(date) {
    return MONTHS[date.getMonth()] + ' ' + date.getDate() + ' ' + date.getFullYear();
}

function utcDateLabel(date) {
    return MONTHS[date.getUTCMonth()] + ' ' + date.getUTCDate() + ' ' + date.getUTCFullYear();
}

// "today" is resolved by the search engine against its own clock, which can
// be a day away from the user's. Anchor relative-time queries to the date the
// user actually means so schedules and event times appear in the snippets.
function relativeDate(query, now) {
    var date = new Date((now || new Date()).getTime());
    if (/\btomorrow\b/i.test(query)) {
        date.setDate(date.getDate() + 1);
    } else if (/\byesterday\b/i.test(query)) {
        date.setDate(date.getDate() - 1);
    }
    return date;
}

function plainText(value) {
    return String(value || '')
        .replace(/<[^>]*>/g, '')
        .replace(/\s+/g, ' ')
        .replace(/^\s+|\s+$/g, '');
}

// Flatten the description and Brave's extra snippets into the single text
// block the synthesis model sees. Capping keeps one verbose result from
// crowding the other four out of the prompt.
function resultText(raw) {
    raw = raw || {};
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
    if (text.length > MAX_RESULT_TEXT) {
        text = text.substring(0, MAX_RESULT_TEXT - 3) + '...';
    }
    return text;
}

function queryFor(args, ctx) {
    var query = String(args.query || '').replace(/^\s+|\s+$/g, '');
    var prompt = String(ctx.prompt || '').replace(/^\s+|\s+$/g, '');
    // A keyword-only extraction loses the qualifiers that make a search
    // useful ("Taiwan dollar" instead of the actual conversion question).
    if (!query || query.split(/\s+/).length < 3) {
        query = String(prompt || query).replace(/^\s+|\s+$/g, '');
    }
    // A follow-up like "what time is that game?" is extracted as just the
    // subject ("New Orleans Pelicans"). Put the time intent back before
    // anchoring the date.
    if (TIME_INTENT.test(prompt) && !TIME_INTENT.test(query) &&
        !EXPLICIT_DATE.test(query) && query.split(/\s+/).length <= 4) {
        query += ' time';
    }
    if (RELATIVE_TIME.test(query) && !EXPLICIT_DATE.test(query)) {
        query += ' ' + dateLabel(relativeDate(query));
    }
    if (TIME_INTENT.test(prompt) && !RELATIVE_TIME.test(query) && !EXPLICIT_DATE.test(query)) {
        query += ' ' + dateLabel(new Date());
    }
    return query;
}

var ALTERNATE_SEARCH_DELAY = 1200;

// Near midnight the user's local date and the UTC date differ. Search both as
// ordinary single-date queries and merge the results; a US game that is
// "today" in UTC can already be "tomorrow" in Asia, and vice versa.
function queryVariants(args, ctx) {
    var query = queryFor(args, ctx);
    var variants = [query];
    if (EXPLICIT_DATE.test(String(args.query || ''))) {
        return variants;
    }
    var target = relativeDate(query);
    var local = dateLabel(target);
    var utc = utcDateLabel(target);
    if (local !== utc && query.indexOf(local) !== -1) {
        var prompt = String(ctx.prompt || '');
        var alternate = prompt && prompt.split(/\s+/).length > 4 &&
            !/\b(?:that|this|it|those|these|same)\b/i.test(prompt) ?
            prompt + ' ' + utc :
            query.replace(local, utc);
        variants.push(alternate);
    }
    return variants;
}

function mergeResults(first, second) {
    var all = first.concat(second || []);
    var out = [];
    var seen = {};
    for (var i = 0; i < all.length; i++) {
        var key = all[i].url || all[i].title;
        if (seen[key]) {
            continue;
        }
        seen[key] = true;
        out.push(all[i]);
    }
    return out;
}

function searchQueries(queries, callback) {
    braveSearch(queries[0], function(err, first) {
        if (err) {
            callback(err);
            return;
        }
        if (queries.length < 2) {
            callback(null, { results: first, alternate: [] });
            return;
        }
        setTimeout(function() {
            braveSearch(queries[1], function(secondErr, second) {
                if (secondErr) {
                    log.warn('websearch.alternate.failed', secondErr);
                    callback(null, { results: first, alternate: [] });
                    return;
                }
                var alternate = second.slice(0, 3);
                var alternateDate = utcDateLabel(relativeDate(queries[1]));
                for (var i = 0; i < alternate.length; i++) {
                    alternate[i]._alternateDate = alternateDate;
                }
                callback(null, {
                    results: mergeResults(first, second),
                    alternate: alternate
                });
            });
        }, ALTERNATE_SEARCH_DELAY);
    });
}

function braveSearch(query, callback) {
    var key = settings.getBraveKey();
    var url = 'https://api.search.brave.com/res/v1/web/search?q=' +
        encodeURIComponent(query) + '&count=10&text_decorations=false&result_filter=web&extra_snippets=true';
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
        callback(null, results);
    });
}

function snippetCriteria(results) {
    var criteria = {};
    for (var i = 0; i < results.length; i++) {
        var label = (results[i].title || '') + '. ' + resultText(results[i]);
        if (label.length > 400) {
            label = label.substring(0, 400);
        }
        criteria['r' + (i + 1)] = label;
    }
    return criteria;
}

function rankResults(query, results, callback) {
    if (results.length <= MAX_SYNTHESIS_RESULTS) {
        callback(results);
        return;
    }
    var questions = {
        snippet: {
            type: 'choice',
            instructions: 'Which search result is most likely to contain the exact answer to the question? Choose the snippet that contains the answer, not just a page about the topic.',
            criteria: snippetCriteria(results)
        }
    };
    cloudflare.clef(query, questions, function(err, result) {
        if (err) {
            log.warn('websearch.rank.failed', err);
            callback(results);
            return;
        }
        var answer = result.answers && result.answers.snippet;
        var probabilities = (answer && answer.probabilities) || {};
        var ranked = [];
        var any = false;
        for (var i = 0; i < results.length; i++) {
            var key = 'r' + (i + 1);
            var probability = typeof probabilities[key] === 'number' ? probabilities[key] : 0;
            if (probability > 0) {
                any = true;
            }
            ranked.push({ index: i, probability: probability });
        }
        if (!any) {
            callback(results);
            return;
        }
        ranked.sort(function(a, b) {
            return b.probability - a.probability;
        });
        var picked = [];
        var picks = [];
        for (var j = 0; j < ranked.length && j < MAX_SYNTHESIS_RESULTS; j++) {
            picked.push(results[ranked[j].index]);
            picks.push({ index: ranked[j].index, probability: ranked[j].probability });
        }
        log.info('websearch.rank', { query: query, picks: picks });
        callback(picked);
    });
}

function firstResultText(source, results) {
    var first = results[0] || {};
    var prefix = source === 'wikipedia' ? 'Wikipedia: ' : 'Top result: ';
    return prefix + first.title + '. ' + resultText(first);
}

function wikipediaSearch(query, callback) {
    wikipedia.search(query, function(err, data) {
        if (!err && data && data.results && data.results.length) {
            var results = data.results;
            log.info('websearch.result', {
                query: query,
                source: 'wikipedia',
                count: results.length
            });
            callback({
                ok: true,
                data: { query: query, source: 'wikipedia', results: results },
                text: firstResultText('wikipedia', results)
            });
            return;
        }

        log.warn('websearch.wikipedia.failed', err || { code: 'wikipedia-empty' });
        var empty = !err || err.code === 'wikipedia-empty';
        callback({
            ok: false,
            error: empty ?
                'I searched Wikipedia but nothing came up. Add a Brave Search API key in settings for better results.' :
                'I couldn\'t reach Wikipedia. Add a Brave Search API key in settings for better results.'
        });
    });
}

function run(args, ctx, callback) {
    var queries = queryVariants(args, ctx);
    var query = queries[0];
    if (!query) {
        callback({ ok: false, error: 'What should I search for?' });
        return;
    }

    // Wikipedia is the free search option only when no Brave key is present.
    // With a key, Brave is the sole provider: a failed or empty Brave search
    // is reported as such rather than quietly answered from Wikipedia.
    if (!settings.getBraveKey()) {
        wikipediaSearch(query, callback);
        return;
    }

    searchQueries(queries, function(err, found) {
        if (err) {
            log.warn('websearch.brave.failed', err);
            callback({ ok: false, error: err.message || 'Web search failed.' });
            return;
        }
        rankResults(query, found.results, function(ranked) {
            var chosen = ranked.slice();
            for (var i = 0; i < found.alternate.length; i++) {
                var alt = found.alternate[i];
                var key = alt.url || alt.title;
                var present = false;
                for (var j = 0; j < chosen.length; j++) {
                    if ((chosen[j].url || chosen[j].title) === key) {
                        present = true;
                        break;
                    }
                }
                if (!present) {
                    chosen.push(alt);
                }
            }
            log.info('websearch.result', {
                query: query,
                queries: queries,
                source: 'brave',
                candidates: found.results.length,
                count: chosen.length
            });
            callback({
                ok: true,
                data: { query: query, queries: queries, source: 'brave', results: chosen },
                text: firstResultText('brave', chosen)
            });
        });
    });
}

exports.websearch = {
    name: 'websearch',
    description: 'Search the web for current facts, news, or anything that needs an up-to-date source. Uses Brave when an API key is configured, otherwise free Wikipedia search.',
    criteria: 'Look something up on the web, current events, facts that need a source, or anything not covered by another tool.',
    fields: {
        query: {
            type: 'text',
            instructions: 'A complete web search query that preserves every important term and qualifier from the request, including names, numbers, currencies, dates, and locations. Do not shorten the request to a keyword or drop words that change the question. For exchange-rate questions, include both currencies and the words "exchange rate".',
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
        var raw = data.results || [];
        var results = [];
        for (var i = 0; i < raw.length; i++) {
            results.push({
                title: raw[i].title || '',
                description: resultText(raw[i])
            });
        }
        return { results: results };
    },
    synthesisNote: function(result) {
        var source = result && result.data && result.data.source;
        if (source === 'wikipedia') {
            return 'If the article text does not answer the question, reply exactly: "I searched Wikipedia but nothing came up." Do not guess.';
        }
        return 'If a result names the event and gives its start time, answer with that time. Call the convert_time tool for any timezone conversion; do not calculate it yourself. If no result gives a time, say you could not find an answer instead of guessing.';
    },
    thought: function() {
        return 'Searching the web...';
    },
    run: run
};

exports.queryFor = queryFor;
exports.queryVariants = queryVariants;
exports.dateLabel = dateLabel;
exports.utcDateLabel = utcDateLabel;
exports.braveSearch = braveSearch;
exports.rankResults = rankResults;
exports.snippetCriteria = snippetCriteria;
exports.firstResultText = firstResultText;
