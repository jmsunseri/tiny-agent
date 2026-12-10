/**
 * Weather via Open-Meteo.
 *
 * Open-Meteo needs no key and accepts lat/lon directly, so "here" works
 * without geocoding. Named places are resolved with Open-Meteo's keyless
 * geocoding API.
 */

var http = require('../http');
var geocode = require('../geocode');
var log = require('../log');
var settings = require('../settings');
var text = require('../text');
var util = require('../util');
var cache = require('../cache');

var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

var SUMMARIES = {
    0: 'clear',
    1: 'mostly clear',
    2: 'partly cloudy',
    3: 'overcast',
    45: 'foggy',
    48: 'foggy',
    51: 'light drizzle',
    53: 'drizzle',
    55: 'heavy drizzle',
    56: 'freezing drizzle',
    57: 'freezing drizzle',
    61: 'light rain',
    63: 'rain',
    65: 'heavy rain',
    66: 'freezing rain',
    67: 'freezing rain',
    71: 'light snow',
    73: 'snow',
    75: 'heavy snow',
    77: 'snow grains',
    80: 'light showers',
    81: 'showers',
    82: 'heavy showers',
    85: 'snow showers',
    86: 'heavy snow showers',
    95: 'a thunderstorm',
    96: 'a thunderstorm with hail',
    99: 'a thunderstorm with hail'
};

function conditionName(code) {
    if (code === 0) {
        return 'SUN';
    }
    if (code === 1 || code === 2) {
        return 'PARTLY_CLOUDY';
    }
    if (code === 3) {
        return 'CLOUDY_DAY';
    }
    if (code === 45 || code === 48) {
        return 'CLOUDY_DAY';
    }
    if (code >= 51 && code <= 57) {
        return 'LIGHT_RAIN';
    }
    if (code >= 61 && code <= 65) {
        return code >= 65 ? 'HEAVY_RAIN' : 'LIGHT_RAIN';
    }
    if (code === 66 || code === 67) {
        return 'HEAVY_RAIN';
    }
    if (code >= 71 && code <= 77) {
        return 'LIGHT_SNOW';
    }
    if (code >= 80 && code <= 82) {
        return code === 82 ? 'HEAVY_RAIN' : 'LIGHT_RAIN';
    }
    if (code === 85 || code === 86) {
        return 'HEAVY_SNOW';
    }
    if (code >= 95) {
        return 'HEAVY_RAIN';
    }
    return 'CLOUDY_DAY';
}

function summary(code) {
    return SUMMARIES[code] || 'cloudy';
}

function temperature(celsius, units) {
    if (units === 'imperial') {
        return Math.round(celsius * 9 / 5 + 32);
    }
    return Math.round(celsius);
}

function tempUnit(units) {
    return units === 'imperial' ? '°F' : '°C';
}

function windSpeed(kmh, units) {
    if (units === 'imperial' || units === 'uk') {
        return Math.round(kmh * 0.621371);
    }
    return Math.round(kmh);
}

function windUnit(units) {
    return (units === 'imperial' || units === 'uk') ? 'mph' : 'km/h';
}

function numberOrNull(value) {
    return typeof value === 'number' && isFinite(value) ? value : null;
}

function rainChance(value) {
    var number = numberOrNull(value);
    return number === null ? null : Math.round(number);
}


function dayLabel(isoDate, index) {
    if (index === 0) {
        return 'Today';
    }
    if (index === 1) {
        return 'Tomorrow';
    }
    return weekdayName(isoDate);
}

// The weekday of the date the forecast row describes. The first two rows are
// labelled "Today" and "Tomorrow", so the label alone cannot answer "weather
// on Wednesday" when tomorrow is Wednesday.
function weekdayName(isoDate) {
    var parts = String(isoDate || '').split('-');
    if (parts.length !== 3) {
        return '';
    }
    var date = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    if (isNaN(date.getTime())) {
        return '';
    }
    return DAYS[date.getDay()];
}

// The window comes from the user's words, not from the extractor. A free-text
// "when" field let Clairic ground "tom" somewhere in the ambient state (it once
// read the "tom" in "Preferred units: automatic") and turn a plain
// current-weather question into Tomorrow's forecast. The request itself is the
// only place a day word can come from.
var WEEKDAY_TOKENS = {
    sunday: 'Sunday',
    sun: 'Sunday',
    monday: 'Monday',
    mon: 'Monday',
    tuesday: 'Tuesday',
    tue: 'Tuesday',
    tues: 'Tuesday',
    wednesday: 'Wednesday',
    wed: 'Wednesday',
    thursday: 'Thursday',
    thu: 'Thursday',
    thur: 'Thursday',
    thurs: 'Thursday',
    friday: 'Friday',
    fri: 'Friday',
    saturday: 'Saturday',
    sat: 'Saturday'
};

function weekdayFromText(text) {
    var words = String(text || '').toLowerCase().match(/[a-z]+/g) || [];
    for (var i = 0; i < words.length; i++) {
        if (WEEKDAY_TOKENS[words[i]]) {
            return WEEKDAY_TOKENS[words[i]];
        }
    }
    return '';
}

function whenFor(ctx, fallback) {
    var request = String((ctx && (ctx.prompt || ctx.resolvedPrompt)) || '');
    if (!request) {
        return fallback || 'now';
    }
    var lower = request.toLowerCase();
    // Order matters: "the forecast for tomorrow" is a tomorrow question even
    // though it also contains the word forecast.
    if (/\btomorrow\b/.test(lower)) {
        return 'tomorrow';
    }
    if (/\b(today|tonight|now|currently)\b/.test(lower)) {
        return 'today';
    }
    if (/\b(week|weekend|days|forecast)\b/.test(lower)) {
        return 'week';
    }
    return weekdayFromText(lower) || 'now';
}

function resolvePlace(query, ctx, callback) {
    var wanted = String(query || '').replace(/^\s+|\s+$/g, '').replace(/^in\s+/i, '');
    var lower = wanted.toLowerCase();
    if (!wanted || lower === 'here' || lower === 'my location' || lower === 'current location' ||
        lower === 'weather' || lower === 'temperature' || lower === 'forecast' || lower === 'outside') {
        util.withPosition(ctx, function(error, pos) {
            if (error) {
                callback({ code: 'no-location', message: error.message || 'I couldn\'t get your location. Or name a city.' });
                return;
            }
            callback(null, { lat: pos.lat, lon: pos.lon, label: 'Here' });
        });
        return;
    }
    geocode.resolve(wanted, ctx && ctx.language, callback);
}

function findDay(days, when) {
    var wanted = String(when || '').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, '').toLowerCase();
    if (!wanted || wanted === 'now' || wanted === 'today' ||
        wanted.indexOf('today') !== -1 || wanted.indexOf('tonight') !== -1) {
        return { mode: 'current', index: 0 };
    }
    if (wanted.indexOf('tomorrow') !== -1) {
        return { mode: 'single', index: 1 };
    }
    if (wanted.indexOf('week') !== -1 || wanted.indexOf('days') !== -1) {
        return { mode: 'multi', index: 0 };
    }
    for (var i = 0; i < days.length; i++) {
        // The first two rows are labelled "Today" and "Tomorrow", so a named
        // weekday has to come from the date itself. Matching only labels also
        // made "tom" (from "automatic") mean Tomorrow.
        var actual = weekdayName(days[i].date).toLowerCase();
        var label = String(days[i].label || '').toLowerCase();
        var actualMatch = actual && (actual === wanted || wanted.indexOf(actual) !== -1 ||
            (wanted.length >= 3 && actual.substring(0, 3) === wanted.substring(0, 3)));
        var labelMatch = i >= 2 && (label === wanted || wanted.indexOf(label) !== -1 ||
            (wanted.length >= 3 && label.substring(0, 3) === wanted.substring(0, 3)));
        if (actualMatch || labelMatch) {
            return { mode: i === 0 ? 'current' : 'single', index: i };
        }
    }
    return { mode: 'current', index: 0 };
}

function buildResult(place, json, ctx, when) {
    var units = ctx.units || '';
    var current = json.current || {};
    var daily = json.daily || {};
    var days = [];
    var dates = daily.time || [];
    var probabilities = daily.precipitation_probability_max || [];
    var amounts = daily.precipitation_sum || [];
    for (var i = 0; i < dates.length && i < 4; i++) {
        var code = (daily.weather_code || [])[i];
        days.push({
            date: dates[i],
            label: dayLabel(dates[i], i),
            high: temperature((daily.temperature_2m_max || [])[i], units),
            low: temperature((daily.temperature_2m_min || [])[i], units),
            code: code,
            condition: conditionName(code),
            summary: summary(code),
            rainChance: rainChance(probabilities[i]),
            rainAmount: numberOrNull(amounts[i])
        });
    }
    var currentResult = {
        temperature: temperature(current.temperature_2m, units),
        feelsLike: temperature(current.apparent_temperature, units),
        code: current.weather_code,
        condition: conditionName(current.weather_code),
        summary: summary(current.weather_code),
        windSpeed: windSpeed(current.wind_speed_10m, units),
        windUnit: windUnit(units),
        unit: tempUnit(units)
    };
    var selection = findDay(days, when);
    return {
        location: place.label,
        current: currentResult,
        days: days,
        mode: selection.mode,
        index: selection.index
    };
}

// Forecasts are fetched in fixed units and converted per turn, so the raw
// response can be cached by rounded coordinates for a few minutes: a repeat
// weather question nearby no longer pays a second fetch, and current
// conditions still refresh well inside the hour.
var FORECAST_CACHE_KEY = 'ta.weather';
var FORECAST_CACHE_TTL_MS = 10 * 60 * 1000;
var FORECAST_MAX_CACHE_ENTRIES = 8;

function forecastCacheKey(place) {
    return Math.round(place.lat * 100) / 100 + ',' + Math.round(place.lon * 100) / 100;
}

function readForecastCache(key) {
    var entries = cache.readEntries(FORECAST_CACHE_KEY);
    var entry = entries[key];
    if (!entry || typeof entry.at !== 'number' || !entry.json) {
        return null;
    }
    if (Date.now() - entry.at > FORECAST_CACHE_TTL_MS) {
        delete entries[key];
        cache.writeEntries(FORECAST_CACHE_KEY, entries);
        return null;
    }
    return entry.json;
}

function writeForecastCache(key, json) {
    var entries = cache.readEntries(FORECAST_CACHE_KEY);
    entries[key] = { at: Date.now(), json: json };
    cache.evictOldest(entries, FORECAST_MAX_CACHE_ENTRIES);
    cache.writeEntries(FORECAST_CACHE_KEY, entries);
}

function fetchForecast(place, ctx, when, callback) {
    var key = forecastCacheKey(place);
    var cached = readForecastCache(key);
    if (cached) {
        callback(null, buildResult(place, cached, ctx, when));
        return;
    }
    var url = 'https://api.open-meteo.com/v1/forecast?latitude=' + place.lat +
        '&longitude=' + place.lon +
        '&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m' +
        '&daily=weather_code,temperature_2m_max,temperature_2m_min,' +
        'precipitation_probability_max,precipitation_sum' +
        '&timezone=auto&forecast_days=4&temperature_unit=celsius&wind_speed_unit=kmh';
    http.getJson(url, null, 20000, function(err, status, text, json) {
        if (err) {
            callback(err);
            return;
        }
        if (status !== 200 || !json || !json.current) {
            callback({ code: 'weather-failed', message: 'The weather service didn\'t answer.' });
            return;
        }
        writeForecastCache(key, json);
        callback(null, buildResult(place, json, ctx, when));
    });
}

function chanceText(day, showZero) {
    if (!day || typeof day.rainChance !== 'number' || (!showZero && day.rainChance <= 0)) {
        return '';
    }
    var what = (day.code >= 71 && day.code <= 77) || day.code === 85 || day.code === 86 ?
        'snow' : 'rain';
    return day.rainChance + '% chance of ' + what;
}

// A plain forecast can stay quiet about a 0% chance. A yes/no weather
// question ("Will it rain?", "Should I bring an umbrella?") cannot: "0%
// chance" is the answer. The router already answers `polar`, so this uses
// that signal instead of matching words in the request.
function weatherText(result, ctx) {
    var data = result.data;
    var where = text.placeLabel(data.location);
    var showZeroChance = !!(ctx && ctx.polar);
    if (data.mode === 'multi') {
        var parts = [];
        for (var i = 0; i < data.days.length && i < 3; i++) {
            var day = data.days[i];
            var chance = chanceText(day, showZeroChance);
            parts.push(day.label + ' ' + day.summary + ' ' + day.high + '/' + day.low + data.current.unit +
                (chance ? ' ' + chance : ''));
        }
        return where + ': ' + parts.join('; ') + ' (high/low).';
    }
    if (data.mode === 'single') {
        var single = data.days[data.index] || data.days[0];
        var singleChance = chanceText(single, showZeroChance);
        return single.label + ' in ' + where + ': ' + single.summary + ', high ' +
            single.high + data.current.unit + ', low ' + single.low + data.current.unit +
            (singleChance ? ', ' + singleChance : '') + '.';
    }
    var current = data.current;
    var todayChance = chanceText(data.days && data.days[0], showZeroChance);
    return 'In ' + where + ' it is ' + current.temperature + current.unit + ' and ' +
        current.summary + ', feels like ' + current.feelsLike + current.unit +
        '. Wind ' + current.windSpeed + ' ' + current.windUnit + '.' +
        (todayChance ? ' ' + todayChance + ' today.' : '');
}

function run(args, ctx, callback) {
    args = args || {};
    var when = whenFor(ctx, args.when);
    resolvePlace(args.location, ctx, function(err, place) {
        if (err) {
            callback({ ok: false, error: err.message || 'I couldn\'t find that place.' });
            return;
        }
        fetchForecast(place, ctx, when, function(forecastErr, result) {
            if (forecastErr) {
                callback({ ok: false, error: forecastErr.message || 'The weather service didn\'t answer.' });
                return;
            }
            log.info('weather.result', result);
            callback({ ok: true, data: result, text: null });
        });
    });
}

function isHerePlace(place) {
    var lower = String(place || '').toLowerCase();
    return lower === 'here' || lower === 'my location' ||
        lower === 'current location' || lower === 'my current location' ||
        lower === 'this location';
}

// The resolver resolves "here" against the GPS line in its state, so a
// "lat, lon" place means the user's own position, not a city to geocode.
// Sending it to the geocoder would fail; "here" takes the GPS path. The
// check is split-and-parse, not a pattern: the value is machine-formatted
// by the resolver, never user text.
function isCoordinates(place) {
    var parts = String(place || '').split(',');
    if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
        return false;
    }
    var lat = Number(parts[0]);
    var lon = Number(parts[1]);
    return isFinite(lat) && isFinite(lon) &&
        lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

// The resolver's Clairic pass already extracted the place (with the selected
// exchange when the turn needs context), so weather's single location field
// needs no second extraction on a resolved turn that produced one. An empty
// resolved place still goes to the extractor: only an actually-found place
// (or an explicit here/coordinates) is reused, never an absence.
function resolveArgs(ctx) {
    var facts = ctx && ctx.resolvedFacts;
    if (!facts) {
        return null;
    }
    var place = String(facts.place || '').trim();
    if (!place) {
        return null;
    }
    if (isCoordinates(place) || isHerePlace(place)) {
        return { args: { location: '' } };
    }
    return { args: { location: place } };
}

exports.weather = {
    name: 'weather',
    description: 'Current weather conditions or a forecast for a place, when the user asks about the weather or what to wear.',
    criteria: 'Current weather conditions, temperature, rain, snow, wind, or what to wear. Use only when the user explicitly asks about the weather, for example "do I need an umbrella?", "is it raining?", "what is the temperature?", or "what should I wear?". Do not use this for a bare place name or for a follow-up about a place\'s food, sights, or culture.',
    fields: {
        location: {
            type: 'text',
            instructions: 'The place to get weather for, exactly as the user said it. Leave it out when they do not name a place.'
        }
    },
    required: [],
    requiresKeys: [],
    resolveArgs: resolveArgs,
    // A current-weather answer must not volunteer tomorrow. Synthesis gets the
    // current conditions plus today's high/low, not the whole four-day payload.
    synthesisData: function(result) {
        var data = result.data || {};
        var days = data.days || [];
        var unit = data.current ? data.current.unit : '';
        if (data.mode === 'multi') {
            return { location: data.location, mode: 'multi', unit: unit, days: days.slice(0, 3) };
        }
        if (data.mode === 'single') {
            return {
                location: data.location,
                mode: 'single',
                unit: unit,
                day: days[data.index] || days[0]
            };
        }
        return {
            location: data.location,
            mode: 'current',
            current: data.current,
            today: days[0] || null
        };
    },
    synthesisNote: 'Use the precipitation chance in the result whenever the question could depend on it, and say it explicitly. Do not guess a chance that is not there.',
    formatResult: function(result, args, ctx) {
        return { text: weatherText(result, ctx) };
    },
    run: run
};

exports.summary = summary;
exports.findDay = findDay;
exports.whenFor = whenFor;
