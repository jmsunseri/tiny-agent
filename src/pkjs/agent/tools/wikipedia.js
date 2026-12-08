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
var text = require('../text');

var API_BASE = 'https://en.wikipedia.org/w/api.php';
var MAX_RESULTS = 2;
var MAX_QUERY_CHARS = 300;
// The plain-text extract must reach the infobox-adjacent prose: a player's
// height often appears well after the intro. Keep a page-sized budget.
var MAX_EXTRACT_CHARS = 5000;

var OPENERS = [
    /^\s*(?:please\s+)?(?:can you\s+)?(?:tell me(?:\s+about)?|search(?:\s+for)?|look up)\s+(?:the\s+)?/i,
    /^\s*(?:what|who|where|when|why|how)(?:'s|\s+(?:is|are|was|were|do|does|did|can|could|would|will|has|have|had))\s+(?:the\s+)?/i,
    /^\s*how\s+(?:tall|high|old|big|large|long|far|much|many)\s+(?:is|are|was|were|does|do|did)\s+(?:the\s+)?/i
];

function clean(value) {
    return text.clean(value);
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
        '&prop=extracts&explaintext=1' +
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

function opensearch(query, callback) {
    var url = API_BASE +
        '?action=opensearch&search=' + encodeURIComponent(query) +
        '&limit=1&format=json&origin=*';
    http.getJson(url, null, 20000, function(err, status, body, json) {
        if (err) {
            callback(err);
            return;
        }
        if (status !== 200 || !json || !json[1] || !json[1].length) {
            callback({ code: 'wikipedia-empty', message: 'Wikipedia found no matching articles.' });
            return;
        }
        callback(null, String(json[1][0]));
    });
}

function page(title, callback) {
    var url = API_BASE +
        '?action=query&titles=' + encodeURIComponent(title) +
        '&prop=extracts&explaintext=1&exlimit=1' +
        '&format=json&utf8=1&redirects=1&origin=*';
    http.getJson(url, null, 20000, function(err, status, body, json) {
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
        if (!results.length) {
            callback({ code: 'wikipedia-empty', message: 'Wikipedia found no matching articles.' });
            return;
        }
        callback(null, results[0]);
    });
}

// Resolve a spoken subject to the exact article title before reading it. A
// search for "Trey Murphy" ranks the Pelicans team page above the player;
// opensearch returns "Trey Murphy III" directly.
function subjectSearch(subject, callback) {
    opensearch(subject, function(err, title) {
        if (err || !title) {
            search(subject, callback);
            return;
        }
        page(title, function(pageErr, result) {
            if (pageErr || !result) {
                search(subject, callback);
                return;
            }
            callback(null, { query: subject, results: [result] });
        });
    });
}

exports.search = search;
exports.subjectSearch = subjectSearch;
exports.opensearch = opensearch;
exports.page = page;
exports.searchText = searchText;
exports.clean = clean;
exports.parseResults = parseResults;
exports.API_BASE = API_BASE;
