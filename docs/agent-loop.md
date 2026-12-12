# Tiny Agent loop

This document describes the on-phone agent loop in `src/pkjs/agent/`, with
extra detail on pre-tool resolution, the `websearch` controller, and notes
tool calls.

## Overview

The loop is deliberately split into five jobs:

1. **Resolve** before choosing a tool. Clef decides whether the request needs
   disambiguation or prior context. If it does, Clairic extracts the grounded
   window, date, place, reference, topic and target; `time-window.js` turns the window
   into absolute UTC instants; and the engine builds one precise query per
   date. No chat model is needed before the tool.
2. **Route** with full `clef-2`. The phone sends the conversation state and a
   schema with one `choice` question listing every available tool, plus a
   `noul` question asking whether the result needs synthesis.
3. **Extract** arguments with `clairic` when the chosen tool declares typed
   fields. Clairic returns one value per field with `confidence` and
   `p_null`.
4. **Act and check**. The phone runs the tool. A next-event question can use
   `events` to read the official schedule page and answer deterministically.
   An agenda question reads the local reminders and the Pebble app's built-in
   `calendar/event` source, fuses them, and filters to the resolved window.
   For web results, a second Clef call decides which result contains the
   answer and what to do next.
5. **Answer**. Deterministic tools reply from a template. Open-ended and
   synthesis requests go to the chat model. Requests that need more than one
   tool fail fast with "One thing at a time please."

The watch is a thin client: it sends the dictation transcript as `Prompt` and
renders `Reply`. The phone owns routing, tools, history, and storage.

While a turn is running the watch replaces the sidebar microphone with an X.
Pressing Select then sends `Cancel` instead of starting dictation. The watch
clears its pending state, drops the unanswered prompt from its cache and
returns the microphone, so the next Select starts a new request. On the phone,
`index.js` cancels the active `runTurn` handle and starts the next prompt with a
clean transcript. The engine's guarded callback drops the cancelled turn's
late reply, and the stage checks follow through internal wrapper callbacks so a
cancelled turn cannot run another tool, start a result-flow search, open a
dialog, append an assistant turn, or leave the facts it wrote behind. Network
calls already in flight are not aborted, but their results are ignored.

The watch waits `COMMAND_TIMEOUT` (30 seconds) for a reply. If the phone is
still working, the watch shows “That took too long. Try again.” and clears
its pending state. A reply that arrives after that is dropped rather than
appended under the timeout message, which used to produce a second,
unrelated-looking answer. The timeout is a turn guard, separate from the
10-second maximum a rate-limit pause may add.

Every Clef and Clairic call is capped at twenty seconds
(`SYSTEM_ONE_TIMEOUT_MS` in `cloudflare.js`). These are System One calls —
one read of the state and a decoded answer — so twenty seconds is the longest
a single call can wait and still leave the watch any of its thirty-second
guard. The guard is per call, not per turn: a request that runs two system
calls can outlast the watch, and the watch then says its own timeout first.
A miss returns `{ code: "deadline", message: "That took too long. Try again." }`,
and the engine ends the turn with that text instead of falling back to chat,
which would start another model call with its own request timeout. The
deadline covers retries: a retry-after pause that would land past it is not
taken, and an answer that arrives late is ignored rather than delivered to a
finished turn.

The chat model gets twenty seconds (`LLM_TIMEOUT_MS`), covering the
truncation retry as well, so a reasoning model that ran out of room cannot
borrow a second full window. A miss returns the same `deadline` error, so a
slow answer reads “That took too long. Try again.” instead of the raw
network error, and synthesis does not fall back to the raw snippet.

## Main loop

```mermaid
flowchart TD
    A["Watch dictation<br/>Prompt"] --> B["handlePrompt()<br/>src/pkjs/index.js"]
    B --> C{"Cloudflare account ID<br/>and token configured?"}
    C -- no --> C1["Reply: add credentials<br/>in app settings"]
    C -- yes --> D{"Location already ready?"}
    D -- no --> DL["location.request()"]
    DL --> E
    D -- yes --> E["history.begin(threadId)<br/>append user turn"]
    E --> RES0["Router preflight (Clef)<br/>tool + needs_resolution / needs_context<br/>+ target / polar<br/>reads last 8 turns"]
    RES0 --> RES1{"needs resolution<br/>or context?"}
    RES1 -- no --> F["Use the preflight decision<br/>no second Clef call"]
    RES1 -- yes --> RES2["Clairic facts<br/>window, date, place, reference"]
    RES2 --> RES3["time-window.js<br/>absolute UTC window"]
    RES3 --> RES4["Deterministic queries<br/>reference + topic + target<br/>one per window date"]
    RES4 --> RES5["buildState()<br/>original prompt + resolved facts,<br/>selected context, time window"]
    RES5 --> G["Second Clef router<br/>resolved state"]
    G -- "router error" --> CHAT
    F --> I{"decision.kind"}
    G --> I
    I -- "multi" --> I1["Reply: One thing<br/>at a time please."]
    I -- "chat /<br/>unknown tool" --> CHAT["Chat fallback"]
    I -- "tool" --> K["Fast path"]

    K --> L{"resolved query for<br/>websearch?"}
    L -- yes --> P["tools.execute(name, args, ctx)"]
    L -- no --> M{"tool.fields?"}
    M -- yes --> N["Clairic extraction<br/>value + confidence + p_null"]
    N --> O{"required field missing<br/>or uncertain?"}
    O -- "websearch.query only" --> P
    O -- "any other field" --> CLAR["Clarification question<br/>no tool run"]
    O -- no --> P
    M -- no --> P
    P --> Q{"result.ok?"}
    Q -- no --> Q1["Template error text"]
    Q -- yes --> R{"decision.needsSynthesis<br/>or tool.alwaysSynthesis?"}
    R -- "no, or tool.noSynthesis" --> TPL["Template reply<br/>timer/alarm/weather/note ack"]
    R -- "yes, websearch" --> CTRL["Clef controller<br/>answer_source / next"]
    CTRL -- "answer" --> CTIME["Clairic: answer + time/zone/date<br/>convert, validate window"]
    CTIME -- "polar + inside window" --> DONE
    CTIME --> SYN["Synthesis LLM<br/>local fact or projected results"]
    CTRL -- "search_again" --> SEARCH2["Next window date query<br/>one more search"]
    SEARCH2 --> P
    CTRL -- "chat" --> CHAT
    CTRL -- "clarify" --> CLAR
    R -- "yes, other tool" --> SYN
    SYN -- "error or empty" --> TPL
    SYN --> DONE["finish(): truncate to 700 chars,<br/>append assistant turn,<br/>send Reply to watch"]
    TPL --> DONE
    Q1 --> DONE
    CLAR --> DONE
    I1 --> DONE

    CHAT --> U["Chat loop, round 0"]
    U --> V{"round < MAX_CHAT_ROUNDS (10)?"}
    V -- no --> V1["Reply: couldn't finish"]
    V1 --> DONE
    V -- yes --> X["Cloudflare chat<br/>system + selected context<br/>+ last 4 turns + tool schemas"]
    X -- error --> X1["Reply error"] --> DONE
    X --> Y{"tool_calls?"}
    Y -- no --> Y1["Model text"] --> DONE
    Y -- yes --> Z["Execute first tool call<br/>parallel_tool_calls = false"]
    Z --> Z1{"allowEarlyFinish and<br/>tool not alwaysSynthesis?"}
    Z1 -- yes --> TPL
    Z1 -- no --> Z2["Append tool result JSON"] --> U
```

Key invariants:

- The **fast path is the common path**: resolver → router → extractor → tool →
  deterministic template. The chat model is only invoked for `chat`,
  low-confidence routing, synthesis, or the time follow-up.
- Clef is called at three points: the router preflight, the optional second
  router pass after resolution, and the post-tool controller for web results.
  A clean request needs **one** Clef call: the preflight answers the tool choice
  and the resolution questions together. There is no flash model and no
  tiebreak pass.
- The preflight runs on every turn, but Clairic and the deterministic query
  builder run only when its `needs_resolution` or `needs_context` answer says
  the request is relative or referential. A clean request reuses the preflight
  decision and skips the second router call. No chat model is called in this
  step.
  The `needs_resolution` threshold is `0.4`, not `0.5`: “when is the next …?”
  scored `0.46` on one run and `0.74` on another, and a missed window costs the
  whole date-scoped search. A false positive only costs one extra extraction.
- `TOOL_THRESHOLD = 0.60`, `CHAT_MARGIN = 0.15` (`router.js`). A tool is only
  accepted when its probability clears both; `chat` and `multi` are accepted
  directly as model choices.
- `multi` is accepted by the router but never executed. The engine replies
  "One thing at a time please." without calling a tool or the chat model.
- The extractor uses `NULL_THRESHOLD = 0.15` and
  `CONFIDENCE_THRESHOLD = 0.50`. A grounded literal span bypasses the
  uncertainty test for fields marked `acceptGrounded`.
- `MAX_CHAT_ROUNDS = 10`. Each chat round executes only the **first** tool
  call; the tool result is appended as JSON and the loop repeats.
- `finish()` truncates to 700 characters, appends the assistant turn to
  history, and sends the reply to the watch.
- Router failure falls through to chat with early finish disabled. An unknown
  tool choice becomes chat. `multi` fails fast instead.
- History is bounded. The default recent window is four turns (two
  exchanges), capped at 2,000 characters. The preflight resolver sees the last
  eight turns within a 3,000-character budget, always keeping the newest
  exchange, so it can select the relevant context. After the preflight, the
  router, extractor and chat receive conversation only when `needs_context` or
  `uses_prior` is true; clean and relative-only requests carry no earlier
  turns. The chat fallback receives the last four turns only for a follow-up or
  when the router failed.
- The controller payload lists each result once. `answer_source` choice labels
  are capped at 190 characters and `stateFor()` points at those labels instead
  of repeating every description.
- Tools are centrally registered in `src/pkjs/agent/tools/index.js`. The same
  registry provides chat tool schemas, fast-path execution, availability
  checks (`requiresKeys`), and deterministic template metadata.

## Pre-tool resolution

The router’s first Clef call is a preflight: it chooses a tool **and** decides
whether the request needs disambiguation. It reads the recent eight turns, not
just the four that `buildState()` uses. A clean request keeps that tool choice
and never makes a second router call.

1. The preflight answers the tool choice plus `needs_resolution`,
   `needs_context`, `target` (`time`, `value`, `news`, `other`), and `polar`
   (is this a yes/no question?). “Capital of Australia” is clean; “weather
   today” and “what time is that in Taipei?” are not.
2. If resolution is needed, Clairic extracts the grounded facts: the relative
   window (`today`, `tomorrow`, `tonight`, `this_week`, `next`), a named
   weekday (`sunday` … `saturday`) when the day is the window, an explicit
   date, a place, the thing a pronoun refers to, the topic, and the target
   value type. The previous transcript is included only when the preflight
   answered `needs_context`; a relative-time-only request extracts from the
   current prompt alone.
3. `time-window.js` turns the window into absolute instants using the user’s
   local offset. “Today” in Taipei is `2026-11-29T16:00Z`–`2026-11-30T16:00Z`,
   not the string `2026-11-30`. That range contains the Pelicans–Trail
   Blazers game at `2026-11-29T23:00Z` and excludes the Kings game at
   `2026-12-01T03:00Z`.
4. The engine builds one precise query per date in the window from the
   reference, topic and target: for example
   `New Orleans Pelicans game start time November 29 2026` and
   `... November 30 2026`. Reference and topic are merged by containment, so
   a grounded topic that repeats the reference (`New Orleans Pelicans` plus
   `New Orleans Pelicans game`) never produces a doubled query. It also
   carries forward the previous turn that mentions the reference. The router,
   extractor and synthesis use those facts and that context; the original
   prompt stays in history. No chat model is called in this step. A `next`
   window starts at the current instant and runs forward; its search dates are
   the current local date and the following days, so “next game” does not
   return a stale “next” page from last week. A pronoun follow-up whose
   `reference` is a junk numeric span falls back to a grounded `prior_value`
   copied from the previous assistant answer, or to the Clairic
   `prior_subject` (the thing that answer is about), and keeps a distinct
   topic, so “When did he co-found it?” searches the named person instead of
   the unresolved sentence. Both fallbacks are verified against an assistant
   turn, and a subject must contain a letter in any script, so a coordinate or
   clock time cannot become the subject. No English word list or capitalization
   test is involved.
The fields are generic: `window`, `date`, `place`, `reference`, `topic`, and `target` (`time`, `value`, `news`, `other`). Nothing is specific to sports; the same path works for a concert, a rally, a flight, or any other scheduled thing.

5. When the controller points at a time-bearing result, Clairic extracts the
   time, zone and event date. The engine converts the instant and accepts it
   only if it falls inside the window. A `polar` question whose event is
   inside the window is answered directly from that local fact (“Yes, it
   happened on Monday, November 30 at 7:00 AM.”), with no synthesis call. If
   the result gives only a date, a `today` question is settled by comparing
   that source date with the window’s UTC dates (“Yes, it happened today.”);
   a US Sunday game at 12 p.m. ET is Monday morning for a +08 user, so
   answering from the word “Sunday” alone said “No” incorrectly. If the
   first query has no event inside, it runs the next date query; if none
   fit, synthesis is told the event is outside the requested window instead
   of answering with the wrong game.

## Web search tool

```mermaid
sequenceDiagram
    participant W as Watch
    participant E as Engine
    participant P as Resolver
    participant X as Clairic
    participant R as Clef router
    participant C as Clef controller
    participant T as websearch
    participant N as HTTP
    participant S as Brave / Wikipedia
    participant L as Synthesis LLM

    W->>E: "what's the euro rate in Taipei?"
    E->>P: last 8 turns + current prompt
    alt relative time or reference
        P->>X: window, date, place, reference, topic
        X-->>P: grounded facts
        P->>P: time-window.js → absolute UTC window
        P->>P: one query per date<br/>reference + topic + target
        P-->>E: facts + queries + context + window
    else clean request
        P-->>E: no resolution needed
    end

    E->>R: selected state + tool criteria
    R-->>E: tool = websearch
    alt resolved query
        E->>T: execute with resolved query
    else no resolved query
        E->>X: state + query field
        X-->>E: query, or query missing/uncertain
        alt query missing, uncertain, or under 3 words
            E->>T: execute with query = ctx.prompt
        else grounded query
            E->>T: execute with extracted query
        end
    end

    alt Brave key configured
        T->>N: GET Brave /res/v1/web/search
        N->>S: count=10, result_filter=web
        S-->>N: web.results
        N-->>T: 200 JSON
        T-->>E: ok, data.source = "brave", 5 results
    else no Brave key
        T->>N: GET en.wikipedia.org/w/api.php
        N->>S: generator=search, gsrlimit=3
        S-->>N: query.pages with extracts
        N-->>T: 200 JSON
        T-->>E: ok, data.source = "wikipedia", 3 results
    end

    E->>C: question + window + ranked results
    C-->>E: answer_source, next
    alt answer_source
        E->>X: extract answer + time/zone/date
        X-->>E: {answer, time, zone, date}
        E->>E: convert, compare timestamp to window
        alt inside window
            alt polar question
                E->>E: reply Yes/No from local fact
            else open question
                E->>L: one local fact
            end
        else outside window
            E->>E: try next ranked result
        end
    else search_again
        E->>E: next date query
        E->>T: one more search
    else chat / clarify
        E->>E: conversation or clarification
    end
    L-->>E: ≤ 50 words, no markdown
    E->>W: Reply
```

Details worth knowing:

- **It is always available.** `websearch` has `requiresKeys: []`; the Brave
  key only changes the provider.
- **Query quality is defended in three places.** The pre-tool resolver writes
  a precise query when Clef flags a relative time or reference. Otherwise
  Clairic preserves names, numbers, currencies, dates, and locations, and
  `queryFor()` replaces an empty or fewer-than-3-word query with the full
  `ctx.prompt`. In the fast path, an uncertain/missing `query` is not
  clarified: the engine directly runs `execute({ query: ctx.prompt })`.
- **The search layer does not rewrite.** Relative words are resolved by the
  pre-tool resolver, which may put the window’s dates into the query. The
  search layer itself does not append date words, duplicate searches, infer a
  timezone from a network name, or parse
  “today”/“tomorrow”/“yesterday”.
- **Brave request**:
  `https://api.search.brave.com/res/v1/web/search`, `count=10`,
  `text_decorations=false`, `result_filter=web`, `extra_snippets=true`, 20 s
  timeout, `X-Subscription-Token` header. HTML tags are stripped from
  descriptions and extra snippets. Returns up to 10
  `{title, url, description, extra_snippets}`. Extra snippets are a Brave
  AI-plan feature; the free plan returns an empty array, so the description
  must still carry the answer. Brave calls are not serialized; the current plan
  allows bursts. A 429 falls back to the Wikipedia search so an exhausted quota
  or rate limit does not end the turn; a 60 s cooldown skips further Brave
  attempts during that window. A rejected key or an empty Brave result is still
  reported rather than silently replaced. The keyless Wikipedia path resolves
  a spoken subject through `opensearch` before reading it, then takes the full
  plain-text extract (up to 5,000 characters); a comparison reads one page per
  side.
- **The controller ranks the snippets.** There is no separate ranking pass.
  Brave's ten results go straight to the post-tool controller, whose
  `answer_source` question sees the user's question and picks the result that
  states the answer. Running a second, question-blind ranker before it doubled
  the Clef calls per search and helped push a burst of questions into a 429.
  For a value, news or comparison answer, synthesis reads the focused result in
  full rather than a single extracted span. For a comparison, the result whose
  description names both values is preferred, so a ratio-shaped title cannot
  replace the result that states both sides.
- **The controller sees each result once.** The `answer_source` choice labels
  carry the result text, capped at 190 characters. `stateFor()` names the tool
  and the candidate count instead of repeating the descriptions, which used to
  double the controller prompt. `stateFor()` also carries the resolved
  reference, attribute, comparison entity and previous value, and a comparison
  tells Clef to choose the result that states both values.
- **Clef decides what happens after the tool returns.** A second Clef call
  answers two questions: which result contains the
  answer (`answer_source`, with `none` as an option), and
  what the agent should do next (`answer`, `search_again`, `chat`, or
  `clarify`). The engine executes that decision. `answer_source`
  comes back with a ranked candidate list; the explicit choice is tried first,
  then the ranked remainder, up to five results. The engine accepts the first
  event whose converted timestamp falls inside the resolved window. Only an
  explicit `answer_source` choice is a candidate: a `none` choice still carries
  probabilities, but those are not evidence that any result answered. An
  `answer` with no source is treated as `search_again`, so the whole result set
  never reaches synthesis. `search_again` spends the next date query before
  extracting a span, so a generic schedule page cannot be read as the next
  opponent. When the window has no more dates and nothing answered, the turn
  falls back to conversation. `chat` hands the turn to conversation; `clarify`
  asks the user. No date-word, clock-time, or network-name patterns are
  involved.
- **Low-confidence spans are rejected.** On the time path, Clairic returns
  `p_null` and `confidence` for each field. A span is only used when `p_null`
  is at most `0.03` (or, if `p_null` is absent, confidence is at least `0.10`).
  Otherwise the result is treated as not answering, and the engine moves to
  the next date query or the next candidate. Without this, a generic “Saints
  Home” blurb became “playing against the Cincinnati Bengals in Week 12” for
  a next-game question, and that wrong event was then remembered for the
  follow-up.
- **Answer spans are only for time.** A value, news or comparison question
  hands the full focused result to synthesis. Clairic's single `answer` span
  is used only when the turn is about a time (or a polar question over a
  resolved window); for other questions the span lost the subject, and p2
  was told only “9.8x Bigger” with no city attached.
- **Time extraction is structured.** When Clef points at a time-bearing
  result, Clairic reads that one result and returns a generic `answer` span
  plus optional `time`, `zone` and `date` values. The engine converts them with `timeConvert`, checks the UTC
  timestamp against the resolved window, and gives synthesis a single local
  fact such as “Monday, November 30 at 7:00 AM (+08:00), today.” The source
  time, zone and event date are kept alongside it. When a time and timezone are present, they are converted and checked against
  the window; a result with a time but no timezone is used as an answer
  without a time conversion. The source snippet is dropped
  from that final pass so its source date cannot pull the answer back to
  “yesterday.”
- **Follow-ups reuse the stored event zone and date.** The engine saves the
  last converted event as `{time, zone, date, local}` in `history`. A
  referential question such as “what time is that in Taipei?” starts from that
  stored source time, zone and date, so a model that guesses “ET” or the wrong
  day cannot shift the answer. If the model returns a conversion, the engine
  formats the final local time deterministically; no second model pass can
  recompute the wrong zone.
- **The phone remembers the event, not just its time.** When a web result
  answers the question, the engine also stores the result set it came from
  (`{reference, title, results, time, zone, date, local}`). A follow-up that
  refers to the same event — “who are they playing?”, “where is it?” — is read
  from that stored evidence with one Clairic extraction, instead of another
  search, controller decision and synthesis pass. The recall matches the new
  reference against the event's subject, title and results, so a follow-up that
  names the detail just answered (“Sacramento Kings”) still finds the event.
  This is generic: the same path answers a concert's venue or a flight's
  destination. Recall only uses an event that belongs to the resolved window:
  a converted timestamp must fall inside it, and a date-only event must fall
  between the window's UTC dates. The same test covers `today`, `next` and an
  explicit date, so “who do they play next?” cannot return a game that has
  already been played. The event is dropped when the thread changes or history
  is cleared.
- **The two 429s are handled differently.** Workers AI returns `3036` when
  the account’s free daily allocation (10,000 neurons, resetting at 00:00
  UTC) is gone, and `3040` when no GPU is free for that request. `3036` is not
  retryable; the reply names the local reset time and how long that is. `3040`
  did not run and did not spend neurons, so the client waits about two seconds
  and retries. A platform-level 429 honours the documented `retry-after`
  header by pausing that many seconds and retrying once; above 60 seconds the
  turn reports the wait instead of holding the watch. Neither Workers AI error
  page documents a wait time, which is why `3036` computes 00:00 UTC itself
  and `3040` uses backoff. When a 429 still blocks the turn, it is not treated
  as “the result was insufficient”: the turn stops instead of spending another
  search.
- **Wikipedia fallback**: MediaWiki `generator=search` with `gsrlimit=3`,
  `prop=extracts`, `exintro=1`, `explaintext=1`, `exsentences=6`.
  `searchText()` strips question openers such as “who is the…” and “how tall
  is…”, trims trailing punctuation, and caps at 300 characters. Extracts are
  decoded, whitespace-flattened, and shortened to 1,000 characters.
- **No silent provider fallback**: with a Brave key, Brave is the only
  provider. A failed or empty Brave search is reported as such rather than
  answered from Wikipedia. Without a key, Wikipedia is used.
- **`alwaysSynthesis: true`**: raw snippets are never shown directly. Even
  “search for X” goes through the synthesis model.
- **Projection before synthesis**: `synthesisData()` drops `query` and `url`.
  Each result keeps its `title` and a text block made from the description plus
  up to three Brave `extra_snippets`, capped at 600 characters. The extra
  passages are what let the model answer when the value sits below the
  one-line snippet, as with a kickoff time.
- **Synthesis context**: the synthesis system prompt carries the user's
  current local time with its `+HH:MM` offset and their latitude/longitude
  when a position is available.
- **Absolute timestamps only** in the snippet formatter: if a snippet contains
  an unambiguous instant (ISO 8601, or a clock time with UTC/GMT/an explicit
  offset), the engine converts it to the user's timezone and local day and
  prepends a fact note such as “Monday, November 30 at 7:00 AM (+08:00),
  today.” It does not interpret relative words; those are resolved earlier by
  the pre-tool resolver into an absolute window. ISO 8601 is
  language-independent; the UTC clock fallback uses the JS engine's date
  parser.
- **Text sanitizing**: `text.clean()` decodes named and numeric HTML entities, strips tags, and collapses whitespace in Brave/Wikipedia snippets and in the final reply. The watch never shows `&amp;` or raw markup.
- **No raw timestamps leave the phone**: before synthesis, the result text is
  rewritten so ISO/UTC forms become local time; after synthesis, the answer is
  passed through the same formatter. A model that repeats the source timestamp
  still cannot put `2026-11-29T23:00:00Z` or `Nov 29, 2026, 11:00 PM UTC` on the
  watch.
- **Generic time conversion**: synthesis and chat are given a `convert_time`
  tool. It handles ET/CT/MT/PT, Pacific/Eastern/Central/Mountain, UTC, numeric
  offsets, and US daylight saving. Its schema deliberately omits a date so the
  chat model cannot guess the year; the structured extraction supplies the
  event date to the engine, and the fallback uses today in the source zone
  when no date is known. The synthesis model can still call `convert_time` itself when it sees a
  clock time with a named zone.
- **Clock tool vs. conversation**: the `time` tool is only the watch's current
  clock. A referential question such as “what time is that in Taipei?” is
  routed to chat, where the previous exchange and `convert_time` are
  available. That chat turn gets an extra instruction: the earlier time is
  already in the user's local zone, so a same-zone city repeats it unchanged.
  This keeps the watch clock from replacing the event time.
- **Known limitation**: the Free Brave plan returns one short description per
  result, and those descriptions do not always contain a timestamp. The
  resolver narrows the window and the controller rejects events outside it,
  but neither can invent a missing time. The Brave LLM Context endpoint
  returns extracted page chunks rather than the sports widget, and it is
  gated to the Brave Search plan (the legacy Free plan returns
  `OPTION_NOT_IN_PLAN`); JSON-LD/page extraction is the structured next step.
- **Anti-guessing note**: for Wikipedia the synthesis prompt says, “If the
  article text does not answer the question, reply exactly: ‘I searched
  Wikipedia but nothing came up.’ Do not guess.” For Brave: if a result names
  the event and gives its start time, answer with that time and use
  `convert_time` for any timezone conversion; if no result gives a time, say
  you could not find an answer instead of guessing.
- **Synthesis cost**: `effort: 'low'`, only the `convert_time` tool, max 50
  words, no markdown, lead with the clear value. Polar time questions inside
  the window skip synthesis entirely. The resolver’s selected context is used
  when present; otherwise the prior exchange is included only when Clef
  answered `uses_prior` for the turn.
- **Failure path**: 401/403 becomes “Brave rejected the API key.”; other
  non-200s become “Brave search failed (HTTP n).”; empty results become
  “Brave found no web results.”; Wikipedia empty/failure suggests adding a
  Brave key. Errors go to the template path, not synthesis.
- The template fallback is `Top result: <title>. <description>` or
  `Wikipedia: <title>. <description>`.
- Logs: `websearch.result` includes `query`, `source`, and `count`; failures
  log `websearch.brave.failed` / `websearch.wikipedia.failed`; the registry
  logs `tool.execute` and `tool.result`.

## Agenda questions

“What is on tomorrow?”, “what is next?”, and “what’s coming up?” are about the
user’s own reminders and calendar, not the web. The `get_agenda` tool reads
both sources and answers with one list:

1. Read the local reminders (always available). Unless the request is
   reminders-only, subscribe to the Pebble app’s built-in Calendar plugin
   through its `calendar/event` source.
2. Take the first calendar envelope and unsubscribe; the source is
   subscription-based, but this is a one-shot read. Time out after eight
   seconds. If the source is missing, refused, or fails, keep the reminders.
3. Turn both sides into `{ kind, start, end, title, location, allDay }` in
   epoch milliseconds and keep the items that overlap the resolver’s absolute
   window. A `next` window returns one item; otherwise the list is capped at
   four.
4. Sort by start time and format deterministically. A reminder is marked in a
   mixed list; an all-day event drops the clock time. Calendar locations are
   omitted from the list to keep it short; when the resolver identifies one
   specific event (a reference), the reply narrows to it and shows its location
   unedited. Multiple items are separated with `•`. There is deliberately no
   dedupe: a reminder and a calendar event for the same thing both appear, so
   the user can clean up the duplicate.
5. A specific-event question uses the shared matcher in `lib/match.js`: the
   extracted `focus` is tokenized and scored against event titles, with the raw
   location as a secondary signal. A clear match wins; a tie or weak match asks
   on the watch which event to use. Calendar words and common fillers in
   Spanish, French, German, and CJK are added as stopwords, so the same
   deterministic matching works in those languages.
6. The optional `type` field (`all`, `reminders`) narrows the query. Only an
   explicit reminders request filters; naming the calendar or events still
   returns both sources. A calendar query also carries an optional `focus`
   field, extracted by Clairic when the user names one event; the reply then
   narrows to that event and shows its location unedited. Reminder-only queries
   derive their scope from the prompt and skip extraction; calendar queries
   spend one Clairic pass so focus works inside a day window too.

The calendar source covers the calendars the user enabled for Pebble sync and
only the near future (the built-in plugin uses an eight-day window), so a date
further out still falls back to the web tools. A missing bridge or a refused
`Calendar` permission returns reminders alone; when there are no reminders and
the user asked about the calendar, the tool reports the permission error.
Public schedules for a named team, artist, or venue stay in the separate
`events` tool.

## Next-event pages

Questions like “who do they play next?” and “when is the next …?” are not
answered well by snippets: the answer is on the schedule page, and a snippet
often stops before it. The `events` tool uses a different source:

1. Search for `<subject> schedule`.
2. Take the top three URLs, fetch each page, and keep the pages the phone can
   read. The phone cannot read a page that does not allow CORS.
3. Parse every `application/ld+json` block and keep schema.org `Event`
   subtypes (`SportsEvent`, `MusicEvent`, and so on).
4. Drop events before now, sort by `startDate`, and take the earliest.
5. Format the UTC instant in the user's local time. A zone-less `startDate` is
   treated as UTC because the official NFL pages publish it that way; an
   explicit offset wins when present.

The result is deterministic: one Brave query and one page fetch, with no
controller, Clairic or Gemma call. The `subject` comes from the resolver's
`reference`, so the tool does not spend a second Clairic pass on a value the
resolver already extracted.

The tool is router-only (`noChat`), because a chat round that retries a failed
page read is a loop. If no page can be read, the engine falls back to the
normal snippet search. That fallback keeps cases working when the source does
not allow CORS or does not publish event JSON-LD — for example, NBA.com and
CES. The fallback is not free: the chat path can repeat the same websearch
call, so `runChat` detects an identical tool call and asks the model to answer
from the results already in the conversation instead of running it again.

## Post-tool controller

```mermaid
sequenceDiagram
    participant E as Engine
    participant C as Clef controller
    participant X as Clairic extractor
    participant V as timeConvert
    participant W as timeWindow
    participant L as Synthesis LLM

    E->>C: resolved question + window + ranked results
    C-->>E: answer_source list, next
    alt answer_source
        E->>X: one ranked result
        X-->>E: {time, zone, date}
        E->>V: convert(cleaned time, zone, date, local offset)
        V-->>E: local time + UTC timestamp
        E->>W: contains(timestamp)
        alt inside window
            E->>L: one local fact
        else outside window
            E->>E: try next ranked result
        end
    else search_again
        E->>E: next date query
        E->>E: one more web search
    else chat
        E->>E: conversation path
    else clarify
        E->>E: ask the user
    end
```

The controller returns the full `answer_source` probability ranking, not just
the top choice. The engine tries up to five results; the first converted
instant inside the window wins. If none fit, synthesis is told the event is
outside the window.

## Notes tool calls

The notes tool family is:

| Tool | Fields | `noSynthesis` | Runs a model? |
| --- | --- | --- | --- |
| `save_note` | `content`, `title` optional | yes | Only optional background cleanup |
| `update_note` | `find` optional, `change`, `clear` optional | yes | Extraction always; a clear and simple item edits are deterministic, complex edits use the chat model |
| `get_notes` | `find` optional, `latest` optional | no | Only if synthesis is requested |
| `delete_note` | `find` optional | yes | Clef, when the reference does not name a note |
| `undo_note_change` | `find` optional | yes | No |

### Save and update flow

```mermaid
sequenceDiagram
    participant W as Watch
    participant E as Engine
    participant X as Clairic
    participant T as notes tool
    participant S as notes store
    participant Q as per-note queue
    participant L as notes LLM

    W->>E: "make a note that I want pizza, no wait, burgers"
    E->>X: extract content and optional title
    X-->>E: content = "I want pizza, no wait, burgers"
    E->>T: save_note(content, title?)
    T->>S: add({ title, content, items }, cleaned = false)
    S-->>T: note + id
    T-->>E: ok, "Noted"
    E->>W: "Noted" immediately

    opt cleanup enabled
        T->>Q: enqueue(note.id, cleanup)
        Q->>L: CLEAN_PROMPT + raw text
        L-->>Q: title / content / items JSON
        Q->>Q: validateNote()
        Q->>S: setNote(id, value, cleaned = true)
    end

    W->>E: "add carrots to my grocery list"
    E->>T: update_note(find, change)
    T->>S: resolve(find)
    S-->>T: matching note, or the most recent note

    alt named find has no match and no list fallback
        T->>S: add({ title: find, items: change })
        T-->>E: ok, "Noted", created = true
    else note found
        T->>Q: enqueue(note.id, edit)
        T-->>E: ok, "Noted"
        E->>W: "Noted" immediately
        alt simple add / remove / replace
            Q->>S: applyEdit(id, deterministic value)
            Note over S: previous snapshot kept for undo
        else complex instruction
            Q->>L: EDIT_PROMPT or EDIT_MINIMAL_PROMPT
            L-->>Q: updated title / content / items JSON
            Q->>Q: validateNote()
            alt valid
                Q->>S: applyEdit(id, value)
                Note over S: previous snapshot kept for undo
            else invalid, empty, truncated, or error
                Q->>S: leave note unchanged
                Q-->>W: notify("I couldn't update your note, ...")
            end
        end
    end
```

Details:

- **Storage is local and structured.** `src/pkjs/lib/notes.js` uses
  `localStorage` key `ta.notes`, schema v2, up to **200 notes** and **2,000
  characters per note across title, prose and items**. Every note has `title`,
  `content`, and `items[]`. Schema-v1 plain-text notes are migrated on load
  (a heading line becomes the title, later lines become items; a headingless
  bare list stays a list). Notes are ordered
  by most recently changed / created. When full, the least recently changed
  note is pruned.
- **Note lookup does not call a model.** The shared matcher in
  `lib/match.js` lowercases, strips apostrophes, splits on punctuation and
  whitespace, folds accented Latin letters, applies light stemming, removes
  stopwords, and maps concept synonyms (grocery/shopping, car/auto/vehicle,
  medicine/medication). Chinese, Japanese and Korean have no word boundaries to
  split on, so a wide-script run is indexed as single characters plus
  overlapping character pairs, which matches a title without a dictionary. A
  title is the note's name, and only the title is searched; a note the user
  never titled is matched on its body instead. The score is token coverage,
  capped at three words, and the best score at or above **0.5** wins; ties keep
  the newer note. `get_agenda` reuses the same matcher for calendar event
  titles and locations.
- **Generic references use the most recent note.** “that note”, “the note”,
  “it”, or no reference at all tokenize to nothing and resolve to the most
  recently changed note instead of creating a duplicate. A named reference
  must match a note; if it does not, the update creates a new note rather than
  guessing at an unrelated list.
- **Saving is optimistic.** `saveNote` parses the dictation into title, prose
  and items, writes immediately, then returns
  `{ ok: true, text: 'Noted', data: { id, title, items } }`. The user hears
  “Noted” before cleanup starts. A title extracted by Clairic, or recovered
  from the command (“make a grocery list” → *Grocery list*), is kept.
- **Content can come from the previous reply.** If `content` is empty and the
  router answered `uses_prior` for the turn (for example “save that to a
  note”), it pulls the last non-acknowledgement assistant message. `Noted`,
  `Deleted`, and `Undone` are skipped so they are not saved as notes. A bare
  “make a note” with no content still returns “What should the note say?”.
- **Cleanup is background and serialised per note.** `cleanNote()` sends
  `CLEAN_PROMPT` with `effort: 'low'` and asks for JSON
  (`title`, `content`, `items`). A fenced or plain-text reply falls back to the
  text parser. A truncated or empty response is rejected. A title the user
  dictated is never overwritten. The result is written only if the note still
  exists, is still `!cleaned`, and has not been edited since cleanup began, so a
  concurrent edit does not get clobbered.
- **Simple updates are deterministic.** `src/pkjs/lib/note-items.js` parses
  add / remove / replace instructions and applies them to `items[]`: “add
  carrots”, “remove the eggs”, “add carrots and remove celery”, “replace the
  list with bread and butter”. Adds are de-duplicated, removals match an item
  by name, and the title and prose are untouched. This path calls no model.
- **Emptying a list is its own decision.** `update_note` carries an optional
  `clear` field: Clairic answers whether the instruction asks to empty the
  note and keep it. The span is used only for the intent — the words are not
  stored — so `p_null` (the default `0.15` gate) decides, and the field sets
  `minConfidence: 0` so span confidence cannot reject a correct answer. A clear
  writes `items = []`, leaves the title and prose alone, and replies “Cleared.”;
  it does not touch the language-specific `note-items` grammar, which is how the
  same request works in any language. An untitled note is only its items, so
  the store cannot keep it with nothing in it: the tool says so instead of
  replying “Noted” and changing nothing.
- **Complex updates are optimistic.** If the instruction needs interpretation
  (reorder, quantity change, rewriting prose, or removing a phrase from prose),
  the tool queues the edit and immediately replies “Noted”. The background edit
  uses:
  - `EDIT_PROMPT` when cleanup is enabled: apply the instruction plus light
    dictation cleanup.
  - `EDIT_MINIMAL_PROMPT` when cleanup is off: apply only the requested
    change, preserving everything else exactly.
  The model returns the complete updated `title`, `content` and `items`.
- **Per-note queue**: `queues[id]` serialises all work for one note, so two
  quick updates compose instead of overwriting each other.
- **Rewrite validation** rejects bad model output without editing it:
  - no title, prose or items,
  - text over `MAX_NOTE_CHARS`,
  - a model edit that drops more than 60% of an existing item list,
  - a rewrite of a note longer than 20 words that collapses below
    `max(3, 40% of original word count)`, unless the instruction contains a
    replacement word such as *replace*, *clear*, *remove all*, *delete all*,
    *start over*, *scratch*, or *rewrite*.
- **Ambiguous update?** A generic reference uses the most recent note. A named
  reference that matches no note, or matches two notes within `MATCH_MARGIN`
  (0.15) of each other, asks the watch which note to use. The dialog always
  includes a new note, because the dialog only exists when the reference did
  not settle the note. Picking a note applies the change there; picking
  “New note”, or a reference that shares no word with any note, creates the
  note from the reference and change and replies “Noted” with `created: true`.
  Any other answer changes nothing.
- **Failure after “Noted”**: if the background edit fails, the note stays
  untouched and `ctx.notify()` posts “I couldn't update your note, so it was
  left unchanged.” `index.js` appends that to history and sends it to the
  watch as an `Error` message.
- **Undo**: "undo that last change" restores the previous title, prose and items of the most recently changed note. It is one step deep; saying it twice redoes the change.
- **Notes app copy is opt-in.** With `SEND_INDEX_NOTES` on, `src/pkjs/agent/index-feed.js` asks Clef whether the note belongs in the
  selected notes destination or the **Shopping** list. For notes it invokes the built-in Notes (Index) plugin
  (`00000000-0000-0000-0002-000000000003`) with `create_note` and the note's formatted text, deliberately omitting `destination`.
  The Pebble app then routes the note to the notes destination the user selected in its Index Agent settings (Index Notes,
  Notion, Obsidian, Apple Notes, or a plugin). Passing `destination: "Index Notes"` would override that choice and force the
  built-in feed. For Shopping it finds the installed plugin that offers `create_list_item` (normally Lists (Index),
  `00000000-0000-0000-0002-000000000005`) and invokes it once per item with `list_name: "shopping"` and `destination: "Built-in"`.
  A small `ta.indexFeed` state records the items that actually copied, so unchanged items are not re-added and a failed copy is retried
  on the next update. Note copies are tracked by text to avoid duplicates. Neither plugin exposes an update, replace or
  delete action, so a note copy is always a new item with the full text, shopping removals cannot be mirrored, and deleting
  a local note leaves every remote copy alone. If Clef fails, a grocery/shopping title falls back to Shopping and everything else to
  the selected note destination. Failures are logged and never change the local note. The first copy may ask for the
  `WriteIndexNotes` or `WriteIndexReminders` permission.
- **Delete asks first, then deletes synchronously and model-free.**
  `delete_note` matches `find` or takes the most recent note, then proposes the
  deletion on the watch with **Keep** selected. `Select` on **Delete** removes
  it and replies “Deleted”; **Back**, `cancel`, an expired dialog or an
  undelivered one replies “Kept it.” and leaves the note alone.
  A delete is never asked to read the old `all`/`everything` patterns. When the
  reference does not name a note that resolves — “that note”, no reference, or a
  reference that matches nothing — the tool asks Clef whether the request means
  every note, and only a probability above **0.90** takes the bulk path. That
  path always confirms on the watch (“Delete all 3 notes?”, **Keep** selected),
  refuses when no dialog is available, and treats a failed Clef call as one
  note, so neither a model failure nor a headless caller can empty the store.
  The question is asked in English about the user's own words, so it needs no
  vocabulary in any language.
  `undo_note_change` swaps the structured `previous` snapshot (title, prose and
  items) and replies “Undone”. Undo is **one step deep**; saying it twice redoes
  the change.
- **`get_notes` is the exception**: it returns the formatted note and the
  structured `title`/`content`/`items`, or lists up to four titles with a
  count. It is not marked `noSynthesis`, so the router can ask the chat model
  to answer a question about the note.
- **Reading names no note when it says “the last note”.** `get_notes` carries a
  `latest` field beside `find`: Clairic answers whether the user means the note
  they edited most recently, so “read the last note” needs no verb list in any
  language. A `find` that resolves still wins; `latest` only fills in when the
  reference is absent or matches nothing. Neither set means “list the notes”.
  The reply is one line — the title, the prose, then the items joined by `, ` —
  because the watch pays a row per line. An untitled note appears in the list
  as its first 15 characters and nowhere else, since it has no title to show.
  The copy sent to a notes app is the exception: `notes.formatMultiline` keeps
  one item per line, and the send-once check compares that same block text.
- **Why `noSynthesis` on the write tools**: acknowledgements are
  deterministic, and the note body does not need to be sent through the chat
  model just to say “Noted”. That saves a round trip and avoids the model
  improvising note content. The note text does still go to the notes LLM for
  cleanup or complex edits, but only in the background.

## Watch action dialogs

A yes/no or pick-one question is the one thing a voice conversation cannot
settle safely, so the phone can ask the watch for one tap instead of a turn.

- **One hook, no UI in tools.** A tool calls `ctx.ask(action, callback)`.
  `index.js` passes `action-dialog.ask` into `engine.runTurn`; a headless caller
  (the evals, unit tests) passes nothing, and the tool keeps its no-dialog path.
- **Two keys.** `Action` (phone → watch) carries
  `{ id, title, body, options: [{ key, label }], selected }`. `ActionResult`
  (watch → phone) carries `{ id, key }`. Unknown ids are ignored, so a late or
  duplicated tap cannot answer a newer question.
- **Bounded once.** `src/pkjs/lib/action-dialog.js` clips the title to 40
  characters, the body to 80, the options to eight and each label to 28, so the
  payload stays inside the AppMessage budget whatever the note text is.
- **The turn stays open.** `showDialog` cancels the watch's 30-second “That took
  too long” timer, marks the turn pending, holds dictation and stops the idle
  clock, so a question waits for its answer however long that takes. It pulses
  once, the same way a reply does and under the same vibration setting.
  Answering sends the key, starts the idle clock again and starts a fresh
  30-second timer for the tool's reply.
- **The phone closes it.** A dialog the wearer never answers is closed by the
  phone, not by a second timer on the watch: when `action-dialog.js` expires it
  sends `{ id, key: "timeout" }` back over the same `ActionResult` key the watch
  answers with, and the watch clears the dialog that matches. A lost reply then
  only costs the 30-second reply timer, which restarts the idle clock itself.
- **Fail closed.** A dialog that is declined, expires after 60 seconds, or
  cannot be delivered answers `cancel`, `timeout` or `unavailable`. The caller
  treats all three as “do nothing”, so a broken watch can never complete the
  destructive action.
- **One sidebar.** `drawSidebar(mode)` is the only implementation of the accent
  rail. The conversation draws the mic and the page chevrons, and swaps the mic
  for an X while a turn is pending; a dialog switches the same rail to up, right
  and down, so the controls are shown on the bar rather than spelled out in a
  hint line. Dialog rows use the text size from
  the Clay font setting, are left-aligned in the conversation column, and mark
  the selected row with a stripe the height of its capitals, in the row's own
  colour. Only the title is centred on a round screen; on Emery it aligns with
  the list.
- **The list scrolls; the header does not.** The layout asks how many rows fit
  below the title and keeps the selection inside that window, so a picker can
  offer eight notes without shrinking the type. A dialog short enough to fit is
  centred as a whole; one that scrolls is pinned to the top margin so the header
  never moves under the user's thumb.
- **What the dialogs say.** A deletion asks `Delete Groceries?` — the question
  carries the name and there is no second line. A picker is the note titles and
  `New note`; the change being applied is not repeated back. A name that will
  not fit is cut with an ellipsis before the question mark, and the title is
  allowed a second line before it is cut at all.

## Timer and alarm destinations

- **One destination per kind.** `TIMER_ON_PHONE` and `ALARM_ON_PHONE` are separate, off-by-default
  Clay toggles. They set the default destination when the request does not name a device. Each
  `set_timer` or `set_alarm` call takes exactly one path: the watch command or the phone clock
  plugin. It never writes to both.
- **Spoken override.** Both set tools expose an optional `destination` enum (`watch` or `phone`).
  Clairic fills it only when the user says a device, such as "on my watch", "on my phone",
  "sur ma montre", or "en mi teléfono". The tool uses that value for the call and otherwise falls
  back to the Clay default for its kind. The reply names a device only when the item went
  somewhere other than that default: a default timer reads `Timer set for 10 minutes.`, and an
  override reads `Timer set for 10 minutes on your phone.` Naming the default device out loud is
  noise, so it is dropped. The list and cancel tools still follow the Clay default for their kind.
- **Clock-time timers.** A timer can also be expressed as a target clock time, such as "set a
  timer for 8 am". The extractor supplies a structured `mode` (`clock` or `duration`), `ends_at`,
  and an optional `minute`; when the minute is absent it is treated as zero. `alarms.js` computes
  the next local occurrence of that time, subtracts 2 seconds for the delay before the timer is
  actually started, and uses the resulting seconds. A time already in the past rolls to the next
  day. An explicit duration such as "10 minutes" selects `mode=duration`, bypasses this
  calculation, and is not shortened.
- **Watch path.** When the call's destination is the watch, including a spoken override,
  `src/pkjs/agent/tools/alarms.js` calls `watch.setTimer` or `watch.setAlarm`, which keeps the
  timer/alarm, list, cancellation and completion alert on the watch.
- **Phone path.** When the call's destination is the phone, including a spoken override, the tool
  invokes the built-in Timers & Alarms (Index) plugin
  (`00000000-0000-0000-0002-000000000001`) instead:
  - `set_timer` with `{ time_human: "5 minutes" }`
  - `set_alarm` with `{ time_hours, time_minutes, label }`
  The phone's clock app creates the timer or alarm, so it does not appear in Tiny's watch list.
  The timer action has no title field, so a spoken timer name is not carried over.
  `get_timers`, `get_alarms`, `cancel_timer` and `cancel_alarm` report that phone items are managed
  by the clock app rather than reading or cancelling watch state.
- **No fallback.** If the phone clock action fails, the tool reports the failure and does not also
  set a watch timer/alarm, preserving the one-destination rule.
- **Changing the default affects new items.** Existing watch or phone items stay where they were
  created. When the configured default is phone, Tiny does not read or cancel watch items of that
  kind.
- **Alarm date limit.** The phone clock action takes only an hour and minute, so it can only target
  the next occurrence of that time. Tiny refuses a phone alarm for a later date and asks for the
  watch instead of silently setting the wrong day.
- **Permissions.** The phone path uses the `SetIndexAlarms` permission, and the Index plugin is
  registered only while the Index feed is enabled.

## Reminder copying

- **No facts pass.** The resolver’s facts pass is skipped for any routed deterministic tool that
  extracts its own arguments and never reads the facts (no `resolveArgs`, not
  `ignoresResolvedPlace`, no prior context needed), and for multi verdicts, which are rejected
  outright. Extraction reads arguments and times from the prompt itself, with relative times
  resolved against the reference date by the typed fields — the resolved window/reference the
  facts pass would build is never read by these tools, so the sequential Clairic round trip is
  not spent on it.
- **Timeline first.** `set_reminder` resolves the time, writes the local reminder, and inserts the
  Rebble timeline pin exactly as before. The reply is not delayed by any external write.
- **Optional mirror.** With `SEND_INDEX_REMINDERS` on, `src/pkjs/agent/index-feed.js` also invokes the
  built-in Reminders (Index) plugin (`00000000-0000-0000-0002-000000000004`) with `create_reminder`,
  passing `message` and `date_time_human` and deliberately omitting `destination`. The Pebble app
  routes it to the reminder destination selected in its Index Agent settings (Index Reminders,
  Google Tasks, Apple Reminders, or a plugin).
- **Human date field.** The Reminders (Index) action parses spoken-style fields, not ISO. Tiny
  formats the resolved local time as an unambiguous English value such as
  `December 3, 2026 at 3:00 PM`.
- **Timeline stays.** Google Tasks stores only a due date and does not notify at the requested time,
  so the timeline pin remains the reliable alert. With Index Reminders selected, the app may also
  schedule its own notification, so the user can receive both.
- **Create-only.** The reminder plugin exposes no update or delete action. Deleting a reminder in
  Tiny removes the timeline pin and local record but leaves the copied reminder alone. Failures are
  logged and never change the local reminder.

## Source map

| Path | Responsibility |
| --- | --- |
| `src/pkjs/index.js` | Watch bridge, prompt entry point, reply/error delivery |
| `src/pkjs/agent/engine.js` | Turn orchestration: resolution, routing decision, remembered-event recall |
| `src/pkjs/agent/prompt-state.js` | Prompt and state string builders for router, extractor, chat and synthesis |
| `src/pkjs/agent/turn-context.js` | Per-turn ctx fields (the one contract listing) and cancellation plumbing |
| `src/pkjs/agent/chat-loop.js` | Open-ended chat loop over tools, with convert_time run locally |
| `src/pkjs/agent/synthesis.js` | Rewrite one tool result into the watch answer |
| `src/pkjs/agent/fast-path.js` | Router-chosen tool execution, result flows and synthesis hand-off |
| `src/pkjs/agent/util.js` | Shared pad/offset/clock formatting, whitespace tidy, guarded storage, halving saves, location line |
| `src/pkjs/agent/cache.js` | Shared localStorage entry cache (read/write/evict-oldest) for page reads and place lookups |
| `src/pkjs/agent/router.js` | Clef preflight: tool choice, resolution signal, and confidence thresholds |
| `src/pkjs/agent/resolver.js` | Clairic facts, context selection, and precise query after a preflight |
| `src/pkjs/agent/time-window.js` | Relative words to absolute UTC windows |
| `src/pkjs/agent/controller.js` | Clef post-tool answer source and next action |
| `src/pkjs/agent/extract.js` | Clairic argument extraction and field checks |
| `src/pkjs/agent/cloudflare.js` | Workers AI HTTP client and response parsing |
| `src/pkjs/agent/tools/index.js` | Tool registry, availability, schemas, execution |
| `src/pkjs/agent/tools/websearch.js` | Brave/Wikipedia search and synthesis projection |
| `src/pkjs/agent/tools/events.js` | Structured next-event lookup from schema.org Event JSON-LD |
| `src/pkjs/agent/tools/reminders.js` | Reminder actions plus the fused agenda query (reminders + calendar), with optional scope |
| `src/pkjs/agent/tools/places.js` | Alpha current-location and nearby search, with Google Maps attribution |
| `src/pkjs/agent/tools/directions.js` | Alpha walking/driving summary for a nearby or remembered place |
| `src/pkjs/agent/route.js` | OSRM walking/driving distance and duration |
| `src/pkjs/agent/tools/wikipedia.js` | Free Wikipedia search |
| `src/pkjs/agent/geocode.js` | Shared Open-Meteo place lookup for weather |
| `src/pkjs/agent/tools/notes.js` | Note tools, title inference, cleanup and background edits |
| `src/pkjs/agent/tools/alarms.js` | Timer and alarm tools with independent watch or phone destinations |
| `src/pkjs/lib/notes.js` | Phone-side structured note store, title matching with an untitled-body fallback, caps, undo |
| `src/pkjs/lib/match.js` | Shared tokenizer, coverage scorer, and thresholds for spoken-reference matching |
| `src/pkjs/lib/note-items.js` | Deterministic add/remove/replace instructions for note items |
| `src/pkjs/agent/index-feed.js` | Pebble Index plugin bridge for notes, reminders, and phone timers/alarms |
| `src/pkjs/agent/smart-home.js` | Smart-home catalog and device/action choice over installed Hue, Google Home and Home Assistant plugins |
| `src/pkjs/lib/reminders.js` | Phone-side reminder list and timeline pins |
| `src/pkjs/lib/calendar.js` | One-shot read of the built-in Calendar plugin's `calendar/event` source |
| `src/pkjs/agent/history.js` | Phone-side transcript window |
