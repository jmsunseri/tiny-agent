# Changelog

## 0.5.2 — 2026-12-19

- **“Tomorrow at 9” now lands tomorrow.** The extracted datetime’s date is
  a guess for relative days too (“tomorrow” guessed a date nine days back,
  “on Friday” guessed today), which the resolver facts-pass skip exposed.
  The clock tools (timer, alarm, reminder) now extract structured
  window/weekday/date fields in the same pass — read at near-full
  confidence — and `util.applyClockDate` turns them into the calendar day
  deterministically, preferring an already resolved window when one
  exists. The agenda and timer evals execute tomorrow/weekday cases.

- **Clock-time reminders no longer land at 11:11 for “eleven am”.** The
  extracted datetime’s minute is a low-confidence guess that can echo the
  hour or the current minute, and the extractor also guesses `in_seconds`
  for a clock time. `set_reminder` now declares the same structured
  `minute` and explicit `mode` (`duration`/`clock`) as the timer and alarm
  tools: the mode decides which field to trust, and the structured minute
  (0 when only an hour was named) overrides the datetime’s minute, so a
  spoken 11:11 still keeps its minutes. `applyMinute` is shared from
  `util.js`, and a tool-contract test requires every datetime tool to pair
  its datetime with a structured minute (and a seconds field only behind an
  explicit mode). The agenda eval now executes `set_reminder` cases for
  hour-only, spoken-minute, and relative times.

- **The resolver’s facts pass is skipped when the routed tool never reads
  it.** Deterministic tools that extract their own arguments (timers, alarms,
  notes, messages, reminders, and the other actions) — and multi-tool
  verdicts, which are rejected outright — no longer pay a sequential Clairic
  round trip for a resolved window/reference that is discarded. Typed
  extraction fields resolve relative times against the reference date
  themselves, so “remind me tomorrow …” needs no facts pass to find its
  time. Tools that consume the facts (`websearch`, `weather`, `get_agenda`,
  the time tool’s place reroute) and context-dependent requests still
  resolve. Async messages (`Error`) now append to the watch transcript
  without settling a pending turn, so a background note failure cannot drop
  the answer to the question asked after it.

- **Manual note editing in the Notes tab.** Expanding a note and tapping
  **Edit** opens inputs for its title, prose, and items — one note at a time —
  with a drag handle to reorder items, a field to add an item, and
  **Done**/**Cancel** to stage or discard the change. Edits apply on Clay
  **Save** alongside pending deletions, are refused if they would empty the
  note or exceed the character caps, snapshot the previous version for voice
  undo, and forward a notes-app copy like a voice edit when that option is on.

- **Opening hours are answered by the nearby place search.** Closing-time
  questions went to web search, which returns prose and no place record, so a
  follow-up such as "what's the address" had nothing to resolve against and
  fell back to the last nearby result (a different restaurant). The Maps search
  the location tool already fetches carries the hours in field 203: today's
  status line and seven pre-formatted day rows. `opening_hours` runs the same
  lookup as a list answer and returns only the closest match, printing the
  status line followed by today's own range when the status line does not
  already name it, so "what time does it open" no longer repeats the closing
  time. Both strings are shown verbatim, never parsed, and the reply carries
  the Google attribution.
- **Address and opening-hours follow-ups resolve the place just shown.**
  Questions such as "what's its address" or "what time does it close" name no
  place, but the place fact now keeps the hours, distance and metres alongside
  the name and street. The new `address` mode answers from that fact with no
  second search; both modes fall back to the resolver's reference, then to
  asking which place, and a query that repeats the name or search term still
  answers from the fact instead of searching again.
- **The DeepSeek V4.1 Flash 1214 snapshot is offered as a paid model.** The
  model picker in Clay now lists `@cf/deepseek-ai/deepseek-v4.1-flash-1214`
  beside the 1017 snapshot, with the same reasoning controls and completion
  budgets. The 1017 snapshot remains the paid default.

## 0.5.1 — 2026-12-12

- **The System One decision model is now Clef 2.** The pre-tool gate, router,
  and post-tool controller call `@cf/cloudflare/clef-2`. The eval judge and
  score metadata use the same model, so new rubric scores are not directly
  comparable with earlier ones.
- **A follow-up that needs a fact absent from the conversation now searches.**
  Clef 2 scored "How much smaller is Osaka?" as chat often enough that the
  router let the chat model answer from memory instead of looking up Osaka's
  population; Clef 1 had always searched. The router's tool question now says
  that a missing fact means `websearch`, not `chat`, and does not assume chat
  knows it. The follow-up routing probes route p1-p4 to websearch again, while
  mixed-action routing and the combined preflight are unchanged.

## 0.5.0 — 2026-12-11

- **Unit conversion is a mode of the calculator.** The standalone `convert` tool
  is gone. `calculate` already owned the unit table and the dimension
  arithmetic, so its expression grammar now takes a `to` (or `in`, `into`)
  clause: `1.7 mi to m` answers `1.7 mi = 2,735.9 m`. Conversions are chat-owned
  like the rest of the math — the chat model reads the request and writes the
  expression instead of Clairic extracting an amount and two unit names. That is
  the fix for spoken numbers, which the old path either errored on or truncated:
  for "how many meters is one point seven miles" Clairic returned the literal
  "one point seven" and the tool failed closed with "I couldn't read the
  amount", and it silently returned 2 for "two point five", 10 for "a hundred"
  and 0 for "nought point five". The cost is the fast path: a conversion now
  takes a chat round (1.2-4.2 s measured across runs) instead of Clef plus
  Clairic (about 0.9 s). `convert.js` is a unit library only, `eval:convert` and
  its checker are gone, and the `calc-convert-*` cases in `eval:calc` require the
  `calculate` call so a right answer typed from memory still fails.
- **The watch re-bounds what the phone sends, and an unchanged settings sync
  no longer re-lays-out.** `handleHistoryItem` now requires a whole-number
  index inside the declared total (a huge phone-supplied index previously
  left a sparse array whose length the done handler then iterated) and caps
  text/attribution exactly like the append path; dialog titles/labels and
  timer texts are capped at the display side too. The phone-side code
  already guarantees these bounds; the watch no longer trusts them, at a
  cost of a few dozen archive bytes. The same pass removes the duplicate
  history-cache save in `sendPrompt`, raises the silent 200-page pagination
  guard to a 1000-page backstop (wide-glyph text at 28 pt on Emery could
  actually reach 200), and makes a settings sync whose effective font size,
  theme colours and hint visibility are unchanged skip the font rebuild and
  full relayout it used to pay on every launch and config-page close. A
  faster measuring layout was tried and reverted before release: it grew
  the XS archive by ~3.1 KB and pushed the modelled hardware startup margin
  below its floor — the drawing was proven identical, but on a watch with
  this little heap, archive bytes are worth more than measuring speed. The
  before/after draw-call harness built for that comparison ships as
  `tools/ui-preview/layout-check.mjs` (`pnpm test:watch`).


- **Web fact extraction is bounded per turn.** The time-facts path walked up to
  five controller-ranked candidates per search cycle, each a serial Clairic
  call, and re-searches and the page read spent the same again. It now attempts
  only the top two candidates per cycle and at most four fact extractions in
  the whole turn, page read included; past that the existing fallbacks take
  over (next date query, the page, then synthesis from the focused result,
  whose payload still contains every candidate). The common case is unchanged:
  the first acceptable candidate still ends the loop after one call.

- **Resolved turns no longer pay for the router twice.** The resolver's Clef
  call already chose the tool, so the engine now reuses that decision after
  the Clairic facts pass and re-routes only when the facts contradict it (a
  low-confidence chat verdict, a context need the router said was unused, or
  a place on a clock-time question). Weather reuses a place the resolver
  actually found instead of re-extracting its one field.

- **A reply flashes the backlight, using the watch's own settings.** The turn's
  answer lights the screen the way an incoming notification does, through a new
  `tiny_light_flash` FFI call to `light_enable_interaction()`. The firmware owns
  the whole decision: it stays dark while the user has the backlight switched
  off, the ambient light sensor keeps it dark in a bright room, and the flash
  uses the user's brightness and their backlight timeout. The Pebble JS runtime's
  own `watch.light()` cannot be used for this — it passes one argument through
  `Function.prototype.call` even when called with none, so it always lands on
  `app_light_enable(false)` and never reaches the interaction flash. The
  notification backlight toggle under Settings → Notifications is not readable by
  apps, so a reply flashes whenever the backlight master switch allows it. The
  feature costs 97 B of archive, 112 B of app virtual size and two mapper
  symbols, which took the modelled startup margin from 2,090 B to 1,863 B — under
  the gate's 2,048 B floor, on a build that only had 42 B of headroom. It is paid
  for out of the XS chunk pool (30,464 → 30,208 B), leaving slot alone because
  slot grows with every module record; the margin reads 2,119 B, and a full
  ten-message history of 700-character messages plus a dialog and a reply on the
  emulator drew without a chunk abort.
- **Event lookup is a mode of web search.** The standalone `events` tool is
  gone. Brave finds the schedule, `pageextract` reads its `schema.org` Event
  data with the same cache, byte cap and URL checks as every other web page,
  and the first future event answers directly with the opponent or performer
  and the local time. When a league page publishes no Event JSON-LD, the event
  reader now parses its visible schedule table too, using the printed timezone
  or the league site's Eastern-time default; this fixes the Pelicans page
  choosing a later December 13 homepage game over the December 10 game. Event
  answers now remember their source, so “where is that game?” works without
  another search. If no page publishes a readable schedule, the normal snippet
  path runs with an event policy: it extracts time facts, rejects timestamps
  that have already passed, and localises the time instead of returning the
  source timezone. `npm run eval:events` covers a structured schedule, a table
  schedule, a snippet fallback, an artist, a past-date guard and the calendar
  control.
- **A running request can be cancelled from the watch.** While the phone is
  working, the sidebar microphone becomes an X. Select sends `Cancel`, drops
  the unanswered prompt from the watch cache and restores the microphone, so a
  new request can start immediately. The phone cancels the active turn's
  guarded callback, removes its prompt from the transcript, restores the facts
  from before the turn, and ignores late replies; the cancelled turn cannot run
  another tool, start a result-flow search, open a dialog, or append an
  assistant turn.
- **Fact coverage runs in shadow mode and picks multi-need evidence.**
  `fact-check.js` turns the resolved facts into needs, collects history and web
  evidence, and logs whether each need is satisfied, ambiguous, missing or
  conflicting. `npm run eval:facts` replays an e2e report through the same
  check. For a multi-need web answer, a result whose description states every
  side becomes the evidence set, and a complete result keeps the turn on the
  fast path instead of searching again or entering the chat loop. The shadow
  ledger also reads the value written next to each subject in the selected
  snippet, so the pairs report every need satisfied without an extra model
  call. The comparison-specific result picker is gone; the generic needs
  decide.
- **Missing fact search.** If no result even names a required subject, the web
  flow builds a query from that need (subject plus property) and searches once,
  then asks the controller again. A named subject without a readable value is
  left to synthesis. Time and date questions keep their existing date-query
  path.
- **Previous values bind by subject and property.** The last web plan is kept
  in history. A prior value now becomes evidence only when its previous need
  has the same subject and property (a comparison carries the same property
  even when the request words differ). A release date from p4 no longer
  masquerades as the company's later status, and the search query uses the
  prior subject, not the prior value: “What eventually happened to the
  company?” searches “Pebble smartwatch company”, not “January 23, 2013
  company”. A single-need answer keeps up to three ranked results, so an
  outcome snippet is not left behind a profile page.
- **Multi-need evidence reaches synthesis.** When a result states every side of
  the plan, the selected result now carries a compact `evidence` list into the
  synthesis payload. The raw title and description stay alongside it; the list
  only restates the values the generic extractor found, so a bad extraction
  cannot remove the source text.
- **A Brave 429 falls back to Wikipedia.** Calls are no longer serialized now
  that the plan allows bursts. An exhausted quota or a rate limit does not end
  the turn: a 60-second cooldown skips further Brave attempts and sends them
  straight to Wikipedia; a rejected key or an empty Brave result is still
  reported. The keyless answer is weaker, but the loop continues.
- **A raw tool payload never reaches the watch.** If a model echoes the result
  JSON instead of answering, synthesis and chat replace it with the tool's
  readable summary or a short “could not put it into an answer” fallback. The
  websearch plan also extracts the other side of a comparison, and the
  Wikipedia fallback searches those plan keywords instead of the dictated
  sentence.
- **The Wikipedia fallback resolves the page before reading it.** A spoken
  subject such as “Trey Murphy” is resolved through `opensearch` to the exact
  article title (“Trey Murphy III”), then the full plain-text extract is read
  (up to 5,000 characters), so a fact that sits past the intro—such as a
  player’s height—is visible. A comparison searches each side separately, and
  the Wikipedia synthesis budget is page-sized rather than snippet-sized.
- **A clean web turn builds its fact plan from the search extraction.** The
  same Clairic call that builds the query also names the subject and property,
  so the plan is stored even when the resolver was not needed. The last
  comparison-only fallback in evidence binding is gone; the previous plan is
  the source of truth for a prior value.
- **Web answers are read from the result, not a single extracted span.** For a
  value, news or comparison question the synthesis model now gets the focused
  result's full title and description. A comparison prefers the result whose
  description names both sides; when there is none, the runner-up from the
  controller's ranking is included. Clairic still supplies `time`, `zone` and
  `date` for time questions, where the deterministic conversion and window
  check need them. The controller also sees the resolved comparison facts and
  is told to prefer the result with both values. In the pair eval p2 changed
  from “Osaka is considerably smaller” to “Osaka is 10.58 million smaller than
  Tokyo's 13.18 million”, p4's follow-up went from a failed turn to the Fitbit
  acquisition, and the judged pairs went from 7/10 to 10/10.
- **A pronoun follow-up keeps a usable subject when Clairic's reference is
  junk.** Clairic sometimes grounds `reference` or `prior_value` to a numeric
  span such as “21” from the longitude. The resolver now keeps a prior value
  grounded to a literal span (the `build()` step still verifies it came from an
  assistant answer), ignores a non-word reference and uses that prior value as
  the query subject, and appends a distinct resolved topic. It also adds a
  `prior_subject` field: the person, thing, or event the previous answer is
  about, copied from that answer and used only when the reference and prior
  value fail. A subject is accepted only when its text contains a letter in any
  script and it appears in an assistant turn, so this needs no English word
  list or capitalization heuristic. That restores the p3 follow-up (“He
  co-founded it in 2009.”). The attribute/topic confidence floor stays at 0.4,
  and the preflight `targetKind` survives a clean request so “When was X
  released?” still takes the structured time path.
- **Notes read back on one line, with the items separated by commas.** A watch
  pays a row per line, so `notes.format` returns the title, the prose and then
  the items joined by `, ` — “Groceries: milk, eggs, bread”. The exported copy
  keeps the block form instead: `notes.formatMultiline` writes the title, each
  item on its own line, because a notes app has room for the user's lines.
- **Asking for the notes lists the titles, and an untitled note shows its first
  15 characters.** Up to four titles keep the count honest. A note the user
  never titled has no title to show, so the menu shows a short preview of its
  text instead of nothing.
- **“Read the last note” reads the note edited most recently.** `get_notes`
  gains a `latest` field: Clairic decides that the request names no note and
  means the most recent one, so it works in any language without a word list.
  A name that resolves still wins over it.
- **Notes are matched by name.** A spoken reference now resolves against the
  note's title only. The items and prose of a titled note are no longer
  searched, so “the thing with the milk” no longer reaches a note called
  *Groceries* through one of its items; a note the user never titled is matched
  on its body instead, and a reference with no content words still means the
  most recently changed note. The score is token coverage rather than an
  average, so a word the title was never going to contain no longer sinks a
  reference that otherwise fits.
- **Deleting every note is a model decision with a floor and a confirmation.**
  The `all`/`everything` patterns are gone. When the reference does not name a
  note that resolves, `delete_note` asks Clef whether the request means every
  note; only a probability above **0.90** takes the bulk path, which then asks
  on the watch (“Delete all 3 notes?”, **Keep** selected). A failed call, or a
  caller with no watch, deletes one note at most. The question is asked in
  English about the user's own words, so “刪除所有筆記”, “すべてのメモを削除して”
  and “borra todas las notas” take the same path as “delete all of them”.
- **Emptying a list keeps the note.** `update_note` carries an optional `clear`
  field, so “clear my grocery list” empties the items, leaves the title and
  prose alone, and replies “Cleared.”; undo restores them. The decision is a
  Clairic extraction rather than a verb list, so it works in any language, and
  a clear that would leave an untitled note with nothing in it is refused out
  loud instead of replying “Noted” and doing nothing.
- **Notes work in any script.** The tokenizer no longer splits on non-ASCII
  characters. Chinese, Japanese and Korean runs are indexed as single
  characters plus overlapping character pairs, accented Latin letters fold to
  their base letters (“cafe” matches *Café*), and spaced scripts such as
  Cyrillic stay whole words. Full-width punctuation is understood everywhere a
  note is parsed: `：` opens a heading, `、` and `，` separate list items, and
  `。` is trimmed before an item is compared, so a dictated Chinese list is not
  stored as one item.
- **Tests**: the “thing with the milk” eval cases are gone, replaced by tests
  that pin title-only matching, the untitled-body fallback, and notes written
  in Chinese, Japanese, Korean, Cyrillic and accented Latin. `npm run
  eval:notes:i18n` sends live Clef and Clairic requests in English, Traditional
  Chinese, Japanese and Spanish for both notes decisions, positive and
  near-miss.

## 0.4.2 — 2026-12-06

- **Twenty-second budget for the chat model:** `cloudflare.chat` now carries a
  deadline too, covering the truncation retry, so the answer call and the
  synthesis call can no longer sit on the thirty-second request timeout. A miss
  returns `{ code: "deadline", message: "That took too long. Try again." }`:
  the reply reads like the watch's own timeout instead of "Network request
  timed out", and a synthesis miss reports the failure rather than handing over
  the raw tool snippet.
- **Twenty-second cap on Clef and Clairic:** every router, resolver, controller
  and extraction call now has a hard twenty-second deadline instead of the
  thirty-second request timeout. These calls read the state once and return a
  decoded answer, so twenty seconds is the longest a single call can wait and
  still leave the watch any of its guard; the cap is per call, so a request that
  runs two system calls can outlast the watch. A miss replies `That took too
  long. Try again.` and ends the turn; it no longer falls back to chat, which
  started another model call with its own timeout. The deadline covers retries,
  so a retry-after pause that would cross it is not taken, and a late answer is
  dropped instead of being delivered to a turn that already ended.
- **Inactivity close:** the idle clock now pauses while a confirmation question
  is on screen and starts again once it is answered, so a deletion prompt waits
  for its answer instead of being closed behind the wearer. The phone closes a
  question nobody answered by sending the timeout back over `ActionResult`
  rather than the watch guessing with a second timer. Opening the settings page
  on the phone holds the app open and closing it starts the clock again, so Save
  no longer shuts the page you are reading, and a settings sync no longer counts
  as activity. The page pings the app while it is on screen and the app treats
  silence as closed, because the phone never reports a page left with the back
  button; a fifteen minute cap remains as the last resort for a page that never
  pinged at all. Dismissing an alarm that a wakeup started now returns to the
  watch face instead of leaving the conversation open.
- **Timer and alarm replies:** the device is named only when the request sent
  the item somewhere other than the default chosen in settings, so a plain
  request reads `Timer set for 30 seconds.` and an override reads
  `Alarm set for 7:00 AM on your phone.`
- **Note dialogs:** a note deletion is proposed on the watch first as
  `Delete Groceries?`, with **Keep** selected; **select** answers and **back**
  keeps the note. A named
  note reference that matches no note, or two notes about equally well, asks
  which note to change instead of guessing or silently creating a duplicate.
  Dialogs reuse the conversation's accent sidebar, which switches to up, right
  and down chevrons, follow the font size from the Clay setting, list their
  options left-aligned under a centred title, mark the selected row with a
  bullet in the text colour, and pulse once when they appear, like a reply. The
  option list scrolls inside a fixed header, so a picker can offer up to eight
  notes.
- A dialog that is declined, expires after a minute, or cannot be delivered
  changes nothing, so a watch that does not answer cannot delete a note.
- **Alerts:** the alarm clock is drawn in the accent colour so it follows the
  theme, the screen shakes no longer, and vibration runs until the alert is
  dismissed instead of stopping after ten minutes. Any button dismisses an
  alert; the five-minute snooze and the two hint lines are gone, and the alert
  carries no sidebar.
- **Smaller:** the loading dots and the thinking dots share one drawing
  routine, and the alert's static clock moved back from a resource bitmap to
  vectors because a bitmap cannot follow the accent colour.
- **Timers and alarms:** the phone now decides when a timer or alarm fires,
  what it is called and how its time reads, and the watch keeps only the target,
  the two lines the alert draws and the wakeup id. Cancelling a timer resolves
  the name on the phone and sends one id, so the watch no longer matches names
  or formats durations. Timers fire at the exact target time instead of two
  seconds early.
- **Boot fixes:** the dialog feature exhausted the XS slot pool at startup, so
  the slot pool took 4 kB from the chunk pool with the total unchanged, and the
  loading and connect-your-phone screens now pop the clip they pushed. Both had
  aborted the app at startup while the size gate reported a healthy margin, so
  `pnpm test:boot` now installs on both emulators and fails on an abort.
- `docs/testing.md` documents the boot smoke test and the emulator-free UI
  preview (`pnpm ui:preview`).

## 0.4.1 — 2026-12-05

- Fix the watch "memory full" error at startup on gabbro by giving the XS slot
  pool 2 kB more room, taken from the chunk pool.

## 0.4.0 — 2026-12-05

- **Messaging:** send texts and chats through the Pebble app's built-in
  Beeper (Index) plugin. Tiny remembers the contact last used for each person.
  Adds the optional `SendMessagesBeeper` and `InvokeAction` permissions.
- **Find my phone:** ask Tiny to ring the phone through the Pebble app's
  built-in Find My Phone source, or say "stop ringing my phone". Adds the
  optional `FindMyPhone` permission, a deterministic tool, unit tests, and the
  `eval:find-phone` routing suite.
- **Tool architecture:** deterministic formatting, clarification questions and
  special result flows now live with each tool. The agent loop no longer
  branches on a tool's name, and a contract test checks every registered tool.
- **Smart home:** one `smart_home` tool controls devices through the installed
  Hue, Google Home, or Home Assistant Bridge plugin. It builds a live device
  catalog from the plugins’ sources, lets Clef choose the device and action, and
  uses Clairic for brightness, colour temperature, volume, and thermostat
  values. Credentials stay in the plugin. Supports on/off, toggle, brightness,
  colour temperature, volume, mute, locks, thermostats, media playback, scenes,
  scripts, automations, status, and listing. Adds the plugins' optional
  read/control and `InvokeAction` permissions.
- **Smart-home evals:** a 48-device fixture across Hue, Google Home, and Home
  Assistant Bridge runs the production `smart_home` tool with live Clef and
  Clairic, asserts the exact provider, action and arguments, and renders the
  catalog, decisions and plugin calls in the dashboard.
- **Routing:** accept a tool below the `0.60` absolute threshold when it clearly
  leads every other tool, so probability spread across many tools no longer
  forces a chat fallback for a confident command.
- **Smart-home freshness:** omit offline Google Home devices and unavailable
  Home Assistant entities from the control catalog, and mark listed devices as
  `(on)`, `(off)`, or `(power unknown)`.
- **Deterministic acknowledgements:** successful note, message, timer, alarm,
  reminder, find-phone, conversion, calculation and smart-home actions now use
  their tool text as the final reply even when chat was chosen, so the app does
  not spend another model call to say "Noted", "Deleted", "Sent", or similar.
- **Note prompt cleanup:** the model is no longer asked to generate "Noted";
  the app sends the acknowledgement itself.
- **Dictation animation:** hold the watch app's loading indicators for half a
  second after dictation closes, so they do not fight the dictation screen's
  dismissal animation.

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
