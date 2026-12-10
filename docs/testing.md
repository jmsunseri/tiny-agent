# Testing the watch app

How to check a change before committing it, and why each check exists.

## Before every commit

```sh
pnpm test          # vitest suite
pnpm check-memory  # watch archive size and startup margin
pnpm test:boot     # boots on emery and gabbro and fails on a runtime abort
```

A green suite is not enough on its own: two startup crashes have shipped from a
tree where the tests and the size gate both passed. `pnpm test:boot` is required
before every commit. It takes about three minutes because it launches two
emulators.

GitHub CI (`.github/workflows/ci.yml`) gates merges on `npm test` only.
There is no Pebble build job: nothing in GitHub consumes the `.pbw` (no
artifact, release, or deploy), so `pebble build` + `check-memory` stay
local pre-commit gates — building in CI would just re-download
pebble-tool and the SDK toolchain on every push to duplicate them. Boot
smoke also stays local: it launches two emulators with `--vnc`, which is
slow and flaky on hosted runners, so a green CI run does not replace it.

## Memory: what the gate sees, and what it cannot

`pnpm check-memory` (`tools/memory-budget.mjs`) reads the XS pool sizes from
`src/c/mdbl.c`, measures the built archive, and compares their sum plus the
mapper overhead against the heap the hardware reports. It fails below a 2,048 B
margin and warns below 4,096 B.

It models **totals, not usage**. It cannot see:

- how many slots the module graph allocates, so a too-small slot pool aborts at
  `# Slot allocation: failed in fixed size heap` while the margin looks fine;
- anything the app does at drawing time, such as an unbalanced clip.

Both of those reached the working tree with a healthy margin. That is why the
boot smoke test exists and is not optional.

If you change the pool split, keep the **total** the same and take the
difference from another pool. The modelled startup peak is unchanged, so a
re-split costs nothing in the gate and can still fix or cause a boot failure.
Say why in the comment in `src/c/mdbl.c`.

## Boot smoke test

```sh
pnpm test:boot                    # emery then gabbro
PLATFORMS=emery pnpm test:boot    # one platform
```

`tools/boot-smoke.sh` starts each emulator headless (`--vnc`), installs the app
with `--logs`, waits for it to draw its first frames, then fails if the runtime
log contains any of:

| line | means |
| --- | --- |
| `fxAbort memory full` | a pool ran out |
| `Slot allocation: failed` | the XS slot pool is too small for the module graph |
| `clip or origin not popped` | a screen ended with an unbalanced Poco clip |
| `Fatal Error` | the launcher's own crash screen |

Logs land in `build/boot-<platform>.log`.

Every `pebble` command aimed at a running emulator must be given the **same**
`--vnc` flag the emulator was started with. `pebble-tool` compares the flag
against the recorded instance and kills and relaunches the emulator when they
differ, which usually ends in `Emulator launch timed out`.

### Looking at what the emulator is showing

The running emulator exposes a QEMU monitor port; dump the framebuffer with it:

```sh
PORT=$(pgrep -a qemu-pebble | sed -n 's/.*-monitor tcp::\([0-9]*\).*/\1/p' | head -1)
python3 - "$PORT" <<'PY'
import socket, sys, time
s = socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=5)
time.sleep(0.3)
s.sendall(b"screendump /tmp/watch.ppm\n")   # PPM; PIL converts if you need PNG
time.sleep(2)
PY
```

### Driving the app interactively

```sh
pebble send-app-message --emulator emery --vnc --string '10012={"id":"ask-1",...}'
pebble emu-button --emulator emery --vnc click down
pebble emu-button --emulator emery --vnc click select
```

AppMessage keys are integers on the wire. `Action` is `10012`, `Command` is
`10009`, `CommandResult` is `10010`; the full list is in
`build/include/message_keys.auto.h`.

## Watching the UI without the emulator

```sh
pnpm ui:preview -- --scenario dialog --platform gabbro
pnpm ui:preview -- --scenario picker --platform emery --font 18
pnpm ui:preview -- --list
```

Scenarios: `loading`, `error` (first run, ~9 s because it waits out the history
timeout), `conversation`, `dialog`, `picker` (eight notes, scrolled), `alert`.
Output goes to `build/ui-preview/<scenario>-<platform>.{json,png}` unless
`--out` says otherwise. `--theme background=#000000,accent=#00AA00` renders a
different palette; `--no-render` records the draw calls only.

How it works: `tools/ui-preview/capture.mjs` copies `src/embeddedjs/main.js`
into `build/ui-preview/run/` next to mock versions of the six modules the app
imports (`Poco`, `Button`, `Message`, `Wakeup`, `Vibes`, `Dictation`), boots it
with a fake screen, drives it with a scenario, and records every draw call.
`render.py` replays those calls with PIL.

It proves layout, wrapping, colours and draw order for a given font size, on
either screen shape, in about a second. It does not prove memory, timing or
anything the runtime does for real — and text is close rather than exact,
because the mock measures with `mocks/commodetto/advances.json` while the PNG is
drawn with a desktop font. Judge layout here, not kerning.

### Layout equivalence and measuring budgets (manual)

`tools/ui-preview/layout-check.mjs` boots the watch app against the same
mocks, drives it with maximum-length histories, dialogs, settings syncs and
malformed phone payloads, and records every page's draw calls plus how much
text measuring each step cost (`render.getTextWidth` calls and characters).
Use it before and after a change to wrapping, pagination, fonts or screens:

```sh
node tools/ui-preview/layout-check.mjs --record build/watch-goldens  # unmodified tree
# ...make the change...
node tools/ui-preview/layout-check.mjs --compare build/watch-goldens
```

Compare flags any text, position, colour or geometry change, page by page;
fill rectangles are compared by covered pixels, so re-splitting the round
sidebar's scanlines is not a diff. An intentional layout change will diff —
that is the point: read the listed steps, confirm the new frames are the
intended ones, then re-record. Goldens stay in `build/` (gitignored); they
are not committed.

`pnpm test:watch` runs the assertion mode (~20 s): page count and a sanity
measuring budget for a maximum history at 28 pt, dialog redraw,
identical-settings no-op, and abusive-payload bounds. The budget is set at
the shipped layout's level to catch blowups; spending archive bytes to
measure faster must first be paid for in the memory gate below — **always
run `pebble build` before `pnpm check-memory`**, which reads the build
artifacts and will happily report a stale archive's margin as a pass.
The assertion mode also runs as part of `pnpm test`, so watch layout is
gated by the standard suite (the vitest `test/watch.test.js` covers only
the phone-side command bridge in `lib/watch.js`). Record/compare
traverse every page with real sleeps pacing the flip animation, so they
remain before/after tools to run by hand.

## Drawing rules

- Every `render.begin()` must be matched by `render.end()`, and every
  `render.clip(...)` that sets bounds must be popped with `render.clip()` before
  the frame ends. `beginScreen()` pushes the content clip for you, so a screen
  that starts with it must pop it. A dangling clip aborts the app on the next
  frame with `clip or origin not popped`.
- Screens are drawn from `draw()`, which picks one of: alert, dialog, loading,
  history error, or the conversation page. Anything that repaints must go
  through it so the states stay exclusive.
