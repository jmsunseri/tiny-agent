# Evaluation tools

Model evaluation and question curation for Tiny Agent. The runners call the
real Cloudflare and Brave APIs and reuse the app's own code, so the harness
cannot drift from production without a test failing or an eval showing it.

There are two static pages and no build step:

- `docs/eval-dashboard.html` — the app evals: what is not passing, grouped by
  tool, with the full chain for every case.
- `docs/llm-bench.html` — the per-model bench: which Cloudflare chat model
  should be selectable in the app.

Both pages read committed files under `docs/eval/`. View them locally with

```bash
npm run eval:serve
```

which serves `docs/` on 127.0.0.1, rebuilds the bench index in memory and
reloads the page when a result file changes. GitHub Pages serves the same
files and the same pages.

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

Keep the file at mode 600 — the loader warns otherwise. Result files never
contain credential values or absolute paths; the writer strips them.

## Commands

```bash
npm run eval -- <eval-id>          # run one eval; writes docs/eval/results/<eval-id>.json
npm run eval -- <eval-id> --only=<ids>   # check run: prints the summary, writes nothing
npm run eval:all                   # every eval, then stamps docs/eval/release.json
npm run eval:status                # every eval's commit, age and counts
npm run eval:show -- <eval> <case> # one case as a markdown brief for an agent
npm run eval:serve                 # local dashboard with live reload
npm run eval:freeze -- <eval-id>   # record an eval's external inputs as a fixture
npm run eval:bench -- --eval=<id> --model=<slug-or-id>[,…]
npm run eval:bench -- --all-models --eval=<id>
npm run eval:bench -- --dirty [--list]
npm run eval:catalog               # refresh the Cloudflare model catalog snapshot
```

Runs stay on the developer machine: every runner needs live credentials, and
CI runs only `npm test`. A full run of one eval replaces that eval's result
file whole; a `--only` run writes nothing, so a single-case check can never
delete the rest of a file. The exit code is 0 only when every case is a
confident `pass` or an app-owned `excluded`.

## Result files

One file per eval at `docs/eval/results/<eval-id>.json`, written whole by a
full run. The envelope records the command, start and finish times, the git
commit and changed files, and the models used. Each case records:

- `id` (stable forever), `title`, `prompt`, `reply`, and `hash` — the content
  hash of the case definition it ran against
- `verdict`: `pass`, `fail`, `error`, `uncertain` or `excluded`
- `cause`: the earliest stage that went wrong — `transport`, `routing`,
  `extraction`, `state`, `app` or `output` — decided by the runner from
  structured signals
- `checks`: every expectation as expected versus actual
- `chain`: ordered steps with what was passed to each stage, what came back,
  the decisions, timings and errors — the full chain needed to pinpoint a
  failure
- `fixture`: what the runner seeded for the case

Verdict rules: `uncertain` is a judged answer the judge was less than 0.85
confident about; `error` is a case that could not complete after retries on
429, 5xx, timeout or network failure; `excluded` is an app-owned failure
marked by hand on the case definition (`excluded`, or `excluded1`/`excluded2`
per turn). Retryable model and network calls are retried by the shared writer
(`callWithRetry` in `result.mjs`); runners with their own backoff keep it.

## Lines and evals

`docs/eval/registry.json` is the registry the runners, the dispatcher, the
tests and the dashboard all read. It names the 13 tool lines and the 22 evals
(about 280 cases):

| Line | Evals |
|---|---|
| Weather | `weather` |
| Timers & alarms | `timer` |
| Messages | `messages` |
| Smart home | `smart-home` |
| Agenda & reminders | `agenda` |
| Directions | `directions` |
| Nearby | `nearby` |
| Events | `events` |
| Find my phone | `find-phone` |
| Calculator | `calc` |
| Notes | `notes-cleanup`, `notes-edit`, `notes-routing`, `notes-conversations`, `notes-i18n` |
| Web answers | `web-questions`, `web-followups`, `web-chains` |
| Understanding the request | `multi`, `context`, `routing`, `preflight` |

Case definitions live in `tools/eval/cases/*.mjs` and `tools/eval/notes-cases.mjs`.
Every list must be claimed by exactly one registry eval; a test checks that,
plus unique case ids. To silence a failure, change the case or remove the
eval — there is deliberately no triage file.

## The bench

The bench scores the chat model on ten evals (`web-questions`,
`web-followups`, `web-chains`, `calc`, `notes-cleanup`, `notes-edit`,
`notes-conversations`, `events`, `multi`, `context`). Results are kept
forever, one file per model per eval at
`docs/eval/bench/<model-slug>/<eval-id>.json`.

External inputs are frozen so every model sees the same search results, pages
and forecasts:

```bash
npm run eval:freeze -- web-questions
npm run eval:bench -- --eval=web-questions --model=cf-google-gemma-4-26b-a4b-it
```

`eval:freeze` runs the eval live and records every non-model request to
`docs/eval/fixtures/<eval-id>.json`. The bench replays that fixture; a request
the fixture does not hold is reported as a fixture miss instead of being
answered from stale inputs. The live app eval records a `fixtureDrift` note
when what it fetches no longer matches the fixture. When you fix something and
the inputs change, re-freeze the eval; the affected cells turn dirty.

`docs/eval/bench/index.json` is rebuilt whole from the cells, fixtures, case
definitions and judge model — never patched. `eval:serve` computes it live;
`npm test` rebuilds it and fails when the committed copy differs. A cell is
dirty when its fixture changed or is missing, a judged eval was scored by
another judge, a case is missing, or its definition changed. The bench page
shows the reasons, and `npm run eval:bench -- --dirty` re-runs only dirty or
missing cells when you decide it is time.

`npm run eval:catalog` refreshes `docs/eval/catalog.json` (the model
catalog snapshot, prices and the rejected list in `tools/eval/rejected.json`)
and rebuilds the index.

## Tests

`npm test` includes invariants over the committed data: the registry claims
every case list, result files contain no orphan evals or duplicate case ids,
bench cells live in the right model directory, and the committed bench index
matches a fresh rebuild. After editing a case definition, run any eval command
(or a bench command) before committing so hashes and the index stay current.

## Legacy scratch space

`tools/eval/out/` is git-ignored scratch: the catalog page cache lives there,
and older reports from before the committed result files may still sit there.
Nothing reads the old reports any more. `node tools/eval/clean.mjs` previews
pruning of archived reports and stale caches.
