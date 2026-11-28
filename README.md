# Tiny Agent

A voice-first AI assistant for Pebble, built with [Alloy](https://developer.repebble.com/guides/alloy/) and Poco. You open the app, see your recent conversation, press select, talk, and get a short text answer. Tiny can also set timers, alarms, and reminders.

![Tiny Agent on Emery](docs/emery.png)

## Features

- Conversation is the whole UI: no home screen, no menus, no cards.
- Right-hand accent bar with a microphone. **Select** starts dictation, **up/down** scrolls, **back** exits.
- Dictation auto-sends; an optional Clay toggle adds the system confirmation screen.
- Quick launch starts dictation after the conversation is painted, so back from dictation returns to the conversation.
- Timers and alarms run on the watch with wakeups. Reminders are timeline pins inserted by the phone.
- Tool results are plain text: no timer widgets, weather cards, maps, or images.
- Theme colours and a font-size override in Clay, plus a full conversation history tab.

## Setup

1. Install the app on the watch and open it.
2. Open **Tiny Agent** settings in the Pebble mobile app.
3. On the **Setup** tab, enter your Cloudflare account ID and an API token with Workers AI access.
4. The app defaults to the **free plan** and **Gemma 4 26B**. Turn on **Workers Paid** to choose DeepSeek, Inkling, or GLM.
5. Optionally add a Brave Search API key. Use **Save** at the bottom of the settings page.
6. Use **Save and test connection** to check the credentials.

The token and the full transcript stay in the phone's local storage. The watch keeps the last five exchanges in memory and re-syncs them from the phone on launch, along with the theme and pending timers and alarms.

## Build and test

```sh
npm install
npm test
pebble build
pebble install --emulator emery
pebble install --emulator gabbro
```

Targets: **emery** (Pebble Time 2) and **gabbro** (Pebble Round 2).

## How it works

```
watch (Alloy/Poco)                    phone (PebbleKit JS)
┌──────────────────────┐             ┌──────────────────────────────┐
│ conversation + mic   │  Prompt →   │ router → extractor → tools   │
│ dictation            │             │ Cloudflare Workers AI        │
│ timers / wakeups     │  ← Reply    │ full transcript (Clay)       │
│ last 5 exchanges     │  ← History  │ reminders / timeline pins    │
└──────────────────────┘             └──────────────────────────────┘
```

- The watch is a thin client. It sends the dictation transcript as `Prompt` and renders `Reply`.
- The phone keeps the authoritative transcript. The model sees only the last two exchanges.
- Timer and alarm commands go from phone to watch over `Command`/`CommandResult`; the watch owns the wakeup.
- The watch sends timer completion events back to the phone so they land in the full history.
- If a reply arrives while the watch app is closed, the phone saves it and sends it on the next history sync.

### Important files

| Path | Purpose |
| --- | --- |
| `src/embeddedjs/main.js` | Poco conversation UI, dictation, phone bridge, wakeup timers |
| `src/c/ffi.c` | Exposes the watch's text-size preference to JavaScript |
| `src/c/mdbl.c` | Moddable machine heap and FFI wiring |
| `src/pkjs/index.js` | Clay page, agent entry point, history/settings sync |
| `src/pkjs/agent/` | Agent engine, router, extractor, tools, Cloudflare client |
| `src/pkjs/lib/clay-config.js` | Setup / Options / History / About tabs |
| `src/pkjs/lib/watch.js` | Phone → watch command bridge |
| `src/pkjs/lib/reminders.js` | Phone-side reminder list |
| `src/pkjs/actions/timeline.js` | Rebble timeline pin insertion/deletion |

## Timers and reminders

- Up to 8 timers and alarms, with at least a minute between wakeups.
- Names are optional.
- "Cancel that timer/alarm" cancels the most recent one of that type; reminders can also be deleted by voice.
- Timer completion adds a normal `Tiny:` line, vibrates, and can launch the app if it was closed.
- Reminders are timeline pins inserted through the Rebble timeline service. The phone also keeps a local list for listing and deleting them. Timeline reminders close to the current time can arrive late, and Tiny warns when that applies.

## Privacy and legal

AI processing is provided by Cloudflare Workers AI using the account and token you configure. Weather comes from Open-Meteo, search from Brave Search, and reminders use the Rebble timeline service. See the **About** tab in Clay for the full legal text.

The agent engine is adapted from [Bobby, the Rebble AI Assistant](https://github.com/jmsunseri/bobby-assistant), Copyright 2025 Google LLC, under the Apache License 2.0. See `LICENSE` and `NOTICE`.
