#!/usr/bin/env bash
# Launch a Quark Cloud Drive instance under Wine.
#
# Reads configuration from the environment (populated by run-quark.sh):
#   EXE             absolute path to QuarkCloudDrive.exe
#   START_LNK       legacy .lnk path indicator (spark runtime) or empty
#   WINEPREFIX      prefix directory
#   QUARK_EXTRA_ARGS extra Chromium flags
#   WINE_BIN, WINESERVER_BIN
#   DISPLAY, LIBVA_DRIVER_NAME, MESA_*
#
# Intended to be exec'd as the wineuser so the resulting process group is owned
# by wineuser. The manager switches users before calling this script.
set -u

EXE="${EXE:?EXE is required}"
WINE_BIN="${WINE_BIN:-/opt/deepin-wine8-stable/bin/wine}"
WINESERVER_BIN="${WINESERVER_BIN:-/opt/deepin-wine8-stable/bin/wineserver}"
START_LNK="${START_LNK:-}"
QUARK_RUNTIME="${QUARK_RUNTIME:-spark}"
DISPLAY="${DISPLAY:-:0}"
WINEDEBUG="${WINEDEBUG:--all}"
QUARK_EXTRA_ARGS="${QUARK_EXTRA_ARGS:-}"

# Make sure the global flags below are set on the wine process.
export DISPLAY
export LIBVA_DRIVER_NAME="${LIBVA_DRIVER_NAME:-}"
export WINEDEBUG
export WINEDLLOVERRIDES="${WINEDLLOVERRIDES:-winemenubuilder.exe=d;mscoree,mshtml=}"
export XDG_RUNTIME_DIR="/tmp/runtime-wineuser"
export ALSA_CONFIG_PATH="/tmp/runtime-wineuser/asoundrc"

# Mesa env-var lines: exporting an empty string is rejected by Mesa validators,
# so unset the variable when it's not set.
if [ -n "${MESA_GL_VERSION_OVERRIDE:-}" ]; then
    export MESA_GL_VERSION_OVERRIDE
else
    unset MESA_GL_VERSION_OVERRIDE 2>/dev/null || true
fi
if [ -n "${MESA_LOADER_DRIVER_OVERRIDE:-}" ]; then
    export MESA_LOADER_DRIVER_OVERRIDE
else
    unset MESA_LOADER_DRIVER_OVERRIDE 2>/dev/null || true
fi

# Normalize the settings in the mounted wine-data volume on every launch.
# This covers both the initial container autostart and later /restart calls.
if [ -z "${QUARK_DATA_DIR:-}" ]; then
    echo "QUARK_DATA_DIR is required to configure Quark settings" >&2
    exit 1
fi
_cfg_script="/usr/local/bin/configure-quark-settings.ts"
if [ ! -f "$_cfg_script" ] && [ -f "/opt/quark-app/app/scripts/configure-quark-settings.ts" ]; then
    _cfg_script="/opt/quark-app/app/scripts/configure-quark-settings.ts"
fi
if ! bun run "$_cfg_script" "$QUARK_DATA_DIR"; then
    echo "Failed to configure Quark settings" >&2
    exit 1
fi

# Prune transient Chromium crash dumps, metrics histograms, and stale snapshots
# before launching so Chromium does not mmap old `.pma` files into RAM.
rm -rf \
    "$QUARK_DATA_DIR/Crashpad/reports"/* \
    "$QUARK_DATA_DIR/BrowserMetrics"/* \
    "$QUARK_DATA_DIR/Snapshots" \
    "$QUARK_DATA_DIR"/Snapshots.CHROME_DELETE* \
    2>/dev/null || true

"$WINESERVER_BIN" -k >/dev/null 2>&1 || true
cd "$(dirname "$EXE")"

# Split QUARK_EXTRA_ARGS into an array so word splitting produces individual flags.
# shellcheck disable=SC2206
_extra=( $QUARK_EXTRA_ARGS )

if [ "$QUARK_RUNTIME" = "spark" ] || [ -n "$START_LNK" ]; then
    # Execute QuarkCloudDrive.exe directly from its install directory with the
    # exact argument carried by `夸克网盘.lnk` (`--launch-from=desktopicon`),
    # avoiding an extra `start.exe /Unix` Wine wrapper process.
    exec "$WINE_BIN" "$EXE" \
        --launch-from=desktopicon \
        --no-sandbox \
        --remote-debugging-port="${QUARK_CDP_PORT:-9222}" \
        --remote-debugging-address=0.0.0.0 \
        --remote-allow-origins='*' \
        "${_extra[@]}"
else
    # Standard wineprefix runtime — clear stale snapshots then exec the exe.
    DATA_DIR="$WINEPREFIX/drive_c/users/wineuser/AppData/Local/QuarkCloudDrive/User Data"
    rm -rf "$DATA_DIR/Snapshots" "$DATA_DIR"/Snapshots.CHROME_DELETE* 2>/dev/null || true
    exec "$WINE_BIN" "$(basename "$EXE")" \
        --launch-from=startmenu \
        --brand-clouddrive \
        --remote-debugging-port="${QUARK_CDP_PORT:-9222}" \
        --remote-debugging-address=0.0.0.0 \
        --remote-allow-origins='*' \
        "${_extra[@]}"
fi
