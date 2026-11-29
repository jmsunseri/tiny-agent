/**
 * Typed access to the Clay settings.
 *
 * Everything the model needs is read from the phone's localStorage; the watch
 * only receives the small display subset in getWatchSettings().
 */

var models = require('./models');

var MODELS = models.MODELS;
var PAID_DEFAULT = models.PAID_DEFAULT;
var FREE_DEFAULT = models.FREE_DEFAULT;

var DEFAULTS = {
    CF_PAID_PLAN: false,
    CF_MODEL: PAID_DEFAULT,
    UNIT_PREFERENCE: '',
    VIBRATION: true,
    CONFIRM_TRANSCRIPT: false,
    NOTE_AI_CLEAN: true,
    FONT_OVERRIDE: 'system',
    themeBackground: '#FFFFFF',
    themeAccent: '#FF0000',
    themeUserText: '#0000AA',
    themeAgentText: '#AA0000'
};

function readSettings() {
    try {
        return JSON.parse(localStorage.getItem('clay-settings')) || {};
    } catch (e) {
        return {};
    }
}

function value(key) {
    var settings = readSettings();
    return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : DEFAULTS[key];
}

function normalizeHex(value, fallback) {
    var text = String(value == null ? '' : value).replace(/^\s+|\s+$/g, '');
    if (/^#[0-9a-fA-F]{6}$/.test(text)) {
        return text.toUpperCase();
    }
    if (/^[0-9a-fA-F]{6}$/.test(text)) {
        return '#' + text.toUpperCase();
    }
    return fallback;
}

function fontIndex(value) {
    if (value === 'small') return 0;
    if (value === 'medium') return 1;
    if (value === 'large') return 2;
    if (value === 'xlarge') return 3;
    return -1;
}

exports.MODELS = MODELS;
exports.PAID_DEFAULT = PAID_DEFAULT;
exports.FREE_DEFAULT = FREE_DEFAULT;
exports.DEFAULTS = DEFAULTS;
exports.getSettings = readSettings;
exports.getString = function(key, fallback) {
    var found = value(key);
    if (typeof found === 'undefined' || found === null) {
        return fallback || '';
    }
    return String(found);
};
exports.getBoolean = function(key, fallback) {
    var found = value(key);
    if (typeof found === 'undefined' || found === null) {
        return !!fallback;
    }
    return !(found === false || found === 0 || found === '0' || found === 'false');
};
exports.hasPaidPlan = function() {
    return exports.getBoolean('CF_PAID_PLAN', DEFAULTS.CF_PAID_PLAN);
};
exports.getModel = function() {
    return models.resolveForPlan(exports.getString('CF_MODEL', ''), exports.hasPaidPlan());
};
exports.getModelId = function() {
    return exports.getModel().id;
};
exports.getCloudflare = function() {
    return {
        accountId: exports.getString('CF_ACCOUNT_ID', '').replace(/\s+/g, ''),
        token: exports.getString('CF_API_TOKEN', '').replace(/\s+/g, ''),
        paid: exports.hasPaidPlan(),
        model: exports.getModelId()
    };
};
exports.hasCloudflareCredentials = function() {
    var cf = exports.getCloudflare();
    return !!(cf.accountId && cf.token);
};
exports.getBraveKey = function() {
    return exports.getString('BRAVE_API_KEY', '').replace(/\s+/g, '');
};
exports.getNoteCleanup = function() {
    return exports.getBoolean('NOTE_AI_CLEAN', DEFAULTS.NOTE_AI_CLEAN);
};
exports.getUnits = function() {
    var units = exports.getString('UNIT_PREFERENCE', '');
    return units === 'metric' || units === 'imperial' ? units : '';
};
exports.getLanguage = function() {
    return exports.getString('LANGUAGE_CODE', '');
};
exports.getWatchSettings = function() {
    return {
        background: normalizeHex(value('themeBackground'), DEFAULTS.themeBackground),
        accent: normalizeHex(value('themeAccent'), DEFAULTS.themeAccent),
        userText: normalizeHex(value('themeUserText'), DEFAULTS.themeUserText),
        agentText: normalizeHex(value('themeAgentText'), DEFAULTS.themeAgentText),
        font: fontIndex(String(value('FONT_OVERRIDE'))),
        confirm: exports.getBoolean('CONFIRM_TRANSCRIPT', DEFAULTS.CONFIRM_TRANSCRIPT),
        vibration: exports.getBoolean('VIBRATION', DEFAULTS.VIBRATION),
        configured: exports.hasCloudflareCredentials()
    };
};
