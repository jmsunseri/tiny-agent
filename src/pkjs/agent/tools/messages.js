/**
 * Send a message through the Pebble app's built-in Beeper (Index) plugin.
 *
 * The plugin owns the approved contacts and the network Beeper uses. This tool
 * only passes the spoken recipient and the message text.
 */

var messages = require('../../lib/messages');
var replies = require('../replies');

function run(args, ctx, callback) {
    messages.send({
        recipient: args && args.recipient,
        text: args && args.text,
        connection: args && args.connection
    }, callback);
}

exports.sendMessage = {
    name: 'send_message',
    description: 'Send a message through Beeper. Not for phone calls or email.',
    criteria: 'Send a text, SMS, iMessage, or chat message to a person now through Beeper. Use for "text Sarah", "message Mom", "send a message to ...", "iMessage Sarah", or "send an SMS to Sarah". Never for a phone call, video call, FaceTime, email, or mail. Not for reading messages, being told something ("tell me the weather"), or reminders.',
    fields: {
        recipient: {
            type: 'text',
            acceptGrounded: true,
            question: 'Who should I message?',
            questions: [
                'Who should I message?',
                'Message who?',
                'Who is it going to?'
            ],
            instructions: 'The person or group to message, as the user named them, such as "Sarah", "Mom", or "the team chat".'
        },
        text: {
            type: 'text',
            acceptGrounded: true,
            question: 'What should the message say?',
            questions: [
                'What should the message say?',
                'What is the message?',
                'What should I tell them?'
            ],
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
    earlyFinishOnSuccess: true,
    thought: function() {
        return replies.progress('Sending the message');
    },
    run: run
};