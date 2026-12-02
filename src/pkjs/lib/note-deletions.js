/**
 * Decode the Clay Notes list value.
 *
 * The notes-list component writes an object with note ids and grouped item
 * removals. Config pages from older builds wrote only a bare array of note
 * ids, so both shapes are accepted.
 */

function parse(value) {
    var out = { notes: [], items: [] };
    var data = value;
    if (typeof value === 'string') {
        if (!value) {
            return out;
        }
        try {
            data = JSON.parse(value);
        } catch (error) {
            return out;
        }
    }
    if (Object.prototype.toString.call(data) === '[object Array]') {
        for (var i = 0; i < data.length; i++) {
            if (typeof data[i] === 'string' && data[i]) {
                out.notes.push(data[i]);
            }
        }
        return out;
    }
    if (!data || typeof data !== 'object') {
        return out;
    }
    var ids = Object.prototype.toString.call(data.notes) === '[object Array]' ? data.notes : [];
    for (var n = 0; n < ids.length; n++) {
        if (typeof ids[n] === 'string' && ids[n]) {
            out.notes.push(ids[n]);
        }
    }
    var groups = Object.prototype.toString.call(data.items) === '[object Array]' ? data.items : [];
    for (var g = 0; g < groups.length; g++) {
        var group = groups[g];
        if (!group || typeof group.id !== 'string' || !group.id ||
            Object.prototype.toString.call(group.items) !== '[object Array]') {
            continue;
        }
        var items = [];
        for (var j = 0; j < group.items.length; j++) {
            var item = group.items[j];
            if (typeof item === 'string' && item && items.indexOf(item) === -1) {
                items.push(item);
            }
        }
        if (items.length) {
            out.items.push({ id: group.id, items: items });
        }
    }
    return out;
}

exports.parse = parse;
