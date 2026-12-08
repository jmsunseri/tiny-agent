# Fact needs, evidence and coverage

Status: phase 2 in progress. The plan, evidence and coverage check is logged and
can be replayed from an e2e report. For a multi-need web answer, a result whose
description states every side now becomes the evidence set, and a complete
result keeps the turn on the fast path instead of searching again or entering
the chat loop. The shadow ledger also reads the value written next to each
subject in the selected snippet, so the pair report shows every need satisfied
without an extra model call. If no result even names a required subject, the
web flow builds a query from that need and searches once before asking the
controller again; a named subject without a readable value is left to
synthesis. Time and date questions keep their existing date-query path. The
last web plan is stored in history, so a previous value binds to a need only
when its subject and property agree; a comparison carries the same property
across both sides even when the request words differ. The search query uses
the prior subject, not the prior value, so a release date cannot become the
query for a later status question. A clean web turn gets that plan from the
same Clairic call that builds the search query: the extractor also names the
subject, property and the other side of a comparison, so no resolver pass is
needed. A repeated subject is not accepted as the comparison side.
When a multi-need result states every side, a compact `evidence` list is
attached to the synthesis payload next to the raw title and description.

The comparison path is a local solution to a more general problem: before the
agent can answer, it has to know which facts the answer depends on, which of
those it already has, and which are missing. Comparisons make that problem
obvious, but time questions, event follow-ups, multi-hop questions and
"what do I need to know?" questions have the same shape.

This note proposes a bounded contract for that problem. The intent is not a
free-running research agent. A watch turn still has one plan, one or two
retrievals and one answer; the contract only makes the *evidence* explicit.

## Why a generic contract

The current pipeline models one answer:

```text
resolve -> route -> pick one result -> extract one span -> synthesise
```

The comparison work added `compareTo`, `relation: compare`, comparison-aware
controller instructions, an evidence-result picker and a comparison synthesis
instruction. Each fixed a real case, but each is a branch on the same missing
abstraction: the answer needs more than one fact, or the fact needs a named
subject that the current result does not carry.

The same pattern appears elsewhere:

- p2 needs Osaka's population and Tokyo's population on the same basis.
- p3 needs the subject of the previous answer (Matthew Prince) before it can
  ask when Cloudflare was founded.
- p4 needs Pebble's status after 2013, not a release date.
- q09 needs the weather on Mars, and must not substitute Mars, Pennsylvania.
- q04 needs an official URL; the current synthesis projection strips URLs, so
  the evidence type itself is missing.

A generic contract makes those gaps visible instead of encoding them one shape
at a time.

## Goals

- Represent **what the question needs** before searching.
- Reuse **facts already in the conversation and fetched results** first.
- Search only for **missing** facts.
- Keep **provenance** for every fact so an answer can be attributed and
  rechecked.
- Handle comparisons, time, news, multi-hop and single-value questions through
  the same coverage check.
- Stay inside the watch budget: one planning call, at most two searches, one
  synthesis call.
- Use System One models for bounded extraction and classification, not for
  open-ended planning.
- Avoid English word lists and capitalisation rules; language-specific meaning
  belongs in the model fields, not in engine branches.

## Non-goals

- A general autonomous loop that can search indefinitely.
- Replacing the time-window engine, the notes store, reminders or calendars.
- Parsing arbitrary prose into a universal knowledge graph.
- Removing clarification. If the plan is ambiguous, ask.

## Core types

The names are illustrative. The important part is the separation between what
is needed, what has been observed, and what is still unknown.

### FactNeed

```js
{
  id: "osaka-population",
  subject: "Osaka",
  property: "population",
  relation: "value" | "difference" | "ratio" | "compare" | "status" | "time",
  against: "Tokyo",              // optional; comparison or multi-hop target
  constraints: {
    basis: "city proper",        // city proper vs metro, elevation, nominal vs real
    time: "current",             // or a resolved absolute window
    location: "Taipei",
    unit: "people"
  },
  required: true
}
```

A question plan is a list of needs plus the relation that combines them:

```js
{
  needs: [
    { id: "osaka-population", subject: "Osaka", property: "population" },
    { id: "tokyo-population", subject: "Tokyo", property: "population" }
  ],
  answer: { relation: "difference", from: "tokyo-population", to: "osaka-population" }
}
```

The relation is not a comparison-specific field. `difference`, `ratio`,
`before`, `after`, `duration` and `status` are all ways of asking what the
facts mean together.

### Evidence

An observation, not a conclusion:

```js
{
  id: "ev-4",
  subject: "Tokyo",
  property: "population",
  value: 13180000,
  unit: "people",
  basis: "city proper",
  source: {
    kind: "snippet" | "page" | "history" | "tool",
    title: "Osaka vs Tokyo: What is the difference?",
    url: "https://versus.com/en/osaka-vs-tokyo",
    query: "Osaka population vs Tokyo"
  },
  asOf: "2026-12-08",
  observedAt: "2026-12-08T09:00:00Z",
  raw: "Tokyo: 13.18 million; Osaka: 2.6 million."
}
```

`raw` keeps the sentence or snippet that grounds the value. The model must not
be asked to invent a value that is not present in `raw`.

### Coverage

The result of matching needs against evidence:

```js
{
  satisfied: ["tokyo-population", "osaka-population"],
  missing: [],
  conflicting: [],
  stale: [],
  ambiguous: []
}
```

Each state has a different action:

| State | Meaning | Action |
| --- | --- | --- |
| `satisfied` | A grounded value exists for the need | Use it |
| `missing` | No evidence for a required need | Search for that need |
| `conflicting` | Two values disagree or use different bases | Ask, or present both |
| `stale` | Evidence is outside the time constraint | Search again |
| `ambiguous` | The subject or property cannot be pinned down | Clarify |

The coverage check must be grounded in an actual evidence item. A model's
opinion that it "has enough" is not coverage.

## Flow

```text
preflight / resolver
        |
        v
   question plan  ---------------> needs + relation + constraints
        |
        v
  collect evidence  <------------- history, previous answers, fetched results
        |
        v
     coverage  --------------------> missing / conflicting / stale / ambiguous
        |
        +-- satisfied ----------------> synthesise from evidence
        |
        +-- missing ------------------> search only missing needs
        |                                   |
        |                                   v
        |                              collect + coverage again
        |
        +-- ambiguous / conflicting --> clarify or state both
```

### 1. Plan

The resolver already extracts a reference, attribute, comparison target, prior
value and subject. The generic version turns those into needs:

- `reference` + `attribute` -> one need.
- `compareTo` -> a second need and a comparison relation.
- `priorValue` / `priorSubject` -> a subject for the following need, not a
  search keyword.
- A time window -> a `time` constraint on the need.
- `relation: time` -> a need whose property is a date/time, not a separate
  answer path.

The planner should be a bounded schema, not a free-form question. If the model
cannot produce a need, the turn falls back to chat or clarification.

### 2. Collect

Look in this order:

1. The current conversation and the previous assistant answer.
2. The results already fetched in this turn or remembered from the event
   store.
3. A page read for a snippet that only implies the value.
4. A new search.

The key rule is: **do not search for a fact that is already in the evidence
ledger.** The event-recall path already follows this rule for one event; the
generic contract extends it to any fact.

### 3. Check

`coverage(plan, evidence)` should be mostly deterministic:

- match subject and property through the shared, script-neutral tokenizer;
- compare numbers with unit and basis awareness;
- check dates against the resolved window;
- require `raw` provenance for every value.

A model-assisted check is allowed only for fuzzy properties such as "status" or
"what happened", and its result must still point at an evidence item.

### 4. Search

A missing need produces a query from its own fields, not from the raw prompt:

```text
subject + property (+ basis) [+ against]
```

The existing date-window query fan-out stays. The budget is one query per
missing need, capped at two for a watch turn.

### 5. Answer

Synthesis receives the evidence list, not a single extracted span. The prompt
is told which relation to compute and which evidence ids are available. If
coverage is still incomplete, the answer states the missing fact rather than
guessing.

## Mapping the current cases

| Case | Need plan | Evidence first | Missing action | Expected |
| --- | --- | --- | --- | --- |
| p1 | Denali.height, Kilimanjaro.height, compare | Prior Kilimanjaro 5,895 m | Search Denali height | No, Denali is taller |
| p2 | Osaka.population, Tokyo.population, difference, basis city proper | Prior Tokyo ~14M | Search both populations | 2.6M vs 13.18M, about 10.58M fewer |
| p3 | Matthew Prince / Cloudflare.founded, time | Prior CEO answer names Matthew Prince | Search Cloudflare founded year | 2009 |
| p4 | Pebble.status after 2013 | Prior release date names Pebble | Search Pebble after 2013 | Wound down after Fitbit acquisition in 2016 |
| p5 | Berlin Wall.built, Berlin Wall.fell, duration | Prior fall date 1989 | Use world knowledge or search | 28 years |
| q01 | USD/TWD.rate, asOf today | None | Search exchange rate | Current rate |
| q03 | Tokyo.population, basis | None | Search Tokyo population | About 14M city proper |
| q04 | Moddable SDK.official website | None | Search, then read a page | URL; currently the payload strips URLs |
| q06 | Pebble.release date, time | None | Search release date | January 23, 2013 |
| q07 | Russia.time zone count | None | Search or answer | 11 |
| q09 | Mars.weather, asOf now | None | Search; if no source, say unavailable | Do not use Mars, PA |
| q10 | Brave Search API.price, asOf current | None | Search pricing page | $5 per 1,000 |
| q11 | km -> mi.conversion factor | Local unit table | None | Deterministic math |
| scopes | The entity/property the pronoun refers to | Earlier answers | Usually none; maybe search | Keep the depth reference |

## Relationship to the current code

The contract should be introduced beside the existing paths, then replace
them gradually.

| Current piece | Generic role |
| --- | --- |
| `resolver.FACTS` | Plan extraction: subject, property, relation, constraints |
| `compare_to` | A second need plus a relation |
| `prior_value`, `prior_subject` | Evidence from history, not a query hint |
| `controller.answer_source` | Evidence selector, not a single-answer picker |
| `focusResult` | One evidence item |
| `factResult` | A projection of evidence for synthesis |
| `web-result.handle` | Evidence collection and coverage loop |
| `eventResults` / `rememberedEvent` | The first example of reusing fetched evidence |
| `timeWindow` | A time constraint on a need |
| notes, reminders, calendar | Local state tools; not web evidence |

## Migration plan

### Phase 0: Contract and traces

- Add the types and a `coverage` trace in shadow mode.
- Do not change any turn's output.
- Add the plan and coverage to the eval dashboard so missing and conflicting
  states are visible.

### Phase 1: Shadow plans

- Build a plan for every web question from the existing resolver facts.
- Compare the planned needs with the evidence actually collected.
- Measure how often the current pipeline has a missing need when it answers.

### Phase 2: Coverage-driven search

- Use the coverage result to choose the search query and the candidate result.
- Keep the current extraction and fallbacks.
- Stop adding shape-specific branches such as `compareTo` or `evidenceResult`.

### Phase 3: Evidence synthesis

- Send the evidence list to synthesis with the relation to compute.
- Remove `compareTo`, `evidenceResult` and the comparison-specific prompt once
  the general path covers the pairs.

### Phase 4: New evals

- Three-way comparisons.
- Multi-hop questions where the subject is only in the previous answer.
- Questions where one side is missing and the answer must say so.
- Conflicting sources with different bases.
- A stale value with an explicit time constraint.
- The same shapes in a non-English language.

## Risks and open questions

- **Basis drift.** City proper versus metro is not a formatting detail; it is a
  different fact. The plan must carry the basis, and coverage must compare it.
- **Fuzzy properties.** "What eventually happened?" is not a numeric slot. An
  evidence value can be a short status, but the coverage check may need a
  model-assisted match that still points at a source.
- **System One limits.** Clef and Clairic are fast and bounded, but they are not
  planners. Keep the plan schema small and fall back to chat when it cannot be
  filled.
- **False sufficiency.** A model that says it has enough is the p2 failure.
  Coverage must be evidence-grounded, not confidence-grounded.
- **Prompt size.** The evidence ledger must be compact: ids, subjects,
  properties, values, source titles, and raw spans, not full pages.
- **Language.** The model fields carry meaning in any language. Deterministic
  checks may use script-neutral tokenisation, numbers, units and dates, but no
  English word list or capitalisation rule.
- **Latency and calls.** One plan, one or two searches, one synthesis. If the
  contract needs more, it is not a watch feature yet.

## Success criteria

- `p1`–`p5` stay green, including p2 and p3.
- `q04` and `q09` fail for an explicit missing evidence type, not a bad answer.
- A three-way comparison and a multi-hop follow-up pass without new branches.
- Call counts and latency stay within the current watch budget.
- The dashboard shows `missing`, `conflicting` and `stale` counts, so an
  apparent model failure can be classified as an evidence gap.
