#include <pebble.h>

int main(void) {
  Window *w = window_create();
  window_stack_push(w, true);

  // Poco, the conversation history, and the phone bridge need more than the
  // default 32 kB engine pool. The slot pool also holds the loaded archive, so
  // it needs headroom for the cache and pagination code; the chunk pool is
  // reduced to keep the total close to the previous budget. Cache previews are
  // truncated so a full ten-message sync still fits. The chunk pool is
  // reduced to hit the 4 kB comfort margin in the hardware startup model,
  // where the archive is resident in RAM rather than mapped in place. The
  // emulator still has the same XS chunk pool, so booting it exercises the
  // runtime side of this split.
  ModdableCreationRecord cr = {
    .recordSize = sizeof(cr),
    .stack = 6144,
    .slot = 38400,
    .chunk = 37632,
#ifdef PBL_DEBUG
    .flags = kModdableCreationFlagDebug | kModdableCreationFlagLogInstrumentation,
#endif
    .fxBuildFFI = fxBuildFFI,
  };
  moddable_createMachine(&cr);

  window_destroy(w);
  return 0;
}
