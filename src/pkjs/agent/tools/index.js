/**
 * Tool registry shared by the fast path and the chat fallback.
 */

var settings = require('../settings');
var log = require('../log');
var time = require('./time');
var convert = require('./convert');
var calculate = require('./calculate');
var alarms = require('./alarms');
var reminders = require('./reminders');
var notes = require('./notes');
var weather = require('./weather');
var events = require('./events');
var websearch = require('./websearch');
var places = require('./places');
var directions = require('./directions');
var findPhone = require('./find-phone');
var messages = require('./messages');
var smartHome = require('./smart-home');

var TOOLS = [
    time,
    convert,
    calculate,
    alarms.setTimer,
    alarms.setAlarm,
    alarms.getTimers,
    alarms.getAlarms,
    alarms.cancelTimer,
    alarms.cancelAlarm,
    findPhone.findPhone,
    messages.sendMessage,
    smartHome.smartHome,
    reminders.setReminder,
    reminders.getReminders,
    reminders.deleteReminder,
    notes.saveNote,
    notes.updateNote,
    notes.getNotes,
    notes.deleteNote,
    notes.undoNote,
    weather.weather,
    events.events,
    websearch.websearch,
    places.location,
    directions.directions
];

var CHAT_CRITERIA = 'Open-ended conversation, explanations, advice, translations, phone calls, video calls, FaceTime, email, or anything that no tool handles.';
var MULTI_CRITERIA = 'The request asks for more than one action or tool, for example a timer and the weather.';

function keyPresent(name) {
    if (name === 'BRAVE_API_KEY') {
        return !!settings.getBraveKey();
    }
    return !!settings.getString(name, '');
}

function isAvailable(tool) {
    // Some tools depend on a plugin or device that appears at runtime. Their
    // own check keeps the router and chat model from offering a dead action.
    if (typeof tool.available === 'function' && !tool.available()) {
        return false;
    }
    var required = tool.requiresKeys || [];
    for (var i = 0; i < required.length; i++) {
        if (!keyPresent(required[i])) {
            return false;
        }
    }
    if (tool.requiresSetting &&
        !settings.getBoolean(tool.requiresSetting, false)) {
        return false;
    }
    return true;
}

exports.available = function() {
    var out = [];
    for (var i = 0; i < TOOLS.length; i++) {
        if (isAvailable(TOOLS[i])) {
            out.push(TOOLS[i]);
        }
    }
    return out;
};

// Lookups that must ignore availability. Templates and tests use this to
// format a tool result even when its key or setting gate is off.
exports.find = function(name) {
    for (var i = 0; i < TOOLS.length; i++) {
        if (TOOLS[i].name === name) {
            return TOOLS[i];
        }
    }
    return null;
};

exports.get = function(name) {
    var tool = exports.find(name);
    return tool && isAvailable(tool) ? tool : null;
};

exports.criteria = function() {
    var available = exports.available();
    var criteria = {};
    for (var i = 0; i < available.length; i++) {
        // A tool can be chat-only: the router never sees it, but chatTools()
        // still offers it to the chat model.
        if (available[i].noRouter) {
            continue;
        }
        criteria[available[i].name] = available[i].criteria;
    }
    criteria.chat = CHAT_CRITERIA;
    criteria.multi = MULTI_CRITERIA;
    return criteria;
};

function propertySchema(spec) {
    if (!spec) {
        return { type: 'string' };
    }
    var out = {
        description: spec.instructions || ''
    };
    if (spec.type === 'number') {
        out.type = 'number';
    } else if (spec.type === 'list') {
        out.type = 'array';
        out.items = { type: 'string' };
    } else if (spec.type === 'datetime') {
        out.type = 'string';
        out.format = 'date-time';
    } else if (spec.type === 'enum') {
        out.type = 'string';
        if (spec.enum) {
            out.enum = spec.enum;
        }
    } else {
        out.type = 'string';
    }
    return out;
}

function toolSchema(tool) {
    var properties = {};
    var fields = tool.fields || {};
    for (var field in fields) {
        if (fields.hasOwnProperty(field)) {
            properties[field] = propertySchema(fields[field]);
        }
    }
    return {
        name: tool.name,
        description: tool.description,
        parameters: {
            type: 'object',
            properties: properties,
            required: tool.required || []
        }
    };
}

exports.chatTools = function() {
    var available = exports.available();
    var schemas = [];
    for (var i = 0; i < available.length; i++) {
        // Some tools are only for the router's fast path. Offering them to
        // the chat model lets a failing page read loop for every round.
        if (available[i].noChat) {
            continue;
        }
        schemas.push(toolSchema(available[i]));
    }
    return schemas;
};

exports.execute = function(name, args, ctx, callback) {
    var tool = exports.get(name);
    if (!tool) {
        callback({ ok: false, error: 'That tool is not available.' });
        return;
    }
    log.info('tool.execute', { name: name, args: args });
    try {
        tool.run(args || {}, ctx, function(result) {
            if (!result || typeof result.ok === 'undefined') {
                callback({ ok: false, error: 'The tool returned nothing.' });
                return;
            }
            log.info('tool.result', { name: name, result: result });
            callback(result);
        });
    } catch (e) {
        log.error('tool.exception', e);
        callback({ ok: false, error: 'The tool failed: ' + e.message });
    }
};

exports.thought = function(name) {
    var tool = exports.get(name);
    if (tool && tool.thought) {
        return tool.thought();
    }
    return 'Working on it...';
};

exports.all = TOOLS;
