/**
 * Unified smart-home tool.
 *
 * One router choice covers the Hue, Google Home, and Home Assistant Bridge
 * plugins. The tool reads the installed plugins' device sources, then asks Clef
 * to choose the device and action and Clairic to extract the arguments. Each
 * plugin keeps its own credentials and settings.
 */

var smartHome = require('../../lib/smart-home');
var replies = require('../replies');

exports.smartHome = {
    name: 'smart_home',
    description: 'Control or read devices inside or attached to the user\'s home through an installed Hue, Google Home, or Home Assistant Bridge plugin.',
    criteria: 'Control or read devices inside or attached to the user\'s home or house. Use this whenever the request pairs an action with a device, room, or household system in or around the home, even if the device type is not named here. Examples include lights, lamps, switches, plugs, outlets, fans, locks, doors, garage doors, blinds, covers, thermostats, space heaters, sprinklers, speakers, TVs, displays, appliances, scenes, scripts, and household automations. Use when the request names a room, house, home, garage, porch, bedroom, kitchen, living room, hallway, or similar place and asks to turn something on or off, change it, lock or unlock it, open or close it, set a temperature or volume, run a scene or routine, or read its state. For example "turn off the kitchen lights", "turn on the TV", "open the garage door", "turn on the space heater", "dim the living room to 40%", "set the thermostat to 70", "lock the front door", "open the blinds", "activate movie night", "is the garage light on?", or "what smart-home devices do I have?". Do not use for timers, alarms, reminders, notes, car controls, phone settings, or ordinary conversation.',
    fields: null,
    required: [],
    requiresKeys: [],
    noSynthesis: true,
    earlyFinishOnSuccess: true,
    available: smartHome.available,
    thought: function() {
        return replies.progress('Controlling your home');
    },
    run: function(args, ctx, callback) {
        smartHome.run(args, ctx, callback);
    }
};