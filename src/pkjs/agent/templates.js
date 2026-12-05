/**
 * Deterministic replies for the fast path. No language model is involved in
 * confirming a timer, alarm, or reminder.
 */

var text = require('./text');

var QUESTIONS = {
    duration_minutes: 'How long should the timer be?',
    duration_seconds: 'How long should the timer be?',
    time: 'What time should that be for?',
    what: 'What should I remind you about?',
    when: 'When should that happen?',
    location: 'Which place?',
    query: 'What should I search for?',
    recipient: 'Who should I message?',
    text: 'What should the message say?',
    name: 'Which one?',
    amount: 'How much?',
    from: 'Convert from what unit?',
    to: 'Convert to what unit?',
    content: 'What should the note say?',
    find: 'Which note?',
    change: 'What should I change?'
};

function placeLabel(location) {
    if (!location || String(location).toLowerCase() === 'here') {
        return 'your location';
    }
    return location;
}

function chanceText(day, showZero) {
    if (!day || typeof day.rainChance !== 'number' || (!showZero && day.rainChance <= 0)) {
        return '';
    }
    var what = (day.code >= 71 && day.code <= 77) || day.code === 85 || day.code === 86 ?
        'snow' : 'rain';
    return day.rainChance + '% chance of ' + what;
}

function weatherText(result, ctx) {
    var data = result.data;
    var where = placeLabel(data.location);
    // A plain forecast can stay quiet about a 0% chance. A yes/no weather
    // question ("Will it rain?", "Should I bring an umbrella?") cannot:
    // "0% chance" is the answer. The router already answers `polar`, so this
    // uses that signal instead of matching words in the request.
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

function placesText(result) {
    var data = result.data || {};
    var places = data.places || [];
    var what = text.clean(data.query) || 'places';
    if (!places.length) {
        return 'No ' + what + ' nearby.';
    }
    var parts = [];
    for (var i = 0; i < places.length && i < 3; i++) {
        var place = places[i];
        var name = text.clean(place.name);
        if (!name) {
            continue;
        }
        var street = text.clean(place.street) || text.clean(place.address);
        var where = street ? ' @ ' + street : '';
        parts.push(name + ', ' + (place.distance || 'nearby') + where);
    }
    if (!parts.length) {
        return 'No ' + what + ' nearby.';
    }
    return parts.join('; ') + '.';
}

function directionsText(result) {
    var data = result.data || {};
    var place = data.place || {};
    var name = text.clean(place.name) || 'That place';
    var address = text.clean(place.street) || text.clean(place.address);
    var where = address ? ' @ ' + address : '';
    var mode = data.travel_mode === 'driving' ? 'drive' : 'walk';
    return name + ' is ' + (data.distance_text || '') + ' away' + where + ', ' +
        (data.duration_text || '') + ' ' + mode + '.';
}

function currentLocationText(result) {
    var data = result.data || {};
    var place = data.place;
    var meters = place && typeof place.meters === 'number' ? place.meters : null;
    var radius = typeof data.radius_meters === 'number' ? data.radius_meters : 100;
    if (place && meters !== null && meters <= radius) {
        var name = text.clean(place.name);
        var address = text.clean(place.address);
        if (name && address) {
            return 'You\'re near ' + name + ', ' + address + '.';
        }
        if (address) {
            return 'You\'re near ' + address + '.';
        }
    }
    var city = text.clean(place && (place.city || place.area));
    if (city) {
        return 'You\'re in ' + city + '.';
    }
    var fallbackAddress = text.clean(place && place.address);
    if (fallbackAddress) {
        return 'You\'re near ' + fallbackAddress + '.';
    }
    if (data.coords) {
        return 'You\'re at ' + data.coords + '.';
    }
    return 'I couldn\'t find a nearby place to describe your location.';
}

exports.forTool = function(name, args, result, ctx) {
    if (name === 'weather') {
        return { text: weatherText(result, ctx) };
    }
    if (name === 'location' || name === 'nearby') {
        var locationData = result.data || {};
        if (locationData.mode === 'current') {
            return {
                text: currentLocationText(result),
                attribution: locationData.attribution || ''
            };
        }
        var hasPlaces = locationData.places && locationData.places.length;
        return {
            text: placesText(result),
            attribution: hasPlaces ? (locationData.attribution || '') : ''
        };
    }
    if (name === 'directions') {
        return {
            text: directionsText(result),
            attribution: (result.data && result.data.attribution) || ''
        };
    }
    if (name === 'websearch') {
        return { text: result.text || 'I found some results, but could not summarise them.' };
    }
    if (result.text) {
        return { text: result.text };
    }
    return { text: 'Done.' };
};

exports.clarification = function(tool, issues) {
    if (!issues || !issues.length) {
        return 'Could you give me a bit more detail?';
    }
    var issue = issues[0];
    var question = QUESTIONS[issue.field];
    if (question) {
        return question;
    }
    var spec = issue.spec || {};
    if (spec.instructions) {
        return spec.instructions;
    }
    return 'Could you give me a bit more detail about ' + issue.field + '?';
};

exports.errorText = function(result) {
    if (result && result.error) {
        return result.error;
    }
    return 'Something went wrong.';
};

exports.placeLabel = placeLabel;
exports.weatherText = weatherText;
exports.currentLocationText = currentLocationText;
