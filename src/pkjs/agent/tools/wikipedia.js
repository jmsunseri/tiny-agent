/**
 * Free Wikipedia search used when no Brave Search API key is configured.
 *
 * The MediaWiki search index is keyword based, so a dictated question such as
 * "what is the capital of France" works better once the question opener is
 * removed. The extract for each hit comes back as plain text, ready for the
 * same synthesis step as Brave results.
 */

var http = require('../http');
var log = require('../log');

var API_BASE = 'https://en.wikipedia.org/w/api.php';
var MAX_RESULTS = 3;
var MAX_QUERY_CHARS = 300;
var MAX_EXTRACT_CHARS = 1000;

var OPENERS = [
    /^\s*(?:please\s+)?(?:can you\s+)?(?:tell me(?:\s+about)?|search(?:\s+for)?|look up)\s+(?:the\s+)?/i,
    /^\s*(?:what|who|where|when|why|how)(?:'s|\s+(?:is|are|was|were|do|does|did|can|could|would|will|has|have|had))\s+(?:the\s+)?/i,
    /^\s*how\s+(?:tall|high|old|big|large|long|far|much|many)\s+(?:is|are|was|were|does|do|did)\s+(?:the\s+)?/i
];

function decodeEntities(text) {
    return String(text || '')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&');
}

function clean(text) {
    var value = decodeEntities(String(text || '').replace(/<[^>]*>/g, ' '));
    return value.replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
}

function shorten(text, limit) {
    if (text.length <= limit) {
        return text;
    }
    return text.substring(0, limit - 3).replace(/\s+\S*$/, '') + '...';
}

// Keep the nouns and drop the question frame. "who is the CEO of Cloudflare"
// becomes "CEO of Cloudflare", which the Wikipedia index handles much better.
function searchText(query) {
    var original = String(query || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    var text = original;
    for (var i = 0; i < OPENERS.length; i++) {
        text = text.replace(OPENERS[i], '');
    }
    text = text.replace(/[?!.]+$/, '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '');
    if (!text) {
        text = original;
    }
    return text.substring(0, MAX_QUERY_CHARS);
}

function resultUrl(query) {
    return API_BASE +
        '?action=query&generator=search&gsrsearch=' + encodeURIComponent(query) +
        '&gsrlimit=' + MAX_RESULTS +
        '&prop=extracts&exintro=1&explaintext=1&exsentences=6' +
        '&exlimit=' + MAX_RESULTS +
        '&format=json&utf8=1&redirects=1&origin=*';
}

function parseResults(json) {
    var pages = json && json.query && json.query.pages;
    var ordered = [];
    if (!pages) {
        return [];
    }
    for (var id in pages) {
        if (pages.hasOwnProperty(id)) {
            ordered.push(pages[id]);
        }
    }
    ordered.sort(function(a, b) {
        return (a.index || 999) - (b.index || 999);
    });

    var results = [];
    for (var i = 0; i < ordered.length && results.length < MAX_RESULTS; i++) {
        var page = ordered[i] || {};
        var extract = shorten(clean(page.extract || ''), MAX_EXTRACT_CHARS);
        if (extract) {
            results.push({
                title: String(page.title || ''),
                description: extract
            });
        }
    }
    return results;
}

function search(query, callback) {
    var text = searchText(query);
    if (!text) {
        callback({ code: 'empty-query', message: 'What should I look up on Wikipedia?' });
        return;
    }
    http.getJson(resultUrl(text), null, 20000, function(err, status, body, json) {
        if (err) {
            callback(err);
            return;
        }
        if (status !== 200 || !json) {
            callback({
                code: 'wikipedia-http',
                status: status,
                message: 'Wikipedia did not answer (HTTP ' + status + ').'
            });
            return;
        }
        var results = parseResults(json);
        log.info('wikipedia.result', { query: text, count: results.length });
        if (!results.length) {
            callback({ code: 'wikipedia-empty', message: 'Wikipedia found no matching articles.' });
            return;
        }
        callback(null, { query: text, results: results });
    });
}

exports.search = search;
exports.searchText = searchText;
exports.clean = clean;
exports.parseResults = parseResults;
exports.API_BASE = API_BASE;
