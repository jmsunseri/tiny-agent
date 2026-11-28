/**
 * Typed access to the Clay settings.
 *
 * Everything the model needs is read from the phone's localStorage; the watch
 * only receives the small display subset in getWatchSettings().
 */

var MODELS = [
    {
        id: '@cf/deepseek-ai/deepseek-v4.1-flash-1017',
        label: 'DeepSeek V4.1 Flash',
        paid: true
    },
    {
        id: '@cf/thinkingmachines/inkling-2-small',
        label: 'Inkling 2 Small',
        paid: true
    },
    {
        id: '@cf/zai-org/glm-5.3',
        label: 'GLM-5.3',
        paid: true
    },
    {
        id: '@cf/qwen/qwen3.8-27b',
        label: 'Qwen 3.8 27B',
        paid: false
    },
    {
        id: '@cf/google/gemma-4-26b-a4b-it',
        label: 'Gemma 4 26B',
        paid: false
    }
];

var PAID_DEFAULT = '@cf/deepseek-ai/deepseek-v4.1-flash-1017';
var FREE_DEFAULT = '@cf/google/gemma-4-26b-a4b-it';
var DEFAULT_EFFORT = 'low';

var DEFAULTS = {
    CF_PAID_PLAN: true,
    CF_MODEL: PAID_DEFAULT,
    CF_REASONING_EFFORT: DEFAULT_EFFORT,
    LOCATION_ENABLED: false,
    UNIT_PREFERENCE: '',
    VIBRATION: true,
    CONFIRM_TRANSCRIPT: false,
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

function modelById(id) {
    for (var i = 0; i < MODELS.length; i++) {
        if (MODELS[i].id === id) {
            return MODELS[i];
        }
    }
    return null;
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
exports.getModelId = function() {
    var paid = exports.hasPaidPlan();
    var chosen = modelById(exports.getString('CF_MODEL', ''));
    if (!chosen) {
        return paid ? PAID_DEFAULT : FREE_DEFAULT;
    }
    if (chosen.paid && !paid) {
        return FREE_DEFAULT;
    }
    return chosen.id;
};
exports.getReasoningEffort = function() {
    var effort = exports.getString('CF_REASONING_EFFORT', DEFAULT_EFFORT);
    return effort === 'none' || effort === 'low' || effort === 'high' ? effort : DEFAULT_EFFORT;
};
exports.getCloudflare = function() {
    return {
        accountId: exports.getString('CF_ACCOUNT_ID', '').replace(/\s+/g, ''),
        token: exports.getString('CF_API_TOKEN', '').replace(/\s+/g, ''),
        paid: exports.hasPaidPlan(),
        model: exports.getModelId(),
        effort: exports.getReasoningEffort()
    };
};
exports.hasCloudflareCredentials = function() {
    var cf = exports.getCloudflare();
    return !!(cf.accountId && cf.token);
};
exports.getBraveKey = function() {
    return exports.getString('BRAVE_API_KEY', '').replace(/\s+/g, '');
};
exports.getExchangeRateKey = function() {
    return exports.getString('EXCHANGE_RATE_API_KEY', '').replace(/\s+/g, '');
};
// Kept for the optional weather geocoder; not exposed in the Clay page.
exports.getMapboxToken = function() {
    return '';
};
exports.getUnits = function() {
    var units = exports.getString('UNIT_PREFERENCE', '');
    return units === 'metric' || units === 'imperial' ? units : '';
};
exports.getLanguage = function() {
    return exports.getString('LANGUAGE_CODE', '');
};
exports.isLocationEnabled = function() {
    return exports.getBoolean('LOCATION_ENABLED', DEFAULTS.LOCATION_ENABLED);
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
