/**
 * Decode the Clay Notes list value.
 *
 * The notes-list component writes an object with note ids to delete, grouped
 * item removals, and full-value edits ({id, title, content, items}) staged
 * from its per-note edit mode. Config pages from older builds wrote only a
 * bare array of note ids, so both shapes are accepted.
 *
 * An edit is a complete replacement: the phone merges nothing, so the parser
 * requires string title and content and an items array, and anything else is
 * dropped rather than risk wiping a field the page never meant to send.
 */

function emptyResult() {
    return { notes: [], items: [], edits: [] };
}

function asArray(value) {
    return Object.prototype.toString.call(value) === '[object Array]' ? value : [];
}

function readNoteIds(data) {
    var out = [];
    var ids = asArray(data.notes);
    for (var n = 0; n < ids.length; n++) {
        if (typeof ids[n] === 'string' && ids[n]) {
            out.push(ids[n]);
        }
    }
    return out;
}

function readItemGroup(group) {
    if (!group || typeof group.id !== 'string' || !group.id) {
        return null;
    }
    var items = [];
    var source = asArray(group.items);
    for (var j = 0; j < source.length; j++) {
        var item = source[j];
        if (typeof item === 'string' && item && items.indexOf(item) === -1) {
            items.push(item);
        }
    }
    return items.length ? { id: group.id, items: items } : null;
}

function readItemGroups(data) {
    var out = [];
    var groups = asArray(data.items);
    for (var g = 0; g < groups.length; g++) {
        var group = readItemGroup(groups[g]);
        if (group) {
            out.push(group);
        }
    }
    return out;
}

function cleanEditItems(list) {
    var out = [];
    for (var i = 0; i < list.length; i++) {
        var item = list[i];
        if (typeof item === 'string' && out.indexOf(item) === -1) {
            out.push(item);
        }
    }
    return out;
}

function readEdit(group) {
    if (!group || typeof group.id !== 'string' || !group.id) {
        return null;
    }
    if (typeof group.title !== 'string' || typeof group.content !== 'string') {
        return null;
    }
    return {
        id: group.id,
        title: group.title,
        content: group.content,
        items: cleanEditItems(asArray(group.items))
    };
}

function hasEdit(edits, id) {
    for (var i = 0; i < edits.length; i++) {
        if (edits[i].id === id) {
            return true;
        }
    }
    return false;
}

function readEdits(data) {
    var out = [];
    var groups = asArray(data.edits);
    for (var g = 0; g < groups.length; g++) {
        var edit = readEdit(groups[g]);
        if (edit && !hasEdit(out, edit.id)) {
            out.push(edit);
        }
    }
    return out;
}

function parseObject(data) {
    return {
        notes: readNoteIds(data),
        items: readItemGroups(data),
        edits: readEdits(data)
    };
}

function parse(value) {
    var out = emptyResult();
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
        out.notes = readNoteIds({ notes: data });
        return out;
    }
    if (!data || typeof data !== 'object') {
        return out;
    }
    return parseObject(data);
}

exports.parse = parse;
