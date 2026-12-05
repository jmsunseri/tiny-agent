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
  ModdableCreationRecord cr = {
    .recordSize = sizeof(cr),
    .stack = 6144,
    .slot = 41472,
    .chunk = 34560,
#ifdef PBL_DEBUG
    .flags = kModdableCreationFlagDebug | kModdableCreationFlagLogInstrumentation,
#endif
    .fxBuildFFI = fxBuildFFI,
  };
  moddable_createMachine(&cr);

  window_destroy(w);
  return 0;
}
