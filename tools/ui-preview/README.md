# ui-preview

Renders a watch screen from the real `src/embeddedjs/main.js`, without an
emulator. See `docs/testing.md` for the full workflow.

```sh
pnpm ui:preview -- --scenario dialog --platform gabbro
pnpm ui:preview -- --list
```

- `capture.mjs` copies `main.js` into `build/ui-preview/run/` next to the mocks
  in `mocks/`, boots it with a fake screen, drives one scenario, and records
  every draw call to JSON.
- `render.py` replays the calls with PIL and writes a PNG (needs `python3` with
  `pillow`, and a Liberation or DejaVu font).
- `mocks/` stands in for the six runtime modules the app imports. Keep them
  faithful to the SDK signatures; they are the reason this runs in Node.

Mocks record rather than draw, so anything they are not told about is invisible
here. Text widths come from `mocks/commodetto/advances.json`; if the app's font
metrics change, regenerate it or the wrapping in the preview will drift from
the watch.
