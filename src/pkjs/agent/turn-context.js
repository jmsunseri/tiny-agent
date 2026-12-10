/**
 * The per-turn context object and the cancellation plumbing around it.
 *
 * `createTurnContext` is the one place that lists every field a turn's
 * stages may read or write. The engine fills the fields in as stages
 * complete (resolution, routing); tools and result flows must not add
 * fields of their own - per-tool progress belongs in local state or on
 * the tool result itself (see web-result.js).
 */

var settings = require('./settings');
var history = require('./history');
var promptState = require('./prompt-state');
var log = require('./log');

// A cancelled turn keeps running only until the request it already started
// returns, but it must not append a late answer or run another tool. The
// guarded callback that runTurn hands every stage carries the flag.
function cancelled(callback) {
    return !!(callback && typeof callback.cancelled === 'function' && callback.cancelled());
}

// Internal stages often hand their result to a small wrapper instead of the
// guarded callback. The wrapper must carry the same cancellation flag or the
// stage would keep going after the watch cancels.
function linkCancelled(callback, wrapper) {
    if (callback && typeof callback.cancelled === 'function') {
        wrapper.cancelled = callback.cancelled;
    }
    return wrapper;
}

function isCancelled(opts) {
    return !!(opts && typeof opts.isCancelled === 'function' && opts.isCancelled());
}

function createTurnContext(opts) {
    opts = opts || {};
    var ask = typeof opts.ask === 'function' ? opts.ask : null;
    return {
        units: settings.getUnits(),
        language: settings.getLanguage(),
        prompt: String(opts.prompt || ''),
        resolvedPrompt: '',
        notify: typeof opts.notify === 'function' ? opts.notify : function() {},
        // Optional watch dialog. Tools check for it, so a headless caller (the
        // evals, unit tests) keeps the no-dialog behaviour. A cancelled turn
        // answers its own question as declined instead of opening one.
        ask: ask ? function(action, reply) {
            if (isCancelled(opts)) {
                reply({ key: 'cancel' });
                return;
            }
            ask(action, reply);
        } : null,
        // Stages that write remembered facts can check this before finishing
        // late, so a stopped turn never leaves facts behind for the next one.
        cancelled: function() {
            return isCancelled(opts);
        },
        locationError: null,
        // The turn's position snapshot: set at turn start when a ready
        // cached fix exists, or when the fix started at turn start lands.
        // Tools read it through util.withPosition, never `location`
        // directly, so they join the turn's fix instead of starting one.
        position: null,
        locationPending: false,
        whenPosition: null,
        relevantContext: '',
        usePrior: false,
        timeWindow: null,
        searchQueries: [],
        resolvedFacts: null,
        polar: false,
        targetKind: '',
        previousPlan: null,
        factPlan: null,
        extractState: '',
        cleanState: ''
    };
}

// A small model can occasionally echo the tool payload instead of answering.
// The watch must never read raw JSON, so a final reply that looks like our
// result envelope is replaced with a short readable fallback.
function looksLikeToolPayload(value) {
    var text = String(value || '').replace(/^\s+|\s+$/g, '');
    if (!text || (text.charAt(0) !== '{' && text.charAt(0) !== '[')) {
        return false;
    }
    return /"(?:results|evidence|error|query|description|title)"\s*:/.test(text);
}

// A cancelled turn keeps running only until the request it already started
// returns, but it must not append a late answer or run another tool. The
// guarded callback that runTurn hands every stage carries the flag.
function cancelled(callback) {
    return !!(callback && typeof callback.cancelled === 'function' && callback.cancelled());
}

// Internal stages often hand their result to a small wrapper instead of the
// guarded callback. The wrapper must carry the same cancellation flag or the
// stage would keep going after the watch cancels.
function linkCancelled(callback, wrapper) {
    if (callback && typeof callback.cancelled === 'function') {
        wrapper.cancelled = callback.cancelled;
    }
    return wrapper;
}

function finish(text, callback, attribution) {
    if (cancelled(callback)) {
        return;
    }
    var clean = promptState.truncate(text);
    if (looksLikeToolPayload(clean)) {
        log.warn('reply.json', { length: clean.length });
        clean = 'I found some information but could not put it into an answer. Try asking in a simpler way.';
    }
    var credit = String(attribution || '').replace(/^\s+|\s+$/g, '');
    history.append('assistant', clean, credit);
    callback(null, clean, credit);
}

function warnAndDone(message, callback) {
    if (cancelled(callback)) {
        return;
    }
    var clean = promptState.truncate(message);
    history.append('assistant', clean);
    callback(null, clean);
}

// A system call that missed its deadline has already spent far more than the
// turn can afford. The chat fallback would start another model call with its
// own thirty-second request timeout, so a timeout ends the turn instead of
// being retried somewhere else.
function isDeadline(err) {
    return !!(err && err.code === 'deadline');
}

exports.createTurnContext = createTurnContext;
exports.cancelled = cancelled;
exports.linkCancelled = linkCancelled;
exports.looksLikeToolPayload = looksLikeToolPayload;
exports.finish = finish;
exports.warnAndDone = warnAndDone;
exports.isDeadline = isDeadline;
