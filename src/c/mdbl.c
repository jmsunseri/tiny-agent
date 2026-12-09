#include <pebble.h>

int main(void) {
  Window *w = window_create();
  window_stack_push(w, true);

  // Poco, the conversation history, and the phone bridge need more than the
  // default 32 kB engine pool. The slot pool holds the archive's module
  // records, so it needs headroom for the calculator, cache, and pagination
  // code. The 0.4.0 watch bundle grew past the previous split and aborted at
  // startup with "memory full"; the slot pool was raised by another 2 kB and
  // the chunk pool gave up the same amount, keeping the total and the hardware
  // startup margin unchanged. Cache previews are truncated so a full
  // ten-message sync still fits. The emulator uses the same XS chunk pool, so
  // booting it and rendering a ten-message history exercises the runtime side
  // of this split.
  //
  // The reply backlight costs ~97 B of archive, 112 B of app virtual size and
  // two mapper symbols, which pushed the modelled startup margin from 2,090 B
  // to 1,863 B — under the gate's 2,048 B floor. The chunk pool gives up 256 B
  // to pay for it, keeping slot (which grows with every module record) and
  // stack untouched. Verified by syncing a full ten-message history with
  // maximum-length replies and opening a dialog on the emulator: no chunk
  // exhaustion, no abort.
  ModdableCreationRecord cr = {
    .recordSize = sizeof(cr),
    .stack = 6144,
    .slot = 45568,
    .chunk = 30208,
#ifdef PBL_DEBUG
    .flags = kModdableCreationFlagDebug | kModdableCreationFlagLogInstrumentation,
#endif
    .fxBuildFFI = fxBuildFFI,
  };
  moddable_createMachine(&cr);

  window_destroy(w);
  return 0;
}
