/**
 * Typed access to the Clay settings.
 *
 * Everything the model needs is read from the phone's localStorage; the watch
 * only receives the small display subset in getWatchSettings().
 */

var models = require('./models');

var MODELS = models.MODELS;
var FREE_DEFAULT = models.FREE_DEFAULT;

// The dropdown choices are the only auto-close values the app supports.
var AUTO_CLOSE_OPTIONS = [0, 1, 5, 15, 60];
var AUTO_CLOSE_DEFAULT = 5;

// Phone-only: the Clay page is open, so the watch must not idle out.
var CONFIG_OPEN_KEY = 'tiny-config-open';
// The page pings every five seconds; this is how much silence means it is gone.
var CONFIG_QUIET_MS = 20000;
var lastPagePing = 0;

var DEFAULTS = {
    CF_MODEL: FREE_DEFAULT,
    UNIT_PREFERENCE: '',
    VIBRATION: true,
    CONFIRM_TRANSCRIPT: false,
    NOTE_AI_CLEAN: true,
    SEND_INDEX_NOTES: false,
    SEND_INDEX_REMINDERS: false,
    NEARBY_ALPHA: false,
    TIMER_ON_PHONE: false,
    ALARM_ON_PHONE: false,
    AUTO_CLOSE_MINUTES: AUTO_CLOSE_DEFAULT,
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
exports.FREE_DEFAULT = FREE_DEFAULT;
exports.DEFAULTS = DEFAULTS;
exports.AUTO_CLOSE_OPTIONS = AUTO_CLOSE_OPTIONS;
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
exports.getModel = function() {
    return models.resolve(exports.getString('CF_MODEL', ''));
};
exports.getModelId = function() {
    return exports.getModel().id;
};
exports.getCloudflare = function() {
    return {
        accountId: exports.getString('CF_ACCOUNT_ID', '').replace(/\s+/g, ''),
        token: exports.getString('CF_API_TOKEN', '').replace(/\s+/g, ''),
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
exports.getIndexNotes = function() {
    return exports.getBoolean('SEND_INDEX_NOTES', DEFAULTS.SEND_INDEX_NOTES);
};
exports.getIndexReminders = function() {
    return exports.getBoolean('SEND_INDEX_REMINDERS', DEFAULTS.SEND_INDEX_REMINDERS);
};
exports.getTimerOnPhone = function() {
    return exports.getBoolean('TIMER_ON_PHONE', DEFAULTS.TIMER_ON_PHONE);
};
exports.getAlarmOnPhone = function() {
    return exports.getBoolean('ALARM_ON_PHONE', DEFAULTS.ALARM_ON_PHONE);
};
exports.getUnits = function() {
    var units = exports.getString('UNIT_PREFERENCE', '');
    return units === 'metric' || units === 'imperial' ? units : '';
};
exports.getLanguage = function() {
    return exports.getString('LANGUAGE_CODE', '');
};
exports.normalizeAutoClose = function(raw) {
    if (raw === '' || raw === null || typeof raw === 'undefined') {
        raw = DEFAULTS.AUTO_CLOSE_MINUTES;
    }
    var minutes = Number(raw);
    if (!isFinite(minutes)) {
        return AUTO_CLOSE_DEFAULT;
    }
    if (minutes <= 0) {
        return 0;
    }
    // Snap an old or hand-edited value to the nearest dropdown choice.
    var best = AUTO_CLOSE_DEFAULT;
    var bestDistance = Infinity;
    for (var i = 0; i < AUTO_CLOSE_OPTIONS.length; i++) {
        var option = AUTO_CLOSE_OPTIONS[i];
        var distance = Math.abs(option - minutes);
        if (distance < bestDistance) {
            bestDistance = distance;
            best = option;
        }
    }
    return best;
};
exports.getAutoCloseMinutes = function() {
    return exports.normalizeAutoClose(value('AUTO_CLOSE_MINUTES'));
};
/**
 * Whether the Clay settings page is open on the phone.
 *
 * Opening that page launches the watch app, and the phone app closes the page
 * when the watch app exits, so the watch must not idle out while someone is
 * reading it. The flag rides along in every Settings payload instead of being
 * a message of its own, so a lost message is repaired by the next sync.
 */
exports.setConfigOpen = function(open) {
    try {
        localStorage.setItem(CONFIG_OPEN_KEY, open ? '1' : '0');
    } catch (e) {
    }
};
exports.isConfigOpen = function() {
    try {
        return localStorage.getItem(CONFIG_OPEN_KEY) === '1';
    } catch (e) {
        return false;
    }
};
/**
 * The page said it is still on screen.
 *
 * This is the only evidence of the page being open that survives a back button:
 * the phone reports a close only when the page navigates back with data, so a
 * page left with the back button goes silent instead of saying goodbye.
 */
exports.noteConfigPageAlive = function() {
    lastPagePing = Date.now();
};
/** True once a page that had been pinging stops. A page that never pinged is never "gone". */
exports.isConfigPageGone = function() {
    if (!lastPagePing)
        return false;
    return Date.now() - lastPagePing > CONFIG_QUIET_MS;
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
        autoClose: exports.getAutoCloseMinutes(),
        configOpen: exports.isConfigOpen(),
        configured: exports.hasCloudflareCredentials()
    };
};
