# Tiny Agent loop

This document describes the on-phone agent loop in `src/pkjs/agent/`, with
extra detail on the `websearch` and notes tool calls.

## Overview

The loop is deliberately split into three jobs:

1. **Route** with full `clef`. The phone sends the conversation state and a
   schema with one `choice` question listing every available tool, plus a
   `noul` question asking whether the result needs synthesis.
2. **Extract** arguments with `clairic` when the chosen tool declares typed
   fields. Clairic returns one value per field with `confidence` and
   `p_null`.
3. **Answer**. Deterministic tools reply from a template. Open-ended,
   ambiguous, and synthesis requests go to the chat model. Requests that need
   more than one tool fail fast with "One thing at a time please."

The watch is a thin client: it sends the dictation transcript as `Prompt` and
renders `Reply`. The phone owns routing, tools, history, and storage.

## Main loop

```mermaid
flowchart TD
    A["Watch dictation<br/>Prompt"] --> B["handlePrompt()<br/>src/pkjs/index.js"]
    B --> C{"Cloudflare account ID<br/>and token configured?"}
    C -- no --> C1["Reply: add credentials<br/>in app settings"]
    C -- yes --> D{"Location already ready?"}
    D -- no --> D1["location.request()"]
    D1 --> E
    D -- yes --> E["history.begin(threadId)<br/>append user turn"]
    E --> F["buildState()<br/>prior 4 turns, local time, tz,<br/>units, location, user prompt"]
    F --> G["Clef router<br/>choice + needs_synthesis"]
    G -- "router error" --> J
    G --> I{"decision.kind"}
    I -- "multi" --> I1["Reply: One thing<br/>at a time please."]
    I -- "chat /<br/>unknown tool" --> J["Chat fallback"]
    I -- "tool" --> K["Fast path"]

    K --> L{"tool.fields?"}
    L -- yes --> M["Clairic extraction<br/>value + confidence + p_null"]
    M --> N{"required field missing<br/>or uncertain?"}
    N -- "websearch.query only" --> P
    N -- "any other field" --> N1["Clarification question<br/>no tool run"]
    N -- no --> P["tools.execute(name, args, ctx)"]
    L -- no --> P
    P --> Q{"result.ok?"}
    Q -- no --> Q1["Template error text"]
    Q -- yes --> R{"decision.needsSynthesis<br/>or tool.alwaysSynthesis?"}
    R -- "no, or tool.noSynthesis" --> R1["Template reply<br/>timer/alarm/weather/note ack"]
    R -- yes --> S["Synthesis LLM<br/>effort low, convert_time tool"]
    S -- "error or empty" --> R1
    S --> T["finish(): truncate to 700 chars,<br/>append assistant turn,<br/>send Reply to watch"]
    R1 --> T
    Q1 --> T
    N1 --> T
    I1 --> T

    J --> U["Chat loop, round 0"]
    U --> V{"round < MAX_CHAT_ROUNDS (10)?"}
    V -- no --> V1["Reply: couldn't finish"]
    V1 --> T
    V -- yes --> X["Cloudflare chat<br/>system + last 4 turns<br/>+ tool schemas"]
    X -- error --> X1["Reply error"] --> T
    X --> Y{"tool_calls?"}
    Y -- no --> Y1["Model text"] --> T
    Y -- yes --> Z["Execute first tool call<br/>parallel_tool_calls = false"]
    Z --> Z1{"allowEarlyFinish and<br/>tool not alwaysSynthesis?"}
    Z1 -- yes --> R1
    Z1 -- no --> Z2["Append tool result JSON"] --> U
```

Key invariants:

- The **fast path is the common path**: router → extractor → tool →
  deterministic template. The chat model is only invoked for `chat`,
  low-confidence routing, or synthesis.
- The router makes one full-`clef` call per turn. There is no flash model and
  no tiebreak pass.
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
- History is bounded. `buildState()` sees the last four turns (two
  exchanges), capped at 2,000 characters. The chat fallback also receives the
  last four turns.
- Tools are centrally registered in `src/pkjs/agent/tools/index.js`. The same
  registry provides chat tool schemas, fast-path execution, availability
  checks (`requiresKeys`), and deterministic template metadata.

## Web search tool

```mermaid
sequenceDiagram
    participant W as Watch
    participant E as Engine
    participant R as Clef router
    participant X as Clairic
    participant T as websearch
    participant N as HTTP
    participant S as Brave / Wikipedia
    participant L as Synthesis LLM

    W->>E: "what's the euro rate in Taipei?"
    E->>R: state + tool criteria
    R-->>E: tool = websearch
    E->>X: state + query field
    X-->>E: query, or query missing/uncertain
    alt query missing, uncertain, or under 3 words
        E->>T: execute with query = ctx.prompt
    else grounded query
        E->>T: execute with extracted query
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

    E->>L: synthesis question + projected results
    L-->>E: ≤ 50 words, no markdown
    E->>W: Reply
```

Details worth knowing:

- **It is always available.** `websearch` has `requiresKeys: []`; the Brave
  key only changes the provider.
- **Query quality is defended twice.** Clairic is told to preserve names,
  numbers, currencies, dates, and locations, and `queryFor()` replaces an
  empty or fewer-than-3-word query with the full `ctx.prompt`. In the fast
  path, an uncertain/missing `query` is not clarified: the engine directly
  runs `execute({ query: ctx.prompt })` (`engine.js` lines 305–310).
- **Relative dates are anchored.** When a query says “today”, “tonight”,
  “tomorrow”, or “yesterday”, `queryFor()` appends the user's local date
  before the Brave request. The search engine otherwise resolves “today”
  against its own clock and returns generic schedule pages. The same query
  with the date attached puts the kickoff time in the snippet.
- **Short follow-ups keep the time intent.** If the current prompt asks for a
  time but the extracted query is only a short subject such as “New Orleans
  Pelicans”, `queryFor()` adds `time` and the local date. A follow-up like
  “well what time is that game?” therefore searches “New Orleans Pelicans time
  November 30 2026” instead of only the team name.
- **Near midnight, search both dates.** When the user's local date and the UTC
  date differ, `queryVariants()` runs the prompt with each date as a separate
  ordinary query, waits for the Free-plan one-request-per-second limit, and
  merges the results. The first three results from the UTC query are kept even
  if Clef ranks them below the top ten, and their undated times inherit that
  query's date. This is what finds a US Sunday game that is already Monday in
  Asia.
- **Brave request**:
  `https://api.search.brave.com/res/v1/web/search`, `count=10`,
  `text_decorations=false`, `result_filter=web`, `extra_snippets=true`, 20 s
  timeout, `X-Subscription-Token` header. HTML tags are stripped from
  descriptions and extra snippets. Returns up to 10
  `{title, url, description, extra_snippets}`. Extra snippets are a Brave
  AI-plan feature; the free plan returns an empty array, so the description
  must still carry the answer.
- **Clef ranks the snippets.** A choice question over `r1`…`rN` asks Clef
  which result most likely contains the exact answer, not just a page about
  the topic. The top ten are kept for synthesis, plus any forced results from
  the UTC-date query. If Clef fails or returns no probabilities, every result
  is used so the answer cannot be dropped.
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
  when a position is available. The tool converts another timezone's clock
  time into that local date, so the model can compare the converted time with
  “today” without doing the arithmetic itself.
- **Deterministic time conversion**: synthesis is given a `convert_time` tool.
  For ordinary snippets such as “9:00 PM CST on November 30”, the engine
  extracts every time, timezone and nearby date, runs the conversions
  locally, and puts a list at the top of the user message. When the question
  asks about “today” and one conversion is today, it rewrites that event to
  put the local time first and drops other dated events, so a later game on
  the same source date cannot crowd it out. Example:
  “TODAY: 5:00 PM CST on 2026-11-29 is Monday, November 30 at 7:00 AM
  (+08:00), today.” Ordinary snippets with a time but no date are ignored,
  because generic schedule pages often list “4:30 PM ET” without an event
  date. The exception is a US sports page (“NFL/NBA/…”, “CBS/FOX/ESPN”) with a
  date nearby and an unzoned time such as “1:00 PM, CBS”: that defaults to ET.
  If extraction fails but the evidence still contains a time and timezone, the
  engine forces one tool call instead. The tool handles ET/CT/MT/PT/UTC,
  numeric offsets, and US daylight saving.
- **Anti-guessing note**: for Wikipedia the synthesis prompt says, “If the
  article text does not answer the question, reply exactly: ‘I searched
  Wikipedia but nothing came up.’ Do not guess.” For Brave: if a result names
  the event and gives its start time, answer with that time and use
  `convert_time` for any timezone conversion; if no result gives a time, say
  you could not find an answer instead of guessing.
- **Synthesis cost**: `effort: 'low'`, only the `convert_time` tool, max 50
  words, no markdown, lead with the clear value. Prior exchange is included
  only when the prompt looks referential (`needsPriorContext`).
- **Failure path**: 401/403 becomes “Brave rejected the API key.”; other
  non-200s become “Brave search failed (HTTP n).”; empty results become
  “Brave found no web results.”; Wikipedia empty/failure suggests adding a
  Brave key. Errors go to the template path, not synthesis.
- The template fallback is `Top result: <title>. <description>` or
  `Wikipedia: <title>. <description>`.
- Logs: `websearch.result` includes `query`, `source`, and `count`; failures
  log `websearch.brave.failed` / `websearch.wikipedia.failed`; the registry
  logs `tool.execute` and `tool.result`.

## Notes tool calls

The notes tool family is:

| Tool | Fields | `noSynthesis` | Runs a model? |
| --- | --- | --- | --- |
| `save_note` | `content` | yes | Only optional background cleanup |
| `update_note` | `find`, `change` | yes | Yes, background edit |
| `get_notes` | `find` optional | no | Only if synthesis is requested |
| `delete_note` | `find` optional | yes | No |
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
    E->>X: extract content
    X-->>E: content = "I want pizza, no wait, burgers"
    E->>T: save_note(content)
    T->>S: add(content, cleaned = false)
    S-->>T: note + id
    T-->>E: ok, "Noted"
    E->>W: "Noted" immediately

    opt cleanup enabled
        T->>Q: enqueue(note.id, cleanup)
        Q->>L: CLEAN_PROMPT + raw text
        L-->>Q: cleaned note
        Q->>Q: validateRewrite()
        Q->>S: setText(id, cleaned, cleaned = true)
    end

    W->>E: "add carrots to my grocery list"
    E->>T: update_note(find, change)
    T->>S: find("grocery list")
    alt matching note found
        T->>Q: enqueue(note.id, edit)
        T-->>E: ok, "Noted"
        E->>W: "Noted" immediately
        Q->>L: EDIT_PROMPT or EDIT_MINIMAL_PROMPT
        L-->>Q: updated note
        Q->>Q: validateRewrite()
        alt valid
            Q->>S: applyEdit(id, text)
            Note over S: previous snapshot kept for undo
        else invalid, empty, truncated, or error
            Q->>S: leave note unchanged
            Q-->>W: notify("I couldn't update your note, ...")
        end
    else no matching note
        T->>S: add(find + "\n" + change)
        T-->>E: ok, "Noted", created = true
    end
```

Details:

- **Storage is local and deterministic.** `src/pkjs/lib/notes.js` uses
  `localStorage` key `ta.notes`, schema v1, up to **200 notes** and **2,000
  characters per note**. Notes are ordered by most recently changed /
  created. When full, the least recently changed note is pruned.
- **Note lookup does not call a model.** `notes.find()` lowercases, strips
  apostrophes, tokenizes on non-alphanumerics, applies light stemming,
  removes stopwords, maps concept synonyms (e.g. grocery/shopping,
  car/auto/vehicle, medicine/medication), and accepts the best match when
  token overlap is ≥ **0.5**. Ties keep the newer note.
- **Saving is optimistic.** `saveNote` writes immediately with
  `notes.add(content, false)`, then returns
  `{ ok: true, text: 'Noted', data: { id } }`. The user hears “Noted” before
  cleanup starts.
- **Content can come from the previous reply.** If `content` is empty and the
  prompt says “save that”, “the answer”, “what you said”, etc., it pulls the
  last non-acknowledgement assistant message. `Noted`, `Deleted`, and
  `Undone` are skipped so they are not saved as notes. A bare “make a note”
  with no content still returns “What should the note say?”.
- **Cleanup is background and serialised per note.** `cleanText()` sends
  `CLEAN_PROMPT` with `effort: 'low'`. A truncated or empty response is
  rejected. The result is written only if the note still exists and is still
  `!cleaned`, so a concurrent edit does not get clobbered.
- **Updating is also optimistic.** If a matching note exists, the tool queues
  the edit and immediately replies “Noted”. The background edit uses:
  - `EDIT_PROMPT` when cleanup is enabled: apply the instruction plus light
    dictation cleanup.
  - `EDIT_MINIMAL_PROMPT` when cleanup is off: apply only the requested
    change, preserving everything else exactly.
- **Per-note queue**: `queues[id]` serialises all model work for one note, so
  two quick updates compose instead of overwriting each other.
- **Rewrite validation** rejects bad model output without editing it:
  - empty text,
  - text over `MAX_NOTE_CHARS`,
  - a rewrite of a note longer than 20 words that collapses below
    `max(3, 40% of original word count)`, unless the instruction contains a
    replacement word such as *replace*, *clear*, *remove all*, *delete all*,
    *start over*, *scratch*, or *rewrite*.
- **No match on update?** Instead of dropping the thought, `update_note`
  creates a new note from `find + "\n" + change` and replies “Noted” with
  `created: true`.
- **Failure after “Noted”**: if the background edit fails, the note stays
  untouched and `ctx.notify()` posts “I couldn't update your note, so it was
  left unchanged.” `index.js` appends that to history and sends it to the
  watch as an `Error` message.
- **Delete and undo are synchronous and model-free.** `delete_note` matches
  `find` or takes the most recent note, removes it, and replies “Deleted”.
  `undo_note_change` restores the `previous` snapshot and replies “Undone”.
  Undo is **one step deep**; saying it twice redoes the change.
- **`get_notes` is the exception**: it returns the full matching note, or
  lists up to four 120-character previews with a count. It is not marked
  `noSynthesis`, so the router can ask the chat model to answer a question
  about the note.
- **Why `noSynthesis` on the write tools**: acknowledgements are
  deterministic, and the note body does not need to be sent through the chat
  model just to say “Noted”. That saves a round trip and avoids the model
  improvising note content. The note text does still go to the notes LLM for
  cleanup or edits, but only in the background.

## Source map

| Path | Responsibility |
| --- | --- |
| `src/pkjs/index.js` | Watch bridge, prompt entry point, reply/error delivery |
| `src/pkjs/agent/engine.js` | Turn orchestration, fast path, chat loop, synthesis |
| `src/pkjs/agent/router.js` | Clef routing and confidence thresholds |
| `src/pkjs/agent/extract.js` | Clairic argument extraction and field checks |
| `src/pkjs/agent/cloudflare.js` | Workers AI HTTP client and response parsing |
| `src/pkjs/agent/tools/index.js` | Tool registry, availability, schemas, execution |
| `src/pkjs/agent/tools/websearch.js` | Brave/Wikipedia search and synthesis projection |
| `src/pkjs/agent/tools/wikipedia.js` | Free Wikipedia search |
| `src/pkjs/agent/tools/notes.js` | Note tools, cleanup, background edits |
| `src/pkjs/lib/notes.js` | Phone-side note store, search, caps, undo |
| `src/pkjs/agent/history.js` | Phone-side transcript window |
