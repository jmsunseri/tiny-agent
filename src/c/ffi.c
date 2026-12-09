#include <pebble.h>
#include <stdint.h>

// Expose the watch's Text Size preference to JavaScript.
// 0 = small, 1 = medium, 2 = large, 3 = extra large.
int32_t tiny_content_size(void) {
  return (int32_t)preferred_content_size();
}

// Flash the backlight the way an incoming notification does. The system owns
// every part of the decision: it stays dark while the user has the backlight
// switched off or the ambient light sensor says the screen is already readable,
// it uses their brightness, and it runs their timeout. The SDK has no way to
// read those settings, so the app asks for the flash and the firmware answers
// with whatever they allow. watch.light() in the Pebble JS runtime cannot be
// used for this: it passes one argument through Function.prototype.call even
// when called with none, so it always reaches app_light_enable(false) and never
// the interaction flash.
void tiny_light_flash(void) {
  light_enable_interaction();
}
