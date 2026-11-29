/**
 * Web search. Brave is used when the user has configured an API key; the free
 * Wikipedia search is the fallback. Results always go through the synthesis
 * LLM: raw JSON snippets are not useful on a watch screen.
 */

var http = require('../http');
var settings = require('../settings');
var log = require('../log');
var wikipedia = require('./wikipedia');

var MAX_RESULTS = 5;
// Brave's extra snippets are only returned on its AI plans. Keep asking for
// them when they are available, but do not depend on them: on the free plan
// the description is the only evidence we get.
var MAX_EXTRA_SNIPPETS = 3;
var MAX_RESULT_TEXT = 600;

var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
var RELATIVE_TIME = /\b(?:today|tonight|tomorrow|yesterday|this (?:morning|afternoon|evening|week|weekend)|next (?:week|weekend)|right now|currently)\b/i;
var EXPLICIT_DATE = /\b(?:19|20)\d{2}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i;

function dateLabel(date) {
    return MONTHS[date.getMonth()] + ' ' + date.getDate() + ' ' + date.getFullYear();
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
    // A keyword-only extraction loses the qualifiers that make a search
    // useful ("Taiwan dollar" instead of the actual conversion question).
    if (!query || query.split(/\s+/).length < 3) {
        query = String(ctx.prompt || query).replace(/^\s+|\s+$/g, '');
    }
    if (RELATIVE_TIME.test(query) && !EXPLICIT_DATE.test(query)) {
        query += ' ' + dateLabel(relativeDate(query));
    }
    return query;
}

function braveSearch(query, callback) {
    var key = settings.getBraveKey();
    var url = 'https://api.search.brave.com/res/v1/web/search?q=' +
        encodeURIComponent(query) + '&count=5&text_decorations=false&result_filter=web&extra_snippets=true';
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
    var query = queryFor(args, ctx);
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

    braveSearch(query, function(err, results) {
        if (err) {
            log.warn('websearch.brave.failed', err);
            callback({ ok: false, error: err.message || 'Web search failed.' });
            return;
        }
        log.info('websearch.result', {
            query: query,
            source: 'brave',
            count: results.length
        });
        callback({
            ok: true,
            data: { query: query, source: 'brave', results: results },
            text: firstResultText('brave', results)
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
        return 'If the results do not answer the question, say you could not find an answer instead of guessing.';
    },
    thought: function() {
        return 'Searching the web...';
    },
    run: run
};

exports.queryFor = queryFor;
exports.braveSearch = braveSearch;
exports.firstResultText = firstResultText;
