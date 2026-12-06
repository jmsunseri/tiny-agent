#!/usr/bin/env bash
# Boots the app on the emulators and fails if the runtime aborts.
#
# The size gate (pnpm check-memory) only sums the XS pools and the archive. It
# cannot see how many slots the code allocates, and it cannot see an unbalanced
# Poco clip. Both have aborted the app at startup while the gate reported a
# healthy margin, so this boots for real and reads the runtime's own log.
#
#   pnpm test:boot                 # emery and gabbro
#   PLATFORMS=emery pnpm test:boot # one platform
set -u

PATH="$HOME/.local/bin:$PATH"
export PATH

PLATFORMS="${PLATFORMS:-emery gabbro}"
INSTALL_TIMEOUT="${INSTALL_TIMEOUT:-180}"
BOOT_SECONDS="${BOOT_SECONDS:-12}"
LOGDIR="build"
FAIL=0

# Startup aborts seen so far, with the runtime line that carries them:
#   fxAbort memory full            - a pool ran out
#   Slot allocation: failed        - the XS slot pool is too small
#   clip or origin not popped      - a screen ended with an unbalanced clip
FATAL='fxAbort|Slot allocation|clip or origin|Fatal Error'

mkdir -p "$LOGDIR"

for platform in $PLATFORMS; do
	log="$LOGDIR/boot-$platform.log"
	echo "boot: $platform ..."
	pebble kill >/dev/null 2>&1
	sleep 2
	pebble install --emulator "$platform" --vnc --logs >"$log" 2>&1 &
	installer=$!

	installed=0
	for _ in $(seq 1 "$INSTALL_TIMEOUT"); do
		if grep -q "App install succeeded" "$log" 2>/dev/null; then
			installed=1
			break
		fi
		if ! kill -0 "$installer" 2>/dev/null && ! grep -q "Installing app" "$log" 2>/dev/null; then
			break
		fi
		sleep 1
	done

	if [ "$installed" != 1 ]; then
		echo "boot: $platform FAILED to install"
		tail -5 "$log"
		FAIL=1
		kill "$installer" >/dev/null 2>&1
		pebble kill >/dev/null 2>&1
		continue
	fi

	# let the app start, draw its first frames and settle
	sleep "$BOOT_SECONDS"

	if grep -Eq "$FATAL" "$log"; then
		echo "boot: $platform ABORTED"
		grep -E "$FATAL" "$log" | head -5
		FAIL=1
	else
		echo "boot: $platform ok"
	fi

	kill "$installer" >/dev/null 2>&1
	pebble kill >/dev/null 2>&1
	sleep 2
done

if [ "$FAIL" != 0 ]; then
	echo "boot: FAILED (logs in $LOGDIR/boot-*.log)"
	exit 1
fi
echo "boot: ok"
