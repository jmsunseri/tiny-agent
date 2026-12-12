# Tiny Agent

A voice-first AI assistant for Pebble, built with [Alloy](https://developer.repebble.com/guides/alloy/) and Poco. You open the app, see your recent conversation, press select, talk, and get a short text answer. Tiny can also set timers, alarms, and reminders, and keep notes.

| Emery (Pebble Time 2) | Gabbro (Pebble Round 2) |
| --- | --- |
| ![Tiny Agent on Emery](docs/emery.png) | ![Tiny Agent on Gabbro](docs/gabbro.png) |

## Features

- Conversation is the whole UI: no home screen, no menus, no cards.
- Right-hand accent bar with a microphone. **Select** starts dictation, **up/down** scrolls, **back** exits. While the phone is answering, the microphone becomes an **X**; **Select** cancels that request and restores the microphone for a new one.
- Dictation auto-sends; an optional Clay toggle adds the system confirmation screen.
- Timers and alarms can run on the watch with wakeups or, independently for each kind, in the phone's clock app. The Clay toggles choose the default for each kind, and saying "on my watch" or "on my phone" overrides that default for one timer or alarm. Reminders are timeline pins inserted by the phone, with an optional copy to the reminder destination chosen in the Pebble app's Index Agent.
- Tool results are plain text: no timer widgets, weather cards, maps, or images.
- Short replies vary: acknowledgements, deletions, refusals and failures each pick one of ten one-liners by the last digit of the millisecond timestamp, so the same action does not always read the same way.
- Search snippets and final replies are sanitized: HTML entities such as `&amp;`, tags, and repeated whitespace never reach the watch.
- Ambiguous language is resolved before a tool is chosen. “Today” becomes the user’s local day as an absolute UTC window, not a date string, and only the prior turns that matter are carried forward.
- Next-event questions are a mode of web search, not a separate tool: Brave finds the schedule, the shared page reader reads either its `schema.org` Event data or the visible schedule table, and the answer names the opponent or performer in local time. Pages that block CORS or publish no readable schedule fall back to the search-snippet path, which rejects event times that have already passed.
- “What’s coming up?” reads one fused agenda: the reminders Tiny keeps, plus the events the Pebble app already syncs through its built-in Calendar plugin, merged in time order. Naming the calendar still includes reminders; only an explicit “reminders” request narrows the list to reminders. Calendar locations are omitted from the list to keep it short; a question about one specific event shows its location unedited. A specific event is matched against calendar titles with the same token matcher used for notes, in any script; if more than one matches, the watch asks which one. Multiple items are separated by “•”. The calendar source covers the near future (about a week).
- The **Location services (Alpha)** option on Setup tells you where you are and finds businesses near you, with walk or drive times, such as “Starbucks is 131 m away @ 123 Main St, 2 min walk.” A current-location answer uses the nearest Google Maps business address within 100 m, then falls back to that address’s city. It uses your current location only; places and addresses use Google and routes use OSRM/OpenStreetMap. It may break or become unavailable at any time.
- Follow-ups reuse the event that was just answered. “Who are they playing?” and “Where is it?” are read from the stored search results with one extraction — no second search and no chat model. If Cloudflare is rate limiting, the turn stops with a short message instead of spending more calls.
- Unit conversions stay deterministic: Clairic extracts the amount and unit names, then a local table does the arithmetic. “5 miles to km”, “how many cups in a gallon”, and “72F in C” are answered without the chat model.
- “Find my phone” rings the phone through the Pebble app’s built-in Find My Phone source. The phone stops by itself after about a minute, or say “stop ringing my phone”.
- Send messages through the Pebble app’s built-in **Beeper (Index)** plugin. Tiny remembers the contact name last used for each person. Approve contacts in the plugin’s settings first; unapproved recipients are refused rather than guessed. Beeper (Index) cannot send from the watch on iPhone yet.
- Control lights, locks, thermostats, speakers, scenes, and routines through installed **Hue**, **Google Home**, or **Home Assistant Bridge** plugins. Tiny builds a catalog from the plugins’ device sources, then uses Clef to choose the device and action and Clairic to extract values.
- Theme colours and a font-size override in Clay, an Index Integration section with the optional notes and reminder copies plus the phone timer/alarm toggles, an inactivity auto-close dropdown (Never, 1, 5, 15, or 60 minutes), plus a Notes tab with structured notes — a title, optional prose, and a list of items — most recently changed first, per-note and per-item deletion, per-note manual editing, and an optional AI cleanup toggle.
- A reply flashes the backlight the way an incoming notification does. The watch's own settings decide everything: nothing lights while the backlight is switched off, the ambient light sensor keeps it dark in a bright room, and the flash uses your brightness and lasts your timeout.

## A faster agent loop: resolve, route, extract, act, answer

Most assistants send every request to a large language model and wait for it to generate tokens. Tiny Agent splits the turn into five jobs, and only the last one uses a traditional LLM:

1. **Resolve the language.** Clef decides whether the request contains a relative phrase such as “today”, “tomorrow”, or “next”, a place such as “here”, or a reference such as “that” or “the game” that must be resolved before a tool is chosen. When it does, Clairic extracts the grounded window, date, place, reference, topic and target. The engine turns the window into absolute UTC instants and builds one precise search query per date in the window. “Today” becomes a range of instants, not a single date string.
2. **Route with Clef.** The router receives the resolved facts and selected context, plus a schema with one `choice` question listing every tool. Clef returns a probability for each option in a single parallel pass.
3. **Extract the arguments with Clairic.** For the chosen tool, the phone sends the state and a schema of typed fields. Clairic returns one typed value per field — a text span, a number, a date, a time, a duration — with `confidence` and `p_null`.
4. **Act and check.** The phone runs the tool. For web results, a second Clef call decides whether the result is sufficient, which result contains the answer, and what to do next: answer, search the next date in the window, use the conversation, or ask for clarification.
5. **Answer.** Deterministic tool calls — timers, alarms, weather, the reminders/calendar agenda, unit conversions — reply from a template without invoking the LLM. Open-ended and web-synthesis requests go to the chat model. A yes/no question about an event inside the resolved window is answered directly from the local time fact, without a model call. Requests that need more than one tool are rejected early with a short refusal such as “One thing at a time.” Notes are saved locally first, so the acknowledgement lands before the optional cleanup or update model finishes. The resolver’s facts pass is skipped for every routed tool that extracts its own arguments and never reads the resolved facts (timers, alarms, notes, messages, reminders, and the other deterministic actions), since extraction reads times and arguments from the prompt itself — one sequential model call fewer before the reply.

Clef and Clairic are **System One** models: they read the input once and answer in a single parallel pass, instead of generating one token at a time like a System Two LLM. That is what makes “set a timer for ten minutes” or “what’s the weather in Paris?” feel immediate. The core idea is that a tool call is a decision plus a typed extraction, not a generation — so the expensive model is reserved for the cases that actually need reasoning or prose.

The extraction is deliberately generic: `answer` is an answer span, and `time`/`zone`/`date` are optional time facts. Web search has one event-specific mode on top of that extraction — a schedule page, a future-only rule and local time — so the same path works for a concert, a rally, a flight, or a sports fixture.

The Clef gate and the post-tool controller are System One decisions. The resolver uses Clairic and deterministic date arithmetic, not the chat model. The chat model is reserved for the final answer, the time follow-up, and note cleanup.

### What are Clef and Clairic?

- **Clef** is Cloudflare's open-weight decision model. You give it a state and a schema of typed questions (`noul`, `choice`, or `score`), and it returns a calibrated probability for every allowed answer. Tiny Agent uses full `@cf/cloudflare/clef-2` for the pre-tool ambiguity gate, the router, and the post-tool controller; each user supplies their own Workers AI token, so the smaller `clef-flash` variant is not needed.
- **Clairic** is Cloudflare's System One extraction model. You give it a state and a schema of typed fields (`text`, `number`, `date`, `time`, `datetime`, `duration`, `list`, `estimate`, `forecast`), and it returns one typed value per field, plus `confidence` and `p_null`. It does not generate tokens: it reads the input in one pass and decodes each answer under the rules of its type. Tiny Agent uses `@cf/cloudflare/clairic` for tool arguments such as `what`, `when`, `query`, and `in_seconds`, and for the pre-tool window, place and reference facts.

The chat model is a normal System Two model. The dropdown lists all six: **Gemma 4 26B**, **Granite 4.0 H Micro**, and **GLM-4.7 Flash** on the free tier, plus **DeepSeek V4.1 Flash**, **Inkling 2 Small**, and **GLM 5.3** on Workers Paid. All are Cloudflare-hosted with zero data retention.

### Why Cloudflare?

Clef and Clairic are hosted on **Cloudflare Workers AI**, and the phone calls them directly through the Workers AI REST API. There is no separate inference server to run: one Cloudflare account and one API token cover the router, the extractor, and the chat model. That is why Tiny Agent uses Cloudflare rather than a generic LLM endpoint — the two System One models sit behind the same API as the LLM, and they are what make the fast path possible.

A **free Cloudflare account** includes **10,000 Neurons per day**, Cloudflare's GPU-compute unit, reset at 00:00 UTC. The fast path stays cheap: Clef and Clairic answer in a single pass and generate no output tokens, so a normal personal workload fits comfortably in the free allowance. Heavy use can hit the daily cap, at which point Workers Paid costs $0.011 per 1,000 Neurons above the free allowance. See the [Workers AI pricing page](https://developers.cloudflare.com/workers-ai/platform/pricing/) for current rates.

## Setup

1. Install the app on the watch and open it.
2. Open **Tiny Agent** settings in the Pebble mobile app.
3. On the **Setup** tab, enter your Cloudflare **Account ID** and a **Workers AI API token**. See [Create a Cloudflare Workers AI token](#create-a-cloudflare-workers-ai-token).
4. The app defaults to **Gemma 4 26B**. The **Language model** dropdown on the **Options** tab lists all six models: the free tier has Gemma 4 26B, Granite 4.0 H Micro, and GLM-4.7 Flash; the three marked **Paid Tier** (DeepSeek V4.1 Flash, Inkling 2 Small, and GLM 5.3) need a Workers Paid account. All six are Cloudflare-hosted with zero data retention.
5. Optionally add a **Brave Search API key** for better web search. Without one, web search uses free English Wikipedia. See [Set up web search](#set-up-web-search).
6. Optionally set **Close Tiny after inactivity** on the **Options** tab to **Never**, **1 min**, **5 min**, **15 min**, or **60 min**. It defaults to 5 minutes. The clock pauses while the settings page itself is open — the phone closes that page when the watch app exits — and starts again within about half a minute of the page closing, however it was closed. A confirmation question on the watch waits for your answer however long that takes, and dismissing an alarm that woke the app returns to the watch face.
7. Use **Save** at the bottom of the settings page to store your changes.

### Create a Cloudflare Workers AI token

1. Sign in to the [Cloudflare dashboard](https://dash.cloudflare.com/) and open **Workers AI**.
2. Select **Use REST API**.
3. Select **Create a Workers AI API Token**.
4. Review the prefilled permissions, then select **Create API Token**.
5. Copy the API token.
6. Copy your **Account ID** from the same page.
7. Paste the account ID and token into Tiny Agent's **Setup** tab and select **Save**.

The token is only used for Workers AI calls. Keep it in the phone's local storage; it is never committed to the repo.

### Set up web search

Web search works in two modes:

- **Without a key:** Tiny searches English Wikipedia for free. Wikipedia is good for encyclopedic facts, not current news. If nothing comes up, Tiny tells you it searched Wikipedia and suggests adding a Brave key.
- **With a Brave key:** Tiny uses Brave Search only. If Brave fails or returns nothing, Tiny reports that no results were found rather than searching Wikipedia.

#### Create a Brave Search API key (optional)

1. Create an account at [api-dashboard.search.brave.com/register](https://api-dashboard.search.brave.com/register) and verify your email.
2. Open **Plans**, choose the **Search** plan, and activate it. Brave requires a card; set the prepay amount to **$0** if you only want the included free credit.
3. Open **API Keys**, select **Add API Key**, give it a name such as "Tiny Agent", and copy the key.
4. Optionally set a **Usage limit** and a usage alert in the dashboard.
5. Paste the key into Tiny Agent's **Setup** tab and select **Save**.

Each Brave plan includes **$5 in free credits every month**, about 1,000 Search requests. Brave does not offer a standalone free plan, and a card is required to activate one.

The API tokens and the full transcript stay in the phone's local storage. The watch caches the last two messages so the conversation page is never empty on launch, then re-syncs the authoritative last five exchanges from the phone, along with the theme and pending timers and alarms.

## Build and test

```sh
npm install
npm test
pebble build
pebble install --emulator emery
pebble install --emulator gabbro
```

Targets: **emery** (Pebble Time 2) and **gabbro** (Pebble Round 2).

Logging is on during development. For a production bundle, turn it off at
build time:

```sh
TINY_AGENT_LOG=0 pebble build
```

The build writes `src/pkjs/agent/log-config.js` from that variable; it is
git-ignored, and a checkout without it defaults to logging on. CloudPebble
builds can set the same variable under PebbleKit JS Environment Variables;
`log.js` reads the inlined `process.env.TINY_AGENT_LOG` value when present.

### Model evaluation

`tools/eval/` reuses the app's own model registry, search payload and router to
compare models, reasoning levels and follow-up behaviour against the live APIs.
Credentials stay outside the repo; see `tools/eval/README.md`.

```sh
npm run eval:pairs     # follow-up pairs: fast control vs history
npm run eval:router    # where Clef sends each follow-up
npm run eval:multi     # mixed-action routing
npm run eval:weather   # weather day selection against live Clef/Clairic
npm run eval:nearby    # alpha nearby routing, extraction, live availability and attribution
npm run eval:directions # alpha walking/driving route summaries and follow-up travel modes
npm run eval:timer     # timer/alarm destinations, clock times, extraction and deterministic seconds
npm run eval:events    # event lookup: routing, future-only, local time, follow-ups
npm run eval:find-phone # Find My Phone routing, action extraction and phone bridge calls
npm run eval:smart-home # smart-home device catalog, Clef device/action, Clairic values and plugin calls
npm run eval:context   # context disclosure and payload budgets
npm run eval:e2e       # full agent turns with start-to-final-reply timing
npm run eval:dashboard # current eval reports and Cloudflare models
npm run eval:archive   # move old report versions into tools/eval/out/archive
npm run eval:notes     # note cleanup, edits and routing
npm run eval:notes:e2e # multi-turn note conversations through the agent loop
npm run eval:analyze   # table of the saved follow-up pair runs
npm run eval:preflight # old two-call vs combined preflight cost/decision compare
npm run eval:messages  # send-message routing and stubbed Beeper bridge calls
npm run eval:agenda    # fused agenda (reminders + calendar) against a seeded list
npm run eval:facts     # shadow fact-coverage report over a recorded e2e report (no model calls)
npm run eval:scopes    # e2e scope/anchoring subset
npm run eval:calc      # e2e calculation subset
npm run eval:score     # score one model on the chat-dependent slice (writes model-scores/)
npm run eval:judge     # Clef-judge rubric scores for free-form answers
npm run eval:notes:i18n # note edit/clear decisions across languages
npm run eval:clean     # preview (or --apply) pruning of archived reports and stale caches
npm run catalog        # Cloudflare model catalog (maintenance, not an eval)
```

`npm run eval:dashboard` writes `docs/eval-dashboard.html`, a self-contained
page for browsing the current eval prompts, responses and context traces. It
includes no archived runs or local paths. Open it directly or link it from
GitHub Pages. Evals use stable report names and move the previous report to
`tools/eval/out/archive/<name>-<creation-time>.<ext>` before writing a new one
(only the newest five archives per report are kept). Any runner can also be
invoked by name through the dispatcher, e.g. `npm run eval -- weather --dry`.

[Open the eval dashboard](https://jmsunseri.github.io/tiny-agent/eval-dashboard.html)

`npm run eval:e2e` runs the agent-facing prompts through the complete
`engine.runTurn` loop with real tools and chat. Each result reports wall-clock
time from prompt start to final reply, plus Clef, Clairic, chat and tool call
counts. Agent logs print by default, and the saved report includes a full step
trace for the dashboard drill-down.

## How it works

```
watch (Alloy/Poco)                    phone (PebbleKit JS)
┌──────────────────────┐             ┌─────────────────────────────────────────┐
│ conversation + mic   │  Prompt →   │ resolver → router → extractor → tool    │
│ dictation            │             │   window     context    controller      │
│ timers / wakeups     │  ← Reply    │                  → answer / template    │
│ last 5 exchanges     │  ← History  │ Cloudflare Workers AI · full transcript │
└──────────────────────┘             └─────────────────────────────────────────┘
```

- The watch is a thin client. It sends the dictation transcript as `Prompt` and renders `Reply`. If the user presses the X while the phone is working, it sends `Cancel` and drops the unanswered prompt.
- The phone keeps the authoritative transcript. The preflight reads the last eight turns within a 3,000-character budget, always keeping the newest exchange, to decide whether a request is relative or referential. When it is, the resolver selects the relevant exchange; only that selection reaches the router, extractor and chat. Clean and relative-only requests send no earlier turns downstream. The extractor gets the selected exchange only when the router marks the turn as a follow-up.
- Relative times are resolved before routing. “Today” becomes the user’s local day as a UTC range, so an event in another timezone is compared by instant, not by date string.
- Timer and alarm commands go from phone to watch over `Command`/`CommandResult`; the watch owns the wakeup.
- The watch sends timer completion events back to the phone so they land in the full history.
- If a reply arrives while the watch app is closed, the phone saves it and sends it on the next history sync.

### Important files

| Path | Purpose |
| --- | --- |
| `src/embeddedjs/main.js` | Poco conversation UI, dictation, phone bridge, wakeup timers |
| `src/c/ffi.c` | Exposes the watch's text-size preference to JavaScript |
| `src/c/mdbl.c` | Moddable machine heap and FFI wiring |
| `src/pkjs/index.js` | Clay page, agent entry point, history/settings/notes sync |
| `src/pkjs/agent/` | Agent engine, resolver, router, controller, extractor, tools, Cloudflare client |
| `src/pkjs/agent/resolver.js` | Pre-tool ambiguity detection, context selection and precise query |
| `src/pkjs/agent/time-window.js` | Relative words to absolute UTC windows |
| `src/pkjs/agent/controller.js` | Post-tool sufficiency, answer source and next action |
| `src/pkjs/agent/web-result.js` | Web-search result flow: focused result, fact extraction, time conversion and next-date search |
| `src/pkjs/lib/clay-config.js` | Setup / Options / Notes / About tabs |
| `src/pkjs/lib/notes.js` | Phone-side structured note store, title matching with an untitled-body fallback, caps, undo |
| `src/pkjs/lib/match.js` | Shared spoken-reference tokenizer, coverage scorer, and match thresholds for notes and agenda |
| `src/pkjs/lib/action-dialog.js` | Watch dialogs: propose a deletion, pick a note |
| `src/pkjs/lib/note-items.js` | Deterministic add/remove/replace instructions for note items |
| `src/pkjs/agent/index-feed.js` | Pebble Index plugin bridge for notes, reminders, and phone timers/alarms |
| `src/pkjs/lib/find-phone.js` | Find My Phone source subscription and ring/stop plugin actions |
| `src/pkjs/agent/tools/find-phone.js` | Ring/stop tool routed from “find my phone” requests |
| `src/pkjs/agent/tools/smart-home.js` | Unified smart-home tool for installed Hue, Google Home, and Home Assistant Bridge plugins |
| `src/pkjs/agent/smart-home.js` | Smart-home device catalog and Clef/Clairic device/action choice behind that tool |
| `src/pkjs/lib/notes-list.js` | Expandable Clay note list with title, prose, items, pending deletions, and per-note manual editing |
| `src/pkjs/lib/note-changes.js` | Decode the Clay Notes list value: whole-note deletions, item removals, and staged manual edits |
| `src/pkjs/agent/tools/notes.js` | Note tools, title inference, cleanup and update prompts, background reflow |
| `src/pkjs/agent/tools/reminders.js` | Reminder actions plus the fused agenda query (reminders + calendar) |
| `src/pkjs/lib/calendar.js` | One-shot read of the built-in Calendar plugin's `calendar/event` source |
| `src/pkjs/agent/tools/alarms.js` | Timer/alarm tools, clock-time duration calculation, and watch or phone destinations |
| `src/pkjs/agent/tools/calculate.js` | Deterministic arithmetic, unit-aware, with the `to` conversion clause |
| `src/pkjs/agent/tools/convert.js` | Unit table and conversion arithmetic used by the calculator (length, mass, volume, temperature, speed, area, time) |
| `src/pkjs/agent/geocode.js` | Shared Open-Meteo place lookup for weather |
| `src/pkjs/agent/route.js` | Walking/driving route distance and duration via OSRM |
| `src/pkjs/agent/tools/places.js` | Experimental current-location and nearby search, with Google Maps attribution |
| `src/pkjs/agent/tools/directions.js` | Deterministic walking/driving summary for a nearby or remembered place |
| `src/pkjs/lib/watch.js` | Phone → watch command bridge |
| `src/pkjs/lib/reminders.js` | Phone-side reminder list and timeline pins |
| `src/pkjs/actions/timeline.js` | Rebble timeline pin insertion/deletion |

## Adding a tool

A tool is one object in `src/pkjs/agent/tools/<name>.js`, registered once in `src/pkjs/agent/tools/index.js`. The pipeline is generic from there:

- `name`, `description` and `criteria` are what the router scores.
- `fields` describes what Clairic extracts. A required field carries its own `question`, so a missing value asks the user without a central question table.
- `run(args, ctx, callback)` owns the work and returns `{ ok, text, data }`.
- `formatResult(result, args, ctx)` returns the deterministic `{ text, attribution }` for the fast path. A tool without it falls back to `result.text`.
- `requiresKeys` / `requiresSetting` hide a tool when it cannot work. `available()` can hide a tool whose dependency appears at runtime, such as an installed plugin. `noRouter`, `noChat`, `noSynthesis` and `alwaysSynthesis` opt out of a pipeline stage.
- `earlyFinishOnSuccess` uses the tool's deterministic text as the final reply even when the chat fallback called the tool. This avoids a second model call just to produce an acknowledgement. Use it for action tools with a fixed acknowledgement, not for data queries that the chat model may need to reason over.
- Optional flow hooks keep special behaviour in the tool: `resolveArgs(ctx)` reuses already-resolved facts, `onExtractIssue(issues, ctx)` recovers from a bad extraction, `onFailure(result, ctx, args)` names another tool to try, and `resultFlow(ctx, tool, result, args, deps)` owns a multi-step result policy such as web search.

Tests live next to the tool (`test/<name>.test.js`). `test/tools-contract.test.js` checks every registered tool for unique names, valid fields, required-field questions and supported hooks.

## Notes

Say "make a note that...", "remember that...", or "jot this down" and Tiny saves the note on the phone and acknowledges it in a few words. After a reply, "save that to a note" saves the answer itself; a bare "make a note" with no content still asks what the note should say. Notes live in phone storage, most recently changed first, in the **Notes** tab in Clay. Each note has a title, optional prose content, and a list of items. Tap a note to expand the prose and items. Tap **Edit** on an expanded note to change its title, prose, and items one note at a time, and to delete items or the note itself; **Done** stages the change and **Cancel** discards it, and nothing applies until you tap **Save**.

- **Structure**: "make a grocery list with milk and eggs" becomes a note titled *Grocery list* with milk and eggs as separate items. A prose note keeps its wording in content. The cleanup model proposes the title, prose and items; a title the user dictated, or a list name recovered from the command ("make a shopping list"), wins over the model's suggestion.
- **Updating**: "add carrots to my grocery list" finds the matching note and appends carrots to its items. "Remove celery" removes that item. "Add carrots and remove celery" does both. Simple add/remove/replace instructions are applied deterministically without a rewrite, so the common case cannot turn into a duplicate note.
- **Manual edits**: In the Notes tab, **Edit** on an expanded note opens inputs for the title, prose, and each item, with a drag handle to reorder items and a field to add one. Only one note is edited at a time; **Done** stages the change for the next tap of Clay **Save**, and **Cancel** discards it (restoring any pending item deletions). An edit that would empty the note or exceed the character cap is refused in the editor, with the count shown while you type. The editor's right-aligned **Delete** marks the whole note pending deletion (**Save** applies it; re-enter the editor and tap **Keep** to undo). A manual edit snapshots the previous version, so voice “undo that last change” restores it, and it forwards a notes-app copy under the same rules as a voice edit when that option is on.
- **Emptying a list**: "clear my grocery list" removes every item and keeps the note, replying *Cleared*. Whether an instruction means empty-the-list is a Clairic question, not a word list, so it works in any language. Undo restores the items. A note with no title is only its items, so it cannot be emptied and kept; the reply says so rather than silently doing nothing.
- **References**: "add bread to that note", "add bread to the note", or just "add bread" use the most recently changed note. A named reference is matched against the note's title, and a note the user never titled is matched on its body instead; the items and prose of a titled note are not searched. If a named reference matches no title, or matches two notes about equally well, the watch asks which note to use, with a new note always among the choices; a reference that shares no word with any title creates a new note rather than guessing at an unrelated list.
- **Reading**: "what's on my grocery list?" replies with the note's title, prose and items on one line, items separated by commas so the text fits the watch. "Read my notes" lists the titles with a count, up to four of them; a note the user never titled is listed as its first few characters. "Read the last note" reads whichever note was changed most recently, which is a model decision rather than a phrase match, so it works in any language. A name in the request always wins over "the last note".
- **Languages**: titles are matched in any script. Chinese, Japanese and Korean have no spaces between words, so a title is indexed as single characters plus overlapping character pairs; accented Latin letters match their plain form, so "cafe" finds *Café*. Nothing about the match goes to a model, in any language.
- **Deleting**: "delete my grocery note" proposes the deletion on the watch first: **up/down** moves between **Keep** and **Delete**, **select** answers, and **back** keeps the note. A dialog that is declined, expired, or undelivered changes nothing. Deleting every note is a separate decision that the routing model is not allowed to make by phrase-matching: when the reference does not name a note, Clef is asked whether the request means every note and only a probability above 0.90 goes to the bulk path, which then asks on the watch ("Delete all 3 notes?", **Keep** selected). A failed model call, or a caller with no watch, deletes one note at most.
- **Complex edits**: reordering, changing a quantity, or rewriting prose uses the chat model. The model receives the structured note and returns the complete updated title, content and items. The updated note moves back to the top of the list.
- **Cleanup**: the **Use AI to clean up note text** toggle (on by default) removes fillers and false starts and resolves corrections such as "never mind, burgers instead". With it off, the extracted text is stored exactly as dictated. There is no regex-based text surgery either way.
- **Speed**: both creating and updating acknowledge immediately. Cleanup and complex updates run in the background. Simple item edits land at once. A failed update leaves the note unchanged and posts "I couldn't update your note, so it was left unchanged." into the conversation. Creating a note whose cleanup fails simply keeps the raw text.
- **Undo**: "undo that last change" restores the previous title, prose and items of the most recently changed note. It is one step deep; saying it twice redoes the change.
- **Notes app copy**: the **Also save a copy to my notes app** toggle (off by default) copies each new or updated note to the destination chosen in the Pebble app's **Index Agent** settings — Index Notes, Notion, Obsidian, Apple Notes, or an installed plugin. Clef still decides whether the note belongs in a notes app or the **Shopping** list. Shopping items are added individually through the installed Lists plugin, and an update sends only items that have not already copied successfully, so a failed copy is retried on the next update. Other notes are sent through the built-in Notes (Index) plugin without a destination, so the Pebble app routes them to the selected destination. That destination has no replace or delete action, so a copy is always a new note containing the complete text and deleting a local note leaves the remote copy alone. Only notes taken or changed while the option is on are copied. The first copy may ask for the **WriteIndexNotes** or **WriteIndexReminders** permission, and the Index feed must be enabled in the Pebble app.
- **Existing notes**: notes saved by the earlier plain-text version are converted on first load. A heading line such as "Groceries:" becomes the title and the following lines become items; a headingless list stays a list.
- **Capacity**: up to 200 notes, 2,000 characters per note across the title, prose and items. The least recently changed notes are pruned automatically when the 200-note limit is reached, and the Notes tab shows the current count. The tab renders the 50 most recently changed notes, stopping earlier if the page payload would grow too large for Clay's data URI; older notes stay on the phone and can be read by asking.
- **Offline**: notes are stored locally, but routing still goes through Cloudflare, so capturing a note needs the configured credentials and a network connection.

## Timers and reminders

- Up to 8 timers and alarms, with at least a minute between wakeups.
- Names are optional.
- **Timer until a clock time**: "set a timer for 8 am" uses a structured `mode=clock`, `ends_at`, and optional `minute`. Tiny computes the next occurrence of that local time, subtracts 2 seconds for the delay before the watch or phone starts the timer, and sends the resulting seconds. A duration such as "10 minutes" selects `mode=duration`, is used exactly as stated, and is not shortened.
- **Watch or phone**: the **Default: set timers on my phone instead of the watch** and **Default: set alarms on my phone instead of the watch** toggles are independent and off by default. They choose where an item goes when the request does not name a device. Saying "on my phone" or "on my watch" overrides the default for that one timer or alarm. The acknowledgement names a device only when the item went somewhere other than the default, so a plain timer reads "Timer set for 10 minutes." and an override reads "Timer set for 10 minutes on your phone." Each item runs in exactly one place: watch mode uses the watch UI, vibration and wakeup; phone mode opens the phone's clock app through the Pebble Index Agent. Phone timers and alarms are not listed or cancelled by Tiny, and the phone timer action has no title field, so a spoken timer name is not carried over.
- Phone alarms use the next occurrence of the selected clock time. Tiny refuses a phone alarm for a specific later date and points the user to the watch instead.
- Changing a toggle affects new items. Existing timers or alarms stay where they were created and are managed there; in phone mode Tiny does not read or cancel watch items of that kind.
- "Cancel that timer/alarm" cancels the most recent one of that type; reminders can also be deleted by voice.
- Timer completion shows the alarm alert, vibrates, and can launch the app if it was closed. Phone timers and alarms ring on the phone instead.
- Reminders are timeline pins inserted through the Rebble timeline service. The phone also keeps a local list for listing and deleting them. Timeline reminders close to the current time can arrive late, and Tiny warns when that applies.
- **Reminder app copy**: the **Also save reminders to my Pebble reminder app** toggle (off by default) also sends each new reminder to the destination chosen in the Pebble app's **Index Agent** settings — Index Reminders, Google Tasks, Apple Reminders, or an installed plugin. The timeline pin stays, so the reminder still arrives on time even when the destination does not notify (Google Tasks stores only a due date). The reminder destination has no delete action, so deleting a reminder in Tiny leaves the copied reminder alone. The Index feed must be enabled in the Pebble app.

## Find my phone

“Find my phone”, “ring my phone”, and “where’s my phone” ring the phone through
the Pebble app’s built-in Find My Phone source. The first request subscribes to
the source, which starts the ring; the plugin’s `ring` and `stop` actions
control it. “Stop ringing my phone” stops it, and the phone stops by itself after
about a minute. The app declares the optional `FindMyPhone` permission. If the
permission is refused or the installed Pebble app does not expose the source,
Tiny says the phone cannot be rung instead of failing the turn.

## Smart home

“Turn off the kitchen lights”, “dim the living room to 40%”, “set the thermostat
to 70”, “lock the front door”, and “activate movie night” go through the
installed smart-home plugin. Tiny does not store Hue, Google Home, or Home
Assistant credentials: install and configure the plugin in the Pebble app, and
the plugin keeps its own sign-in and settings. The tool stays hidden until at
least one of those plugins is installed.

1. **Build the catalog.** Tiny reads the Hue, Google Home, and Home Assistant
   Bridge device sources: `home/light`, `home/room_lights`, and
   `home/home_lights` from Hue; `home/device` and `home/automation` from Google
   Home; and `agent/entity` from Home Assistant Bridge. Each entry records its
   provider, id, name, room, type, capabilities, and current state.
2. **Choose the device and action with Clef.** The request and the catalog are
   sent to Clef with two questions: which device, and what action. Clef sees
   every device’s provider, room, type, capabilities, and state, so two devices
   with the same name are still distinct by provider. There is no word or regex
   matching against device names. If the chosen action is not supported by the
   chosen device, a repair Clef call offers only that device’s supported actions
   plus a “none” option.
3. **Extract values with Clairic.** Brightness, colour temperature, volume, and
   thermostat setpoints are extracted by Clairic, including a thermostat unit
   and mode when the user names them.
4. **Call the plugin.** Hue receives `set_on` or `set_brightness` with the
   catalog’s item and instance id. Google Home receives the exact device id.
   Home Assistant Bridge receives the exact `entity_id` through `call_service`.
   Scenes, scripts, automations, locks, covers, and media controls use the same
   catalog-selected id.

- **Hue** supports on/off, toggle, brightness, status, and listing lights, rooms,
  and the all-lights group.
- **Google Home** supports on/off, toggle, brightness, colour temperature,
  volume, mute, locks, thermostats, media playback, scenes, and household
  automations.
- **Home Assistant Bridge** supports lights, switches, fans, locks, covers,
  thermostats, speakers, scenes, scripts, automations, and sensors for status.
- Offline Google Home devices and unavailable Home Assistant entities are left
  out of the control catalog. The device list marks each device `(on)`, `(off)`,
  or `(power unknown)` so a device that only reports volume is not mistaken for
  a powered-on device.
- The catalog is bounded at 200 devices to keep the Clef choice payload
  practical. Home Assistant controllable entities are placed before
  status-only entities so lights, locks, and thermostats survive the cap.
- If no device matches, or the chosen device cannot do the requested action,
  Tiny says so instead of guessing. A plugin that is installed but not signed in
  returns its own sign-in message; a refused permission points to the Pebble
  app’s permission page.
- The app declares the plugins’ read/control permissions and `InvokeAction`.
  The command itself is a deterministic plugin call; routing and the device and
  action decisions use Cloudflare Clef, and value extraction uses Clairic.

## Privacy and legal

AI processing is provided by Cloudflare Workers AI using the account and token you configure. Weather comes from Open-Meteo, web search from Brave Search when configured or Wikipedia otherwise, and reminders use the Rebble timeline service. Agenda questions read the reminders on the phone and the events the Pebble app already syncs through its built-in Calendar plugin; the event text is sent to Cloudflare only when a chat-model answer is used. Notes stay on the phone; when cleanup or an update runs, the note text is sent to Cloudflare for that request and the original dictation is kept locally as a fallback. If the notes app copy option is on, a copy of each new or updated note is also passed to the Pebble app, which saves it to the note destination you chose in the Index Agent settings. If the reminder app copy option is on, each new reminder is passed to the Pebble app and saved to the reminder destination chosen there. If a timer or alarm is set to use your phone, the Pebble app opens your phone's clock app to create it. If the experimental **Location services (Alpha)** option is on, a current-location request sends your phone's location to Google to describe where you are, a nearby request sends your location and search term to Google, and a directions request also sends your location and destination to the public OSRM/OpenStreetMap routing service. These replies show a “courtesy Google Maps” note. OpenStreetMap data is © OpenStreetMap contributors and is available under the Open Database License. That feature may be broken or throttled at any time. See the **About** tab in Clay for the full legal text.

The agent engine is adapted from [Bobby, the Rebble AI Assistant](https://github.com/jmsunseri/bobby-assistant), Copyright 2025 Google LLC, under the Apache License 2.0. See `LICENSE` and `NOTICE`.
