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
        text: args && args.text,
        connection: args && args.connection
    }, callback);
}

exports.sendMessage = {
    name: 'send_message',
    description: 'Send a message through Beeper.',
    criteria: 'Send a text or chat message now through Beeper. Use for "text Sarah", "message Mom", "send a message to ...", "iMessage Sarah", or "send an SMS to Sarah". Only use this when the user explicitly asks to send a message. Do not use it to read messages, to tell the user something ("tell me the weather"), to call or email someone, or for a reminder. A phone call, video call, or email is not a message.',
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
        },
        connection: {
            type: 'text',
            acceptGrounded: true,
            instructions: 'Only when the user names the sending service, such as Beeper, iMessage, or SMS. Leave this null for "text", "message", "send a text", or when the user does not name a service.'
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
