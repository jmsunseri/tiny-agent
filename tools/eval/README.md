# Evaluation tools

Model evaluation and question curation for Tiny Agent. These scripts call the
real Cloudflare and Brave APIs and reuse the app's own code:

- `src/pkjs/agent/models.js` for each model's reasoning controls and budget
- `src/pkjs/agent/tools/websearch.js` for the exact payload sent to synthesis
- `src/pkjs/agent/tools/index.js` and `router.js` for the router probe

So the harness cannot drift from production without a test failing or the
evaluation showing it.

## Credentials

Never stored in the repo. Resolution order:

1. `--config=<path>`
2. `TINY_AGENT_EVAL_CONFIG`
3. `BRAVE_API_KEY` + `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`
4. `~/.config/tiny-agent/eval.json`

The config file is JSON:

```json
{
  "braveKey": "BSA...",
  "cloudflareAccountId": "0123456789abcdef0123456789abcdef",
  "cloudflareToken": "...",
  "model": "@cf/google/gemma-4-26b-a4b-it",
  "effort": "low",
  "repeats": 1,
  "paid": false
}
```

`model`, `effort`, `repeats` and `paid` are optional defaults; command-line
flags override them. Keep the file at mode 600 — the loader warns otherwise.

## Commands

```bash
npm run eval:pairs    # follow-up pairs: fast vs history shapes
npm run eval:analyze  # table of saved follow-up pair reports
npm run eval:router   # where the router sends each follow-up
npm run eval:multi    # where the router sends mixed-action prompts
npm run eval:preflight # one combined Clef call vs detect + router, same prompts
npm run eval:weather   # weather day selection: now, today, tomorrow, weekday, week
npm run eval:nearby    # alpha nearby: opt-in gate, routing, extraction, live availability, attribution
npm run eval:directions # alpha walking/driving route summaries and follow-up travel modes
npm run eval:convert   # unit conversion: Clairic extraction, routing, deterministic math
npm run eval:timer     # timer/alarm destinations, clock times, extraction and seconds
npm run eval:agenda    # fused reminders + calendar: scope, order and calendar fallback
npm run eval:events    # event lookup: routing, future-only, local time, follow-ups
npm run eval:find-phone # Find My Phone routing, action extraction and phone bridge calls
npm run eval:smart-home # smart-home device catalog, Clef device/action, Clairic values and plugin calls
npm run eval:messages # messaging routing, recipient/text extraction and Beeper bridge calls
npm run eval:context  # context disclosure: history leakage and controller payload size
npm run eval:facts    # replay an e2e report through shadow fact plan/evidence/coverage
npm run eval:e2e      # full agent turns with start-to-final-reply timing
npm run eval:score    # one model across the chat-dependent families (score card)
npm run eval:dashboard # build a static HTML dashboard from tools/eval/out
npm run eval:archive   # move old report versions into tools/eval/out/archive
npm run eval:notes    # note cleanup, note updates, and note routing
npm run eval:notes:e2e # multi-turn note conversations through engine.runTurn
npm run eval:notes:i18n # the clear-list and delete-all decisions in en, zh, ja and es
npm run catalog       # Cloudflare model catalog (maintenance, not an eval)
```

Useful flags (all scripts accept `--config=`):

```bash
node tools/eval/pairs.mjs --effort=low
node tools/eval/pairs.mjs --model=@cf/deepseek-ai/deepseek-v4.1-flash-1017
node tools/eval/pairs.mjs --dry
node tools/eval/pairs.mjs --refresh       # refetch Brave instead of the cache
node tools/eval/notes.mjs --effort=low --only=edit-add-and-remove,edit-no-duplicate
```

## Evaluating notes

`notes.mjs` requires the app's own `cleanNote` / `editNote` / `router.decide`,
so it exercises the production prompts and validation rather than copies.
Cases live in `notes-cases.mjs`:

- `CLEAN` — raw dictations; checks fillers, false starts, mid-note corrections,
  spoken lists, names, numbers and language preservation.
- `EDIT` — an existing note plus an instruction; checks appends, removals,
  reorders, replacements, duplicates, quantities, negations and structure.
- `ROUTER` — note intents must reach the right tool, not chat, and Clairic
  must extract the note reference and the change from the request.
- `SCENARIOS` — multi-turn conversations run through `engine.runTurn`: take a
  note, append to "that note", add and remove items, read it back, and undo.
  These check the final store (one note, expected items, nothing removed that
  should stay) rather than one model output. They are the regression test for
  duplicate-note bugs.

Assertions are structural (`contains`, `excludes`, line count, ordering), not
exact wording, because two good rewrites can differ. The Markdown report prints
every before/after pair, plus the structured title, content and items, for human
review. The scenarios run through the real agent and appear in the dashboard
with the same step trace as other e2e cases. It runs manually and spends
neurons; `--strict` makes failures exit non-zero.

Production uses effort `low` for cleanup and updates, which is also the default
here. `--effort=none` is still available for comparison, but DeepSeek at `none`
echoed a "no wait ... instead" correction instead of resolving it. The reply is
optimistic, so the extra background latency is not user-facing.

```bash
npm run eval:notes
npm run eval:notes -- --effort=none --model=@cf/google/gemma-4-26b-a4b-it
npm run eval:notes -- --only=clean-prose-correction,edit-add-and-remove --repeats=3
npm run eval:notes -- --dry
npm run eval:notes:e2e
npm run eval:notes:e2e -- --only=notes-append-that,notes-remove-item
npm run eval:notes:i18n
npm run eval:notes:i18n -- --only=clear-zh,scope-ja-all
```

`notes-i18n-check.mjs` covers the two decisions that must survive translation
and are dangerous when wrong: whether an edit means "empty the list and keep the
note" (Clairic's `clear` field) and whether a delete means every note (Clef's
scope question, bar 0.90). It sends real requests in English, Traditional
Chinese, Japanese and Spanish and checks both the positive case and the
near-misses — add, remove, rename, delete-the-note, and "delete all the milk
from my list" — plus whether "the last note" means the note edited most
recently rather than a named one. It runs no chat model, so a full pass costs
thirty-one System One calls.

## Evaluating context disclosure

`context-check.mjs` runs the production `engine.runTurn` with real Brave,
Clef, Clairic, chat and tools. The only fixture is the seeded conversation
history. It checks that the preflight may read recent turns while the router,
extractor, controller and chat only see context when the request needs it.

`CONTEXT` in `cases.mjs` holds the probes. A sentinel in the prior history is
counted in every captured payload; the report shows `ALLOW`, `PASS`, `LEAK`,
`DUP` or `BUDGET` per stage. It also checks the controller payload and the
resolver history budget offline.

```bash
npm run eval:context -- --dry
npm run eval:context -- --only=ctx-clean,ctx-relative
npm run eval:context -- --strict
```

There is no Brave cache in this eval: search probes spend real Brave quota.
`--strict` makes a leak, a duplicate chat context, or a budget overrun exit
non-zero. Chat wording is not graded; the payload metrics are deterministic.

## Evaluating weather windows

`weather-check.mjs` runs the production resolver, router, extractor and weather
tool with live Clef and Clairic, then renders the deterministic reply. It
checks the day-selection path: current conditions must not mention tomorrow,
an explicit "tomorrow" must use the Tomorrow row, and a named weekday must
resolve to its row even when that row is labelled "Tomorrow". A `{weekday}`
placeholder is filled from a day inside the four-day forecast so the probe
works on any day of the week. Every result must also carry a precipitation
chance, and a non-zero chance must appear in the reply. A yes/no rain question
(`expectPolar`) must state the chance even when it is zero.

The harness seeds the same Taipei position as `eval:e2e`, so "here" questions
work without a phone. Open-Meteo is keyless; the report records the Clef and
Clairic answers for each stage plus the final template reply.

```bash
npm run eval:weather -- --dry
npm run eval:weather -- --only=w-now-outside,w-paris-tomorrow
npm run eval:weather -- --strict
```

`--strict` exits non-zero when a case routes somewhere other than `weather`,
selects the wrong mode/index, loses a named place, or answers a current
question with "tomorrow". The JSON report is
`tools/eval/out/weather-report.json`.

The report records the deterministic template reply. When the router sets
`needsSynthesis` (the umbrella probe), production sends the tool payload to the
chat model instead; the probe still checks that the tool result is narrowed to
current conditions, and the report marks the production path as `synthesis`.

## Evaluating alpha nearby places

`nearby-check.mjs` runs the production resolver, router, extractor and nearby
tool with live Clef and Clairic. It switches `NEARBY_ALPHA` and
`UNIT_PREFERENCE` per case, so it covers the opt-in gate as well as the normal
path. Cases that reach `nearby` also call the live Google endpoint.

The endpoint is intentionally experimental and may be throttled or changed at
any time, so `Locations are unavailable right now.` is accepted as a live
outcome by default. Routing, extraction, named-area exclusion, weather
precedence, clarification, imperial distances and the Google attribution are
still checked. Use `--require-live` when you want a live failure to fail the
run as well.

```bash
npm run eval:nearby -- --dry
npm run eval:nearby -- --offline
npm run eval:nearby -- --only=n-coffee,n-named-area
npm run eval:nearby -- --strict
npm run eval:nearby -- --strict --require-live
```

The JSON report is `tools/eval/out/nearby-report.json`.

## Evaluating alpha directions

`directions-check.mjs` runs the production resolver, router, extractor and
directions tool with live Clef/Clairic, then asks the public OSRM provider for a
walking or driving route. It covers explicit walking and driving requests, and
follow-ups such as "what about driving" with the previous exchange and the
remembered place supplied as context. The reply must include the place name,
street address, distance, time and travel mode.

The route provider is keyless and experimental; a live OSRM failure is accepted
unless `--require-live` is set.

```bash
npm run eval:directions -- --dry
npm run eval:directions -- --offline
npm run eval:directions -- --only=d-starbucks-drive,d-followup-drive
npm run eval:directions -- --strict
npm run eval:directions -- --strict --require-live
```

The JSON report is `tools/eval/out/directions-report.json`.

## Evaluating unit conversions

`convert-check.mjs` runs the production resolver and router with live Clef,
extracts the amount and unit names with live Clairic, then executes the
deterministic `convert` tool and renders the reply a turn would send. Clairic
owns the language understanding; the tool only maps unit names to canonical
units and does the arithmetic. A case with a missing required field checks that
the engine asks a clarifying question instead of guessing.

Cases live in `CONVERT` and check the route, the canonical source and target
units, the numeric value, and a substring of the reply. They cover explicit
`to`/`in`, `"how many X in Y"` ordering in both directions, temperature, mass,
volume, speed, area, time, missing targets, mixed dimensions, and two routing
controls (weather and the clock). `control: true` cases only check which tool
Clef chose; `expectClarification` cases check that a missing field asks a
question instead of guessing.

```bash
npm run eval:convert -- --dry
npm run eval:convert -- --only=c-length-miles-km,c-temp-f-c
npm run eval:convert -- --strict
```

`--strict` exits non-zero when a case routes somewhere other than `convert`,
selects the wrong units or value, or returns the wrong reply. The JSON report is
`tools/eval/out/convert-report.json`. Because the tool has no network call of
its own, this eval spends Clef and Clairic neurons but no Brave quota.

## Evaluating timers and alarms

`timer-check.mjs` runs the production resolver and router with live Clef, then
extracts the `set_timer` or `set_alarm` fields with live Clairic. Clock-time
probes must produce a structured `mode=clock`, `ends_at`, and `minute` when
spoken; the deterministic tool computes the next local occurrence, subtracts 2
seconds for scheduling latency, and returns the seconds it would send to the
watch. Duration probes must produce `mode=duration` and use `duration_seconds`
unchanged.

The same suite checks the destination. An explicit "on my phone" or "on my
watch" must override the Clay default, and a request that does not name a
device must use it. Each case can set `TIMER_ON_PHONE` or `ALARM_ON_PHONE`, so
both defaults are covered for timers and alarms. The probe records the Clairic
`destination` field and the tool's chosen path, then fails if the watch and
phone paths are mixed. English, French, and Spanish prompts cover the same
routing and extraction.

```bash
npm run eval:timer -- --dry
npm run eval:timer -- --only=t-clock-8am,t-duration-10m
npm run eval:timer -- --only=t-fr-timer-watch,t-es-alarm-watch
npm run eval:timer -- --strict
```

`--strict` exits non-zero when a case routes elsewhere, misses the structured
mode or `ends_at`, loses an explicit minute, computes the wrong clock target,
uses the wrong duration, or sends the item to the wrong destination.
The JSON report is `tools/eval/out/timer-report.json`. The eval spends Clef and
Clairic neurons but no Brave quota.

## Evaluating the agenda

`agenda-check.mjs` runs the production resolver and router with live Clef, then
executes the deterministic `get_agenda` tool against seeded local reminders and
a stubbed Calendar plugin. It covers the scope rule (naming the calendar still
includes reminders; only an explicit reminder request filters), the fused
chronological order, the calendar read/no-read decision, and the fallback when
the calendar is refused or missing. Specific-event cases cover English, Spanish,
French, German, Japanese and Chinese, and check that the event name resolves
and the location is shown unedited. Controls keep public schedules in
`websearch`, valid reminder creation in `set_reminder`, and accept `set_timer`
for the subject-less "set a reminder for 10 minutes" phrasing.

Fixture times are relative to the run: `tomorrowHour` is a local hour on the
next day, and `inMinutes` is from now. The stub implements the same
`calendar/event` envelope the phone sends, including an `onError` variant.

```bash
npm run eval:agenda -- --dry
npm run eval:agenda -- --only=ag-calendar-tomorrow,ag-reminders-only
npm run eval:agenda -- --strict
```

The JSON report is `tools/eval/out/agenda-report.json`. The eval spends Clef
neurons; reminder-only queries derive their type from the prompt, while calendar
queries ask Clairic for the optional `focus`, so a specific event can be found
inside a day window. It does not use Brave or the chat model. A transient Clef
deadline or rate limit is retried once by default; `--retries=0` disables the
retry.

## Evaluating event lookup

`events-check.mjs` runs the production agent turn with live Clef, Clairic,
Brave and the web-search pipeline. Event questions must route to `websearch`
(there is no separate `events` tool). A structured schedule page must produce a
future event and remember it so a follow-up can answer with the venue. A snippet
fallback must never answer "next" with a date that has already passed.

The probes cover a team with a readable JSON-LD schedule, a team whose schedule
is published only as a table (the Pelicans case), a team that may fall back to
snippets, an artist, and a calendar control. `--strict` fails on a wrong route,
a clarification reply, a missing future event where the case requires one, or
any parsed past date in a "next" answer.

```bash
npm run eval:events -- --dry
npm run eval:events -- --only=ev-saints-next,ev-pearl-jam
npm run eval:events -- --strict
```

The JSON report is `tools/eval/out/events-report.json`.

## Evaluating Find My Phone

`find-phone-check.mjs` runs the production resolver and router with live Clef,
extracts the ring or stop action with live Clairic, then executes the
deterministic `find_phone` tool against a stubbed phone bridge. Ring phrasings
must route to `find_phone`, subscribe to the `phone` source, and call the ring
action. The stop phrasing must call the stop action, and a timer control proves
the router keeps scheduled alarms away from the tool.

```bash
npm run eval:find-phone -- --dry
npm run eval:find-phone -- --only=fp-find,fp-stop
npm run eval:find-phone -- --strict
```

The JSON report is `tools/eval/out/find-phone-report.json`. The eval spends
Clef and Clairic neurons but no Brave quota.

## Evaluating messaging

`messages-check.mjs` runs the production resolver, router and Clairic, then
executes the `send_message` tool against a stubbed Beeper (Index) bridge.
Positive phrasings must route to `send_message`, split the recipient from the
message text, extract an optional service name separately, and make exactly one
`send_instant_message` call. The message text must not contain the command
words or the service name. iMessage and SMS phrasings must be refused before
the bridge is called, because only Beeper is supported until the Chat plugin is
public. Controls keep reminders, reading a reply, weather, phone calls and email
out of `send_message`.

```bash
npm run eval:messages -- --dry
npm run eval:messages -- --only=msg-text-late,msg-beeper,msg-imessage
npm run eval:messages -- --strict
```

The JSON report is `tools/eval/out/messages-report.json`. The eval spends Clef
and Clairic neurons but no Brave quota. It is manual; `--strict` makes a
routing, extraction or bridge-call failure exit non-zero.

## Evaluating smart home

`smart-home-check.mjs` builds one large device catalog from stubbed Hue, Google
Home, and Home Assistant Bridge source payloads, then runs the production
`smart_home` tool with live Clef and Clairic. Clef chooses the device and action
from the catalog; Clairic extracts brightness, colour temperature, volume and
thermostat values. The plugin bridge is stubbed so every case asserts the exact
provider, plugin action and arguments that would be sent to the installed
plugin. The fixture intentionally includes duplicate names across providers,
locks, covers, thermostats, speakers, scenes, scripts, automations, sensors and
groups, so the eval exercises the part of the pipeline that chooses the service.

```bash
npm run eval:smart-home -- --dry
npm run eval:smart-home -- --only=sh-hue-desk-off,sh-google-tv-off,sh-ha-front-lock
npm run eval:smart-home -- --strict
```

The JSON report is `tools/eval/out/smart-home-report.json`. The eval spends
Clef and Clairic neurons but no Brave quota. `--strict` makes a wrong provider,
wrong action, wrong argument, wrong catalog size or unexpected call exit
non-zero. The dashboard renders the case with the live Clef/Clairic trace, the
plugin call and the catalog sample.

## Evaluating end to end

`e2e.mjs` runs the agent-facing prompts through `engine.runTurn`: all
`QUESTIONS`, `MULTI`, `CONTEXT` cases, both turns of every `PAIRS` case, every
depth-1..5 `SCOPES` conversation, and every note `SCENARIOS` conversation. It
uses real Clef, Clairic, tools, Brave and chat, and records wall-clock time from
the start of each turn to the final reply, plus Clef, Clairic, chat and tool
call counts.

```bash
npm run eval:e2e -- --dry
npm run eval:e2e -- --only=q01,q08,p1
npm run eval:e2e -- --notes            # only the note scenarios
npm run eval:e2e -- --scopes           # only the reference-depth scopes
npm run eval:e2e -- --only=p1 --quiet  # suppress agent decision logs
npm run eval:e2e -- --only=p1 --out=/tmp/p1.json
npm run eval:e2e -- --wikipedia --only=q02,q03,p1  # use the free Wikipedia fallback
npm run eval:e2e -- --strict
```

`--wikipedia` (also `--no-brave`) omits the Brave key from the app settings, so
websearch uses its free Wikipedia fallback. Use it when the Brave quota is
exhausted or to inspect the keyless path. Current-value cases such as the
exchange rate, live weather and pricing are expected to be weaker without a
Brave key.

E2E runs print the structured agent logs by default so a slow or clarified turn
can be drilled into. The saved report also includes each turn's step trace.

`SCOPES` holds the qualitative reference-depth chains. Each conversation is a
chain of real questions; the anchor is an earlier answer, and the final
question refers back to it with "it", "that city", or "the one we started
with". `depth` is the number of answers back the reference must reach. No facts
are planted and no statements are dictated. The cases are deliberately
non-arithmetic: they test whether the resolver selects the right earlier
answer, not whether the model can compute. Depth 4 and 5 are where the
8-message preflight window and the 4-message chat window start losing the
anchor.

The scope run keeps the full tool set and records the tool path per turn, so a
note detour is visible in the report. The outcome is graded on the answer.

Use a separate report path so a scope run does not replace the full e2e report:

```bash
npm run eval:scopes -- --dry
npm run eval:scopes -- --out=tools/eval/out/scopes-report.json
npm run eval:scopes -- --only=scope3-temples
```

`CALC` holds simple self-contained arithmetic probes. Math is chat-owned: the
chat model turns the spoken operation into `+ - * /` and calls the `calculate`
tool. Each case must return the right answer and must show `calculate` in the
turn's tool list; the report also shows the chat count.

```bash
npm run eval:calc -- --dry
npm run eval:calc -- --out=tools/eval/out/calc-report.json
npm run eval:calc -- --only=calc-multiply
```

Catalog remains a component check. Note scenarios run through the same agent
loop via `eval:notes:e2e`, and appear in the report alongside the other e2e
cases.

## Evaluating with the dashboard

`npm run eval:dashboard` reads the current reports in `tools/eval/out` and
writes `docs/eval-dashboard.html` so it can be checked in and served by GitHub
Pages. The file is self-contained and opens from `file://` without a server or
network access. Archived runs are not read into the HTML; use `--out=<path>` to
write somewhere else.

`tools/eval/out` is git-ignored, but the checked-in dashboard is the durable
copy of the bench. If `out/` has no `catalog-report.json` or `model-scores/`,
`eval:dashboard` reuses the bench data already embedded in the existing
dashboard instead of publishing an empty bench. Run `npm run catalog` and
`npm run eval:score` to refresh it; otherwise the last published scores stay
visible with a console notice.

- Follow-up pair reports show turn 1, the fast control and the history
  response side by side.
- E2E reports show the full prompt-to-final-reply time, per-turn timing and
  Clef, Clairic, chat and tool call counts.
- E2E entries include a **View details →** step trace with the state, questions,
  answers, tool arguments/results and chat messages for each turn.
- Context reports show the prompt, seeded history, final reply and the
  per-stage context trace with `ALLOW` / `PASS` / `LEAK` / `DUP` verdicts.
- Notes reports show the before text, instruction, extracted values, structured
  title/content/items and the after text for every clean, edit and router case.
- Note scenarios are e2e entries under the **notes** kind: they show every turn,
  the Clef/Clairic/tool/chat step trace, the final replies, the notes left in
  the store, and any expectation failures.
- The Wikipedia regression report shows the Brave and Wikipedia answers.
- Preflight and router reports show the prompt, the decision, the top
  probabilities and the call/token deltas. The catalog report shows the model
  registry, new free candidates and models needing attention.

The sidebar filters by kind, model, effort, result, failure cause and free text.
Use `--out=<path>` to write somewhere else.

Reports use stable filenames. When a run replaces an existing report, the old
file is moved to `tools/eval/out/archive/<name>-<creation-time>.<ext>` before
the new one is written. The timestamp comes from the old file's creation time
(birthtime when available, otherwise mtime).

Run `npm run eval:archive` once to migrate reports written before this naming
scheme. It keeps the newest report per kind/model/effort under the stable name
and moves the rest into `archive/`. Old blind grading packets and Wikipedia
markdown are archived as well. Use `-- --dry` to preview the moves.

```bash
npm run eval:dashboard
node tools/eval/dashboard.mjs --out=/tmp/tiny-eval.html
```

Dashboard input is the same `tools/eval/out` directory as `eval:analyze`.
`eval:preflight`, `eval:router` and `eval:multi` write JSON artifacts alongside
their console output, so the dashboard includes them too. The catalog report is
kept in the separate **Tiny Agent Bench** tab instead of the eval list, and
clicking a model row there opens the per-case drill-down: rubric, question,
answer, judge verdict with p(correct), confidence and case score. Asserted
cases show every turn, with transport failures highlighted, and every case
that calls the chat model exposes the exact messages it was sent, so a bad
answer can be separated from a bad payload.

### Linking to the bench

The bench is linkable by hash, so a score or a single case can be dropped in a
chat instead of described:

- `eval-dashboard.html#bench` — the board.
- `eval-dashboard.html#bench/<model>` — one model's drill-down.
- `eval-dashboard.html#bench/<model>/<case>` — that case, scrolled to and
  outlined, with the rest of the model's cases still on screen.

Each segment is URI-encoded, because model ids contain slashes
(`%40cf%2Fgoogle%2Fgemma-4-26b-a4b-it`). Clicking a row or the link button on a
case writes the same URL, so a link can always be copied from the address bar.
The eval list keeps its own hash space (`#<entry key>`); anything that is not
`#bench` is treated as an eval selection.

## Curating cases

Edit `cases.mjs`. It holds seven lists:

- `QUESTIONS` — preflight probes used by `eval:preflight`.
- `PAIRS` — follow-ups. Turn 1 is searched and answered, then turn 2 is
  searched separately. `search1`/`search2` are the resolved queries Clairic
  would produce, while `q2` is the raw follow-up that production puts in the
  synthesis "Question:" line. `expect` records what a correct answer needs.
- `MULTI` — mixed-action prompts for `eval:multi`. These check whether the
  router sends requests that need more than one tool to the `multi` path,
  which production rejects with a short refusal such as "One thing at a time."
- `CONTEXT` — context-disclosure probes for `eval:context`. `prior` is the
  seeded history, `sentinel` is the token the report counts, and
  `expectContext` says whether that history is allowed downstream.
- `SCENARIOS` — note conversations for `eval:e2e`. `lastReplyKind` asserts the
  final reply comes from a canned family (`noted`, `deleted`) instead of one
  exact line, because the line is picked by the clock.
- `WEATHER` — window probes for `eval:weather`. `expectTool`, `expectMode`
  and `expectIndex` describe the expected route and forecast row;
  `weekdayOffset` fills a `{weekday}` placeholder from the forecast.
- `NEARBY` — alpha nearby probes for `eval:nearby`. `enabled: false` proves
  the Setup toggle hides the tool; `expectMode` checks Clairic's
  `nearby`/`named_place`/`opening_hours`/`directions` classification;
  `expectRefusal` covers unsupported requests; `n-starbucks` proves a brand
  name is a nearby query rather than a named search area;
  `expectAttribution` and `expectUnit` cover the reply footer and
  `UNIT_PREFERENCE`.
- `DIRECTIONS` — alpha directions probes for `eval:directions`.
  `expectTravel` checks walking/driving; `seedPlace` and `recent` recreate the
  place fact and previous exchange for a travel-mode follow-up;
  `expectAddress` and `expectAttribution` check the deterministic summary.
- `CONVERT` — unit-conversion probes for `eval:convert`. `expectFrom` and
  `expectTo` are canonical unit keys, `expectResult` is checked with a small
  tolerance, `control` cases only check the chosen tool, and
  `expectClarification` cases check that a missing field asks a question.
- `TIMER` — timer and alarm probes for `eval:timer`. `expectMode` selects the
  structured duration or clock path; `expectClock` and `expectMinute` describe
  the clock target; `expectDuration` covers explicit durations; `settings` sets
  the per-case Clay defaults; `expectDestination` checks the spoken watch/phone
  override and the configured default; `control` cases only check routing.

Adding a case needs no other change. Reports and blind packets are named after
the model, effort, question count and repeat count.

## Scoring one model

`model-score.mjs` runs the chat-dependent slice of the suite against a single
model at one effort level and writes `tools/eval/out/model-scores/<model>.json`.
The dashboard renders those records as the **Tiny Agent Bench** tab, so two
models are compared on the same cases, the same commit and the same effort.

### Routing & Extraction

The **Routing & Extraction** tab is the pipeline counterpart to the model
bench. It reads every eval artifact, not just scored model runs, and shows what
happened before the chat model was called:

- **Routing** — the tool Clef chose at preflight/router, its confidence, the
  top alternatives, the expected tool from `cases.mjs`, and the tool that
  actually executed. A mismatch or a low-confidence choice is visible without
  opening the JSON.
- **Extraction** — Clairic's fields, values, confidence, grounding method and
  null answers, plus each check's extracted arguments and field issues.
- **State signals** — heuristic warnings when the recorded state handed to
  Clef/Clairic is missing context the case appears to need: current time, the
  user prompt, a previous conversation for a follow-up, location for a nearby
  query, preferred units for a conversion, or a resolved time window.
- **Cause** — failed cases are tagged `routing`, `extraction`, `state`,
  `transport`, `app` or `output`, and the eval list can filter on that cause.
  This is the fastest way to separate "the model answered badly" from "the
  model was never told" and "the app broke the payload".
- **App failures** — when the app cannot supply the answer, the case is shown
  as a normal failure tagged `app`; only the bench index leaves it out of the
  model's score. It is not hidden or relabelled as a pass.

Clicking a row opens the eval detail, where the **Pipeline** section shows the
exact state given to each Clef/Clairic stage and the exact messages given to the
chat model.

Tool-check harnesses (`messages`, `timer`, `weather`, `convert`, `find-phone`)
now record the `state` and Clairic `fields` in each trace. Reports written
before that change show `state not captured`; rerun the check to populate it.

```bash
npm run eval:score -- --model=@cf/google/gemma-4-26b-a4b-it
node tools/eval/model-score.mjs --model=... --effort=low --dry
npm run eval:judge -- --report=tools/eval/out/raw/<slug>-e2e.json   # judge only
```

Families:

- `search` — QUESTIONS and PAIRS, graded by Clef against the rubric in
  `cases.mjs` (see below).
- `reference` — SCOPES, graded: the multi-turn web-search chains.
- `math` — CALC, graded: the chat model must call `calculate`.
- `notes` — CLEAN and EDIT, graded tidy-up.

Everything else (`router`, `preflight`, `weather`, `nearby`, `directions`,
`convert`, `timer`) runs on Clef/Clairic and never reaches the model under test,
so it cannot discriminate between models and is not part of the score.

### The index

Each graded case scores between 0 and 1, and the bench index is their mean,
times 100:

- asserted cases (reference, math, notes) score 1 or 0;
- judged cases score `0.5 + (p(correct) - 0.5) * confidence`, where `p(correct)`
  and `confidence` come from Clef's choice answer. A confident verdict keeps its
  full weight; a coin-flip verdict lands near 0.5 instead of being counted as a
  pass. Cases under 0.85 confidence are counted as `review` in the family, so a
  person can look at the ones the judge was unsure about.

### Rubrics

Every rubric the judge grades must state the expected fact, number or date,
plus the `source` and the date it was `verified` in `cases.mjs`. A procedural
rubric ("compare X with the figure from turn 1") cannot be checked by a
classifier and will pass anything that gestures at the topic. Live values
(exchange rate, latest version) are pinned as ranges on purpose.

### App failures not scored against the model

A case carries `excluded: "<reason>"` in `cases.mjs` when the app cannot supply
the answer. That is an app failure: in the evals and the routing view it is
still shown as a failure, tagged `app`. Only the bench index leaves it out of
the model's score, and the bench calls it "app failure · not counted against the
model". Pairs carry `excluded2` for the follow-up only. Currently that is `q04`
(asks for a website; `websearch.synthesisData()` drops result URLs) and `p2`
turn 2 (the controller extracted "9.8x Bigger" and `factResult()` replaced the
result set with that one string, so the subject was stripped). Fix the payload
and delete the flag.

### Pairs are graded twice

A pair is two judged answers: turn 1 against `expect1` (the initial question)
and turn 2 against `expect` (the follow-up). Grading only the follow-up threw
away credit for the part of the conversation the model usually gets right —
p2 turn 1, "population of Tokyo", scores 0.91 while the app-failing follow-up
scores 0.03.

The record carries the commit, catalog price and context window, median turn
latency, prompt/completion tokens and dollars per 1,000 turns. Search results
are live Brave calls, so compare runs made in the same sitting; the dashboard
shows the commit so a stale row is visible.

## Monitoring the catalog

`npm run catalog` fetches the Cloudflare model catalog, keeps the
Cloudflare-hosted, zero-data-retention, text-generation models, and checks each
model page for the free-tier notice and the deprecated badge. It then compares
that list with `models.js` and prints:

- **new free candidates** that are not in the registry,
- the registry with `ok`, `DEPRECATED <date>` or `PAID-ONLY` per model.

Pages are cached under `tools/eval/out/catalog`; pass `--refresh` after a
catalog change. `--json` dumps the parsed rows.

Models already tested and turned down go in `rejected.json` with a reason, so
the monitor stops suggesting them. Clef/Clairic (the router and extractor) and
LoRA adapters are excluded automatically.

## Output

Everything generated goes to `tools/eval/out/` (git-ignored):

- `brave-cache.json` — frozen Brave results, so pair comparisons see identical
  evidence and re-runs cost no search quota.
- `eval-report-pairs-*.json` — per-call tokens, latency, `finish_reason`, errors.
- `eval-blind-pairs-*.md` and `.key.json` — shuffled answers for scoring before
  unblinding.
- `archive/` — previous versions of a report, renamed with the old file's
  creation timestamp before a new run overwrites it. Only the newest five
  archives per report family are kept; `npm run eval:clean` previews (or
  with `--apply`, performs) the same pruning on demand, plus stale catalog
  cache pages and stranded temp configs. Catalog cache pages older than
  30 days are also pruned at catalog startup.

Override the directory with `TINY_AGENT_EVAL_OUT`.

## Notes

- Runners are sequential by design, not an oversight: they monkey-patch
  shared module state (`cloudflare.*`, `controller.*`, localStorage,
  history) in one process, so in-process parallelism would race the stubs,
  and Workers AI rate-limits bursts (below). A shared bootstrap lives in
  `harness.mjs`; invoke any runner by name with `npm run eval -- <name>`.
- Failure verdicts are re-derived per report family on purpose: the
  dashboard's state gaps/route signals are diagnostics (a missing-state
  signal is not a pass/fail), while each runner's own checks are the
  verdict for its family. Reports are historical artifacts from many
  runner versions, so there is no single verdict field to render instead.
- Workers AI rate-limits inference requests per minute. `pairs.mjs` backs off
  15s→480s on 429 and paces calls; without that, one limit event makes every
  later call fail in milliseconds and silently shrinks the sample. Check the
  `err` column in `analyze.mjs` before trusting a row.
- Prompt-token counts come from `usage.prompt_tokens` and are exact. Latency is
  a median over few samples and should be treated as indicative, not a benchmark.
- The `fast` shape in `eval:pairs` is a control that reproduces the old
  history-less synthesis, so a difference between the shapes is attributable to
  the previous exchange and nothing else.
