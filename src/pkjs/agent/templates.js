/**
 * Deterministic replies and clarification prompts shared by the fast path.
 *
 * Per-tool answer formatting lives on the tool itself (`tool.formatResult`), so a
 * new tool does not add a branch to this file. The formatter still accepts a
 * tool name for callers that only have the routed name.
 */

var text = require('./text');
var tools = require('./tools');
var replies = require('./replies');

function resolveTool(tool) {
    if (tool && typeof tool === 'object') {
        return tool;
    }
    if (typeof tool === 'string') {
        return tools.find(tool);
    }
    return null;
}

exports.forTool = function(tool, args, result, ctx) {
    var found = resolveTool(tool);
    if (found && typeof found.formatResult === 'function') {
        return found.formatResult(result || {}, args || {}, ctx || {});
    }
    if (result && result.text) {
        return { text: result.text };
    }
    return { text: replies.done() };
};

exports.clarification = function(tool, issues) {
    if (!issues || !issues.length) {
        return 'Could you give me a bit more detail?';
    }
    var issue = issues[0];
    var spec = issue.spec ||
        (tool && tool.fields && tool.fields[issue.field]) || {};
    // A field can carry several phrasings of the same question; pick one so the
    // same missing value does not always ask the same way.
    if (spec.questions && spec.questions.length) {
        return replies.pickFrom(spec.questions);
    }
    if (spec.question) {
        return spec.question;
    }
    if (tool && typeof tool.clarify === 'function') {
        var toolQuestion = tool.clarify(issue);
        if (toolQuestion) {
            return toolQuestion;
        }
    }
    if (spec.instructions) {
        return spec.instructions;
    }
    return 'Could you give me a bit more detail about ' + issue.field + '?';
};

exports.errorText = function(result) {
    if (result && result.error) {
        return result.error;
    }
    return replies.error();
};

exports.placeLabel = text.placeLabel;
