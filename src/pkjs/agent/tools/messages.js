/**
 * Send a message through the Pebble app's built-in Beeper (Index) plugin.
 *
 * The plugin owns the approved contacts and the network Beeper uses. This tool
 * only passes the spoken recipient and the message text.
 */

var messages = require('../../lib/messages');

function run(args, ctx, callback) {
    messages.send({
        recipient: args && args.recipient,
        text: args && args.text
    }, callback);
}

exports.sendMessage = {
    name: 'send_message',
    description: 'Send a message through Beeper.',
    criteria: 'Send a text or chat message now through Beeper. Use for "text Sarah", "message Mom", or "send a message to ...". Only use this when the user explicitly asks to send a message. Do not use it to read messages, to tell the user something ("tell me the weather"), or for a reminder.',
    fields: {
        recipient: {
            type: 'text',
            acceptGrounded: true,
            instructions: 'The person or group to message, as the user named them, such as "Sarah", "Mom", or "the team chat".'
        },
        text: {
            type: 'text',
            acceptGrounded: true,
            instructions: 'The exact message to send, without the command words. For "text Sarah that I am running late" use "I am running late". For "tell Mom happy birthday" use "happy birthday".'
        }
    },
    required: ['recipient', 'text'],
    requiresKeys: [],
    noSynthesis: true,
    thought: function() {
        return 'Sending the message...';
    },
    run: run
};
