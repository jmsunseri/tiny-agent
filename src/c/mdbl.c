#include <pebble.h>

int main(void) {
  Window *w = window_create();
  window_stack_push(w, true);

  // Poco, the conversation history, and the phone bridge need more than the
  // default 32 kB engine pool. The slot pool also holds the loaded archive, so
  // it needs headroom for the calculator, cache, and pagination code. It was
  // raised by 1 kB so the current archive boots; the chunk pool gives up that
  // 1 kB, keeping the total and the hardware startup margin unchanged. Cache
  // previews are truncated so a full ten-message sync still fits. The emulator
  // uses the same XS chunk pool, so booting it and rendering a ten-message
  // history exercises the runtime side of this split.
  ModdableCreationRecord cr = {
    .recordSize = sizeof(cr),
    .stack = 6144,
    .slot = 39424,
    .chunk = 36608,
#ifdef PBL_DEBUG
    .flags = kModdableCreationFlagDebug | kModdableCreationFlagLogInstrumentation,
#endif
    .fxBuildFFI = fxBuildFFI,
  };
  moddable_createMachine(&cr);

  window_destroy(w);
  return 0;
}
