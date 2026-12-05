/**
 * Send a message through the Pebble app's Chat plugin.
 *
 * The plugin owns the connections (iMessage, Beeper, WhatsApp, Telegram and
 * Android SMS), contact approvals and credentials. This tool only decides
 * which approved chat to use, then asks the plugin to send it.
 */

var messages = require('../../lib/messages');

function run(args, ctx, callback) {
    messages.send({
        recipient: args && args.recipient,
        text: args && args.text,
        connection: args && args.connection,
        chat: args && args.chat,
        chat_id: args && args.chat_id
    }, callback);
}

exports.sendMessage = {
    name: 'send_message',
    description: 'Send a message to a person or group.',
    criteria: 'Send a text, iMessage, or chat message now. Use for "text Sarah", "message Mom", "iMessage John", "send a WhatsApp to ...", or "send a Google Chat message to ...". Only use this when the user explicitly asks to send a message. Do not use it to read messages, to tell the user something ("tell me the weather"), to call or email someone, or for a reminder. A phone call, video call, or email is not a message.',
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
            instructions: 'Only when the user names the service to send with, such as SMS, iMessage, Beeper, WhatsApp, Telegram, or Google Chat. Leave this null for "text", "message", "send a text", or when the user does not name a service.'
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
