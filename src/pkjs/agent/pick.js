/**
 * Pick one entry from a list using the millisecond clock.
 *
 * The clock advances every millisecond, so its low digits cycle evenly and no
 * random number generator is needed. The offset is `% list.length`, which
 * means a ten-item list lands on the timestamp's last digit and any other
 * length (three, four, seven) spreads the same way.
 *
 * `at` lets a caller pass an explicit timestamp, so tests and eval replays do
 * not race the clock.
 */

function timestamp(at) {
    return typeof at === 'number' && isFinite(at) ? at : Date.now();
}

exports.timestamp = timestamp;

// A position in [0, length).
exports.offset = function(length, at) {
    if (!length || length < 1) {
        return 0;
    }
    return Math.abs(Math.floor(timestamp(at))) % length;
};

// One entry, or an empty string when there is nothing to pick from.
exports.byTimestamp = function(list, at) {
    if (!Array.isArray(list) || !list.length) {
        return '';
    }
    return list[exports.offset(list.length, at)];
};
