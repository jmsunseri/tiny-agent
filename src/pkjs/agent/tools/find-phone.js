/**
 * Ring the user's phone so they can find it.
 */

var findPhone = require('../../lib/find-phone');
var replies = require('../replies');

function run(args, ctx, callback) {
    var action = String((args && args.action) || findPhone.RING).toLowerCase();
    if (action === findPhone.STOP) {
        findPhone.stop(callback);
        return;
    }
    findPhone.ring(callback);
}

exports.findPhone = {
    name: 'find_phone',
    description: 'Ring the phone so it makes a sound and the user can find it.',
    criteria: 'Ring the user\'s own phone now so they can find it, or stop it ringing. Use for "find my phone", "ring my phone", "where is my phone", or "stop ringing my phone". This is not a phone call, a place, or a scheduled alarm.',
    fields: {
        action: {
            type: 'enum',
            enum: [findPhone.RING, findPhone.STOP],
            instructions: 'Use stop only when the user asks to stop the ringing. Use ring for every request to find, locate, or ring the phone.'
        }
    },
    required: [],
    requiresKeys: [],
    noSynthesis: true,
    earlyFinishOnSuccess: true,
    thought: function() {
        return replies.progress('Ringing your phone');
    },
    run: run
};