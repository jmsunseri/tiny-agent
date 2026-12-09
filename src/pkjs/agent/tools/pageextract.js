/**
 * One-page evidence fallback for web search.
 *
 * Search snippets are enough for most questions, but sometimes the answer is
 * on the page: a schedule's JSON-LD, a product's price, a page's opening
 * paragraph. This module fetches exactly one URL from the search results and
 * returns a small, deterministic text projection. It never crawls, never
 * summarises with a model, and never blocks a turn on a page that refuses
 * CORS: the engine falls back to the snippet path when this fails.
 */

var http = require('../http');
var text = require('../text');
var log = require('../log');

var TIMEOUT_MS = 8000;
var MAX_BYTES = 1500000;
var MAX_TEXT_CHARS = 6000;
var HEAD_RATIO = 0.75;
var MAX_STRUCTURED_CHARS = 2000;
var CACHE_KEY = 'ta.pagecache';
var CACHE_TTL_MS = 20 * 60 * 1000;
var MAX_CACHE_ENTRIES = 8;

var USEFUL_TYPES = /Event|Festival|Product|Offer|FAQPage|QAPage|Question|Answer|Article|NewsArticle|BlogPosting|Recipe|LocalBusiness|SportsTeam|Person|Movie|Book|Course|JobPosting/i;

function storage() {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage;
    } catch (e) {
        return null;
    }
}

function cacheKey(url) {
    return String(url || '').split('#')[0].replace(/^\s+|\s+$/g, '');
}

function readCache() {
    var store = storage();
    if (!store) {
        return {};
    }
    try {
        var raw = store.getItem(CACHE_KEY);
        var parsed = raw ? JSON.parse(raw) : {};
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
        return {};
    }
}

function writeCache(entries) {
    var store = storage();
    if (!store) {
        return;
    }
    try {
        store.setItem(CACHE_KEY, JSON.stringify(entries));
    } catch (e) {
        // The cache is an optimisation. A full quota must not fail the turn.
    }
}

function getCached(url) {
    var key = cacheKey(url);
    var entries = readCache();
    var entry = entries[key];
    if (!entry || typeof entry.at !== 'number') {
        return null;
    }
    if (Date.now() - entry.at > CACHE_TTL_MS) {
        delete entries[key];
        writeCache(entries);
        return null;
    }
    return {
        url: key,
        title: entry.title || '',
        text: entry.text || '',
        events: entry.events || [],
        cached: true
    };
}

function putCached(url, page) {
    var key = cacheKey(url);
    if (!key || !page || !page.text) {
        return;
    }
    var entries = readCache();
    entries[key] = {
        at: Date.now(),
        title: page.title || '',
        text: page.text,
        events: page.events || []
    };
    var keys = Object.keys(entries);
    if (keys.length > MAX_CACHE_ENTRIES) {
        keys.sort(function(a, b) {
            return (entries[a].at || 0) - (entries[b].at || 0);
        });
        while (keys.length > MAX_CACHE_ENTRIES) {
            delete entries[keys.shift()];
        }
    }
    writeCache(entries);
}

function isPrivateIpv4(host) {
    var parts = host.split('.');
    if (parts.length !== 4 || !/^\d+$/.test(parts[0])) {
        return false;
    }
    var a = Number(parts[0]);
    var b = Number(parts[1]);
    return a === 10 || a === 127 || a === 0 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 198 && (b === 18 || b === 19));
}

// Only fetch a public http(s) URL. This is not a DNS resolver, so it cannot
// catch a hostname that resolves to a private address; it blocks the obvious
// literals that a search result should never point at.
function isSafeUrl(url) {
    var value = String(url || '').replace(/^\s+|\s+$/g, '');
    if (!/^https?:\/\//i.test(value)) {
        return false;
    }
    var authority = value.replace(/^https?:\/\//i, '').split(/[\/?#]/)[0];
    if (!authority || authority.indexOf('@') !== -1) {
        return false;
    }
    var host = authority;
    if (host.charAt(0) === '[') {
        return host !== '[::1]' && host !== '[::]';
    }
    host = host.split(':')[0].toLowerCase();
    if (!host || host === 'localhost' || host === '0.0.0.0' || host === '::1' || host === '::') {
        return false;
    }
    if (/\.local$/.test(host)) {
        return false;
    }
    return !isPrivateIpv4(host);
}

function stripTagBlocks(html, tag) {
    var pattern = new RegExp('<' + tag + '\\b[^>]*>[\\s\\S]*?<\\/' + tag + '\\s*>', 'gi');
    return String(html || '').replace(pattern, ' ');
}

function contentHtml(html) {
    var value = String(html || '')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, ' ');
    var tags = ['script', 'style', 'noscript', 'template', 'svg'];
    for (var i = 0; i < tags.length; i++) {
        value = stripTagBlocks(value, tags[i]);
    }
    var main = value.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
    if (main && text.clean(main[1]).length > 40) {
        return main[1];
    }
    var article = value.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
    if (article && text.clean(article[1]).length > 40) {
        return article[1];
    }
    var body = value.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
    return body ? body[1] : value;
}

function titleOf(html) {
    var value = String(html || '');
    var match = value.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    if (match) {
        var title = text.clean(match[1]);
        if (title) {
            return title;
        }
    }
    match = value.match(/<meta\b[^>]*(?:property|name)=["']og:title["'][^>]*content=["']([^"']*)["']/i);
    if (!match) {
        match = value.match(/<meta\b[^>]*content=["']([^"']*)["'][^>]*(?:property|name)=["']og:title["']/i);
    }
    return match ? text.clean(match[1]) : '';
}

function visibleText(html) {
    var value = contentHtml(html)
        .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)\b[^>]*>/gi, ' ');
    return text.clean(value);
}

function clip(value, limit) {
    var clean = String(value || '').replace(/^\s+|\s+$/g, '');
    if (clean.length <= limit) {
        return clean;
    }
    var headSize = Math.floor(limit * HEAD_RATIO);
    var tailSize = limit - headSize;
    var head = clean.substring(0, headSize).replace(/\s+\S*$/, '');
    var tail = clean.substring(clean.length - tailSize).replace(/^\S*\s+/, '');
    return head + ' [...] ' + tail;
}

function flatten(value, out, depth) {
    if (!value || depth > 3 || out.length > 60) {
        return;
    }
    if (Object.prototype.toString.call(value) === '[object Array]') {
        for (var i = 0; i < value.length; i++) {
            flatten(value[i], out, depth);
        }
        return;
    }
    if (typeof value !== 'object') {
        return;
    }
    out.push(value);
    if (Object.prototype.toString.call(value['@graph']) === '[object Array]') {
        flatten(value['@graph'], out, depth + 1);
    }
}

function jsonLd(html) {
    var out = [];
    var pattern = /<script\b[^>]*type=["']application\/ld\+json[^"']*["'][^>]*>([\s\S]*?)<\/script>/gi;
    var match;
    var value = String(html || '');
    while ((match = pattern.exec(value)) !== null && out.length <= 60) {
        var parsed;
        try {
            parsed = JSON.parse(match[1].replace(/^\s+|\s+$/g, ''));
        } catch (e) {
            continue;
        }
        flatten(parsed, out, 0);
    }
    return out;
}

function short(value, limit) {
    var clean = text.clean(value);
    if (clean.length > (limit || 300)) {
        clean = clean.substring(0, (limit || 300) - 3) + '...';
    }
    return clean;
}

function nested(value) {
    if (value === null || typeof value === 'undefined') {
        return '';
    }
    if (Object.prototype.toString.call(value) === '[object Array]') {
        var items = [];
        for (var i = 0; i < value.length; i++) {
            var item = nested(value[i]);
            if (item) {
                items.push(item);
            }
        }
        return items.join(', ');
    }
    if (typeof value !== 'object') {
        return short(value);
    }
    var parts = [];
    var keys = ['name', 'headline', 'text', 'description', 'streetAddress',
        'addressLocality', 'addressRegion', 'postalCode'];
    for (var k = 0; k < keys.length; k++) {
        if (value[keys[k]]) {
            parts.push(short(value[keys[k]]));
        }
    }
    if (value.price) {
        parts.push(short(value.price) + (value.priceCurrency ? ' ' + short(value.priceCurrency) : ''));
    }
    if (value.acceptedAnswer) {
        parts.push(nested(value.acceptedAnswer));
    }
    if (value.address) {
        parts.push(nested(value.address));
    }
    return short(parts.join(', '));
}

function typeText(value) {
    if (Object.prototype.toString.call(value) === '[object Array]') {
        return value.join(' ');
    }
    return String(value || '');
}

// JSON-LD dates may be zone-less. The events tool treats those as UTC, and
// the page reader must do the same or a schedule can shift by the phone's
// local offset before Clairic ever sees it.
function dateValue(value) {
    var text = String(value || '').replace(/^\s+|\s+$/g, '');
    if (!text) {
        return NaN;
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
        return Date.parse(text + 'T00:00:00Z');
    }
    if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(text)) {
        return Date.parse(text);
    }
    return Date.parse(text + 'Z');
}

function pad(value) {
    return value < 10 ? '0' + value : '' + value;
}

function utcTimeLabel(timestamp) {
    var date = new Date(timestamp);
    var hours = date.getUTCHours();
    var suffix = hours >= 12 ? 'PM' : 'AM';
    var hour = hours % 12;
    if (!hour) {
        hour = 12;
    }
    return date.getUTCFullYear() + '-' + pad(date.getUTCMonth() + 1) + '-' + pad(date.getUTCDate()) +
        ' ' + hour + ':' + pad(date.getUTCMinutes()) + ' ' + suffix + ' UTC';
}

function addDateFact(facts, label, value) {
    var raw = short(value, 60);
    var timestamp = dateValue(value);
    if (!isNaN(timestamp)) {
        facts.push(label + ' (UTC): ' + utcTimeLabel(timestamp));
    }
    if (raw) {
        facts.push(label + ': ' + raw);
    }
}

function structuredText(html) {
    var objects = jsonLd(html);
    var lines = [];
    var seen = {};
    for (var i = 0; i < objects.length && lines.join(' ').length < MAX_STRUCTURED_CHARS; i++) {
        var item = objects[i] || {};
        var type = typeText(item['@type']);
        if (!USEFUL_TYPES.test(type)) {
            continue;
        }
        var facts = [];
        if (type) {
            facts.push('Type: ' + short(type, 80));
        }
        if (item.name || item.headline) {
            facts.push('Name: ' + short(item.name || item.headline));
        }
        addDateFact(facts, 'Start', item.startDate);
        addDateFact(facts, 'End', item.endDate);
        addDateFact(facts, 'Doors', item.doorTime);
        if (item.location) {
            facts.push('Location: ' + nested(item.location));
        }
        if (item.homeTeam || item.awayTeam) {
            facts.push('Teams: ' + [nested(item.homeTeam), nested(item.awayTeam)]
                .filter(function(value) { return !!value; }).join(' vs '));
        }
        if (item.performer) {
            facts.push('Performer: ' + nested(item.performer));
        }
        if (item.offers) {
            facts.push('Offer: ' + nested(item.offers));
        }
        if (item.acceptedAnswer) {
            facts.push('Answer: ' + nested(item.acceptedAnswer));
        }
        if (item.datePublished) {
            facts.push('Published: ' + short(item.datePublished, 60));
        }
        if (item.dateModified) {
            facts.push('Updated: ' + short(item.dateModified, 60));
        }
        if (item.description && item.description !== item.name) {
            facts.push('Description: ' + short(item.description, 400));
        }
        if (item.text && item.text !== item.description) {
            facts.push('Text: ' + short(item.text, 400));
        }
        var line = facts.join('\n');
        if (line && !seen[line]) {
            seen[line] = true;
            lines.push(line);
        }
    }
    return clip(lines.join('\n\n'), MAX_STRUCTURED_CHARS);
}

function isEventType(value) {
    var type = typeText(value);
    return /Event|Festival/i.test(type);
}

function eventNames(value) {
    if (!value) {
        return [];
    }
    var items = Object.prototype.toString.call(value) === '[object Array]' ?
        value : [value];
    var names = [];
    for (var i = 0; i < items.length; i++) {
        var item = items[i];
        if (!item) {
            continue;
        }
        var name = typeof item === 'string' ? item : (item.name || item.headline || '');
        if (name) {
            names.push(short(name, 120));
        }
    }
    return names;
}

// Schema.org Event data is the one structured source a phone can read without
// a model. Keep the raw fields here; the event lookup decides which one is
// "next" and which participant is the opponent.
function collectEvents(html) {
    var objects = jsonLd(html);
    var out = [];
    for (var i = 0; i < objects.length && out.length < 100; i++) {
        var item = objects[i] || {};
        if (!isEventType(item['@type'])) {
            continue;
        }
        var teams = [];
        if (item.homeTeam) {
            teams = teams.concat(eventNames(item.homeTeam));
        }
        if (item.awayTeam) {
            teams = teams.concat(eventNames(item.awayTeam));
        }
        var performers = [];
        if (item.performer) {
            performers = eventNames(item.performer);
        }
        out.push({
            type: typeText(item['@type']),
            name: item.name ? short(item.name, 160) : '',
            startDate: item.startDate ? String(item.startDate) : '',
            endDate: item.endDate ? String(item.endDate) : '',
            when: dateValue(item.startDate),
            venue: item.location ? nested(item.location) : '',
            teams: teams,
            performers: performers,
            url: item.url ? String(item.url) : '',
            description: item.description ? short(item.description, 300) : ''
        });
    }
    return out;
}

function readable(html) {
    var structured = structuredText(html);
    var body = visibleText(html);
    var combined;
    if (structured && body) {
        combined = structured + '\n\n' + body;
    } else {
        combined = structured || body;
    }
    return clip(combined, MAX_TEXT_CHARS);
}

function extract(url, callback, options) {
    options = options || {};
    var timeout = typeof options.timeout === 'number' && options.timeout > 0 ?
        options.timeout : TIMEOUT_MS;
    if (!isSafeUrl(url)) {
        callback({
            code: 'page-unsafe',
            message: 'That page address cannot be fetched.'
        });
        return;
    }
    var cached = getCached(url);
    if (cached) {
        log.info('pageextract.cache', { url: cacheKey(url), chars: cached.text.length });
        callback(null, cached);
        return;
    }
    log.info('pageextract.fetch', { url: cacheKey(url) });
    http.getText(url, { 'Accept': 'text/html,application/xhtml+xml' }, timeout, function(err, status, body) {
        if (err) {
            log.warn('pageextract.failed', err);
            callback(err);
            return;
        }
        if (status !== 200 || !body) {
            callback({
                code: 'page-http',
                status: status,
                message: 'The page did not answer (HTTP ' + status + ').'
            });
            return;
        }
        if (body.length > MAX_BYTES) {
            callback({
                code: 'page-too-large',
                message: 'The page is too large to read on the watch.'
            });
            return;
        }
        var page = {
            url: cacheKey(url),
            title: titleOf(body),
            text: readable(body),
            events: collectEvents(body)
        };
        if (!page.text) {
            callback({
                code: 'page-empty',
                message: 'The page had no readable text.'
            });
            return;
        }
        putCached(url, page);
        log.info('pageextract.result', {
            url: cacheKey(url),
            chars: page.text.length,
            title: page.title
        });
        callback(null, page);
    });
}

exports.extract = extract;
exports.isSafeUrl = isSafeUrl;
exports.readable = readable;
exports.visibleText = visibleText;
exports.structuredText = structuredText;
exports.collectEvents = collectEvents;
exports.titleOf = titleOf;
exports.MAX_TEXT_CHARS = MAX_TEXT_CHARS;
