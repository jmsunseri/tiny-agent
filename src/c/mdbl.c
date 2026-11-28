#include <pebble.h>

int main(void) {
  Window *w = window_create();
  window_stack_push(w, true);

  // Poco, the conversation history, and the phone bridge need more than the
  // default 32 kB engine pool. These sizes follow slide-stats, which uses the
  // same Alloy runtime on the same two platforms.
  ModdableCreationRecord cr = {
    .recordSize = sizeof(cr),
    .stack = 5120,
    .slot = 36352,
    .chunk = 42496,
#ifdef PBL_DEBUG
    .flags = kModdableCreationFlagDebug | kModdableCreationFlagLogInstrumentation,
#endif
    .fxBuildFFI = fxBuildFFI,
  };
  moddable_createMachine(&cr);

  window_destroy(w);
  return 0;
}
