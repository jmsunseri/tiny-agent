# Changelog

## Unreleased

- **Messaging:** send texts, iMessages, and chats through the Pebble app's
  Chat plugin when it is installed, or through the built-in Beeper (Index)
  plugin. Chat covers Beeper, WhatsApp, Telegram, Google Chat, iMessage and
  Android SMS; Beeper (Index) sends through Beeper on Android. Tiny remembers
  the route last used for each person and asks instead of guessing when a Chat
  name matches more than one chat. Adds the optional `InvokeAction` and
  `SendMessagesBeeper` permissions.
- **Find my phone:** ask Tiny to ring the phone through the Pebble app's
  built-in Find My Phone source, or say "stop ringing my phone". Adds the
  optional `FindMyPhone` permission, a deterministic tool, unit tests, and the
  `eval:find-phone` routing suite.

## 0.3.0 — 2026-12-04

- **Location services (Alpha, off by default):** current-location answers,
  nearby business search, and walking/driving directions, with a fixed
  source-attribution footer.
- **Alarm and timer alert theming:** alert screens follow the watch theme
  (background, text colour, accent icon) and scale their hints with the font
  size.
- **Phone timers and alarms:** optionally set timers and alarms on the phone
  instead of the watch. Phone timers and alarms ring on the phone and are not
  listed or cancelled by Tiny.
- **Notes and reminder forwarding:** optionally mirror notes and reminders to
  the notes and reminder destinations chosen in the Pebble app's Index Agent.
  Requires the Index Feed to be enabled in Pebble settings.
- **Settings screen improvements:** grouped Options sections, orange section
  headers, cleaner setup and help text, and per-item note deletion.
- Fix watch startup "memory full" error.

## 0.2.2

- Previous release.
