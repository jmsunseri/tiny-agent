/**
 * Unified smart-home tool.
 *
 * One router choice covers the Hue, Google Home, and Home Assistant Bridge
 * plugins. The tool reads the installed plugins' device sources, then asks Clef
 * to choose the device and action and Clairic to extract the arguments. Each
 * plugin keeps its own credentials and settings.
 */

var smartHome = require('../../lib/smart-home');

exports.smartHome = {
    name: 'smart_home',
    description: 'Control smart-home devices through an installed Hue, Google Home, or Home Assistant Bridge plugin.',
    criteria: 'Control or read smart-home devices: lights, lamps, switches, plugs, fans, locks, covers, thermostats, speakers, scenes, scripts, or household automations. Use for "turn off the kitchen lights", "dim the living room to 40%", "set the thermostat to 70", "lock the front door", "open the blinds", "activate movie night", "is the garage light on?", or "what smart-home devices do I have?". Do not use for timers, alarms, reminders, notes, or ordinary conversation.',
    fields: null,
    required: [],
    requiresKeys: [],
    noSynthesis: true,
    available: smartHome.available,
    thought: function() {
        return 'Controlling your home...';
    },
    run: function(args, ctx, callback) {
        smartHome.run(args, ctx, callback);
    }
};
