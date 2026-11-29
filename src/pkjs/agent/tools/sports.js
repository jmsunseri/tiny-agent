/**
 * Sports schedules from ESPN's public site API.
 *
 * A web snippet often says only "full schedule" and forgets the start time,
 * especially on the free Brave plan. ESPN returns the event's UTC start time,
 * so the engine can convert it to the user's local day instead of guessing.
 */

var http = require('../http');
var history = require('../history');
var eventTime = require('../event-time');
var log = require('../log');

var SEARCH_URL = 'https://site.api.espn.com/apis/common/v3/search?limit=10&query=';
var SCHEDULE_URL = 'https://site.api.espn.com/apis/site/v2/sports/';

function trim(value) {
    return String(value == null ? '' : value).replace(/^\s+|\s+$/g, '');
}

function searchTeam(query, callback) {
    http.getJson(SEARCH_URL + encodeURIComponent(query), {
        'Accept': 'application/json'
    }, 15000, function(err, status, text, json) {
        if (err) {
            callback(err);
            return;
        }
        if (status !== 200 || !json) {
            callback({ code: 'espn-search', message: 'I could not reach the sports schedule.' });
            return;
        }
        var items = json.items || [];
        for (var i = 0; i < items.length; i++) {
            var item = items[i];
            if (item.type === 'team' && item.id && item.sport && item.league) {
                callback(null, item);
                return;
            }
        }
        callback({ code: 'espn-team', message: 'I could not find that team.' });
    });
}

function scheduleUrl(team) {
    return SCHEDULE_URL + team.sport + '/' + team.league + '/teams/' + team.id + '/schedule';
}

function opponentFor(event, teamId) {
    var competition = event.competitions && event.competitions[0];
    var competitors = (competition && competition.competitors) || [];
    for (var i = 0; i < competitors.length; i++) {
        var competitor = competitors[i];
        var team = competitor.team || {};
        if (String(team.id) !== String(teamId)) {
            return team.displayName || team.shortDisplayName || team.name || 'their opponent';
        }
    }
    return 'their opponent';
}

function statusFor(event) {
    var competition = event.competitions && event.competitions[0];
    var status = competition && competition.status && competition.status.type;
    return (status && status.description) || 'Scheduled';
}

function pickEvents(events, teamId, now, offset) {
    var today = null;
    var next = null;
    for (var i = 0; i < events.length; i++) {
        var event = events[i];
        var timestamp = Date.parse(event.date);
        if (isNaN(timestamp)) {
            continue;
        }
        var info = {
            timestamp: timestamp,
            time: eventTime.formatTime(timestamp, offset),
            local: eventTime.formatLocal(timestamp, offset, false),
            full: eventTime.formatLocal(timestamp, offset),
            opponent: opponentFor(event, teamId),
            status: statusFor(event)
        };
        if (!today && eventTime.isSameLocalDay(timestamp, now, offset)) {
            today = info;
        }
        if (!next && timestamp >= now && info.status !== 'Final') {
            next = info;
        }
    }
    return { today: today, next: next };
}

function replyText(team, picked) {
    var shortName = team.name || team.displayName || 'The team';
    if (picked.today && picked.today.status !== 'Final') {
        return 'The ' + shortName + ' play the ' + picked.today.opponent +
            ' today at ' + picked.today.time + '.';
    }
    if (picked.next) {
        return 'The ' + shortName + ' next play the ' + picked.next.opponent +
            ' on ' + picked.next.local + '.';
    }
    if (picked.today) {
        return 'The ' + shortName + ' played the ' + picked.today.opponent +
            ' today at ' + picked.today.time + '.';
    }
    return 'No upcoming games found for the ' + (team.displayName || shortName) + '.';
}

function run(args, ctx, callback) {
    var query = trim(args.team);
    if (!query) {
        callback({ ok: false, error: 'Which team?' });
        return;
    }
    searchTeam(query, function(searchErr, team) {
        if (searchErr) {
            callback({ ok: false, error: searchErr.message || 'I could not find that team.' });
            return;
        }
        http.getJson(scheduleUrl(team), {
            'Accept': 'application/json'
        }, 15000, function(err, status, text, json) {
            if (err) {
                callback({ ok: false, error: err.message || 'I could not reach the schedule.' });
                return;
            }
            if (status !== 200 || !json || !json.events) {
                callback({ ok: false, error: 'I could not load that team\'s schedule.' });
                return;
            }
            var offset = -(new Date()).getTimezoneOffset();
            var picked = pickEvents(json.events, team.id, Date.now(), offset);
            var text = replyText(team, picked);
            var fact = picked.today && picked.today.status !== 'Final' ? picked.today : picked.next;
            if (fact) {
                history.setTimeFact({
                    time: fact.time,
                    zone: eventTime.offsetLabel(offset),
                    local: fact.full
                });
            }
            log.info('sports.result', {
                team: team.displayName,
                today: picked.today,
                next: picked.next
            });
            callback({
                ok: true,
                text: text,
                data: {
                    team: team.displayName,
                    today: picked.today,
                    next: picked.next
                }
            });
        });
    });
}

exports.sports = {
    name: 'sports',
    description: 'A sports team\'s game schedule: whether they play today, the next game, or what time a game starts.',
    criteria: 'A sports team\'s game schedule: whether they play today, the next game, or what time a game starts. Use this when the user asks about the team\'s schedule, not when they ask to convert a time already given. For example "Do the New Orleans Pelicans have a game today?" or "When do the Lakers play next?"',
    fields: {
        team: {
            type: 'text',
            instructions: 'The sports team the user asks about, for example "New Orleans Pelicans", "Pelicans", or "Lakers".',
            acceptGrounded: true
        }
    },
    required: ['team'],
    requiresKeys: [],
    noSynthesis: true,
    thought: function() {
        return 'Checking the schedule...';
    },
    run: run
};

exports.searchTeam = searchTeam;
exports.pickEvents = pickEvents;
exports.replyText = replyText;
exports.scheduleUrl = scheduleUrl;
