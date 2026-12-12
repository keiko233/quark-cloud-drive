#!/usr/bin/env bash
set -u

# Use the host GPU (DRI) for Wine's own GL calls instead of the llvmpipe
# software renderer when QUARK_DISPLAY=xorg is selected.
export MESA_GL_VERSION_OVERRIDE=4.5
# WINEFSYNC uses futex-based synchronisation (kernel ≥ 5.16, esync compatible).
# This replaces the busy-polling done by wineserver and dramatically lowers
# idle CPU.
export WINEFSYNC=1
export WINESYNC=1
export WINEDLLOVERRIDES="${WINEDLLOVERRIDES:-winemenubuilder.exe=d;mscoree,mshtml=}"

export DISPLAY="${DISPLAY:-:0}"
export WINEPREFIX="${WINEPREFIX:-/opt/spark-bottle}"
export WINE_BIN="${WINE_BIN:-/opt/deepin-wine8-stable/bin/wine}"
export WINESERVER_BIN="${WINESERVER_BIN:-/opt/deepin-wine8-stable/bin/wineserver}"
export QUARK_RUNTIME="${QUARK_RUNTIME:-spark}"

echo "=== quark-docker startup ==="
echo "  QUARK_RUNTIME : $QUARK_RUNTIME"
echo "  WINEPREFIX    : $WINEPREFIX"
echo "  WINE_BIN      : $WINE_BIN"
echo "  DISPLAY       : $DISPLAY"
echo "  Running as UID: $(id -u)"

rm -f /tmp/.X0-lock /tmp/.X11-unix/X0
mkdir -p /tmp/.X11-unix /tmp/runtime-wineuser
chmod 1777 /tmp/.X11-unix 2>/dev/null || true
if [ "$(id -u)" = "0" ]; then
    chown wineuser:wineuser /tmp/runtime-wineuser
fi
chmod 700 /tmp/runtime-wineuser
cat > /tmp/runtime-wineuser/asoundrc <<'EOF'
pcm.!default {
    type null
}
EOF
if [ "$(id -u)" = "0" ]; then
    chown wineuser:wineuser /tmp/runtime-wineuser/asoundrc
fi

# Auto-detect VAAPI driver for Intel GPU hardware video acceleration.
echo "--- DRI devices ---"
ls /dev/dri/ 2>/dev/null || echo "  (none)"
if [ "$(id -u)" = "0" ]; then
    chmod a+rw /dev/dri/card[0-9]* /dev/dri/renderD* 2>/dev/null || true
fi
if [ -z "${LIBVA_DRIVER_NAME:-}" ]; then
    if [ -f /usr/lib/x86_64-linux-gnu/dri/iHD_drv_video.so ]; then
        export LIBVA_DRIVER_NAME=iHD    # Gen8+ (Broadwell and newer)
    elif [ -f /usr/lib/x86_64-linux-gnu/dri/i965_drv_video.so ]; then
        export LIBVA_DRIVER_NAME=i965   # Gen4–7 (Sandy/Ivy Bridge)
    fi
fi
if [ -n "${LIBVA_DRIVER_NAME:-}" ]; then
    echo "VAAPI driver  : $LIBVA_DRIVER_NAME"
else
    echo "VAAPI driver  : (not detected)"
fi

_gpu_busid=""
for _card in /sys/class/drm/card[0-9]*; do
    [ -e "$_card/device/vendor" ] || continue
    _v=$(cat "$_card/device/vendor" 2>/dev/null)
    [ "$_v" = "0x1234" ] && continue   # QEMU/Bochs virtual VGA — skip
    _pci=$(basename "$(readlink -f "$_card/device")")
    _bdf=${_pci#*:}; _bus=${_bdf%%:*}; _rest=${_bdf#*:}
    _dev=${_rest%%.*}; _func=${_rest#*.}
    _gpu_busid="PCI:$((16#$_bus)):$((16#$_dev)):$((16#$_func))"
    echo "  Selected GPU  : $_pci (vendor $_v) -> BusID $_gpu_busid"
    break
done

_use_hw_xorg=0
if [ "${QUARK_DISPLAY:-xvfb}" = "xorg" ] && [ -n "$_gpu_busid" ] && command -v Xorg >/dev/null 2>&1; then
    _busid_line="    BusID      \"$_gpu_busid\""
    cat > /tmp/xorg-quark.conf <<XORGEOF
Section "ServerFlags"
    Option "AutoAddDevices"  "false"
    Option "AutoEnableDevices" "false"
    Option "AllowEmptyInput" "true"
    Option "DontVTSwitch"    "true"
    Option "AutoAddGPU"      "false"
    Option "AutoBindGPU"     "false"
EndSection

Section "Device"
    Identifier "GPU"
    Driver     "modesetting"
$_busid_line
    Option     "DRI" "3"
EndSection

Section "Monitor"
    Identifier "Monitor0"
    HorizSync   28-80
    VertRefresh 48-75
EndSection

Section "Screen"
    Identifier "Screen0"
    Device     "GPU"
    Monitor    "Monitor0"
    DefaultDepth 24
    SubSection "Display"
        Depth  24
        Modes  "1280x720"
    EndSubSection
EndSection
XORGEOF

    echo "--- Starting Xorg (modesetting/DRI3, pinned to $_gpu_busid) ---"
    Xorg :0 -noreset -nolisten tcp -config /tmp/xorg-quark.conf \
         -logfile /tmp/Xorg.0.log &
    _xorg_pid=$!
    _waited=0
    while [ $_waited -lt 8 ] && ! [ -S /tmp/.X11-unix/X0 ]; do
        sleep 1
        _waited=$((_waited + 1))
    done
    if [ -S /tmp/.X11-unix/X0 ]; then
        echo "Xorg started with hardware DRI3 (pid $_xorg_pid)."
        _use_hw_xorg=1
        unset MESA_GL_VERSION_OVERRIDE
        export MESA_LOADER_DRIVER_OVERRIDE="${MESA_LOADER_DRIVER_OVERRIDE:-iris}"
        echo "  MESA_LOADER_DRIVER_OVERRIDE: $MESA_LOADER_DRIVER_OVERRIDE"
    else
        echo "Xorg failed to start (see /tmp/Xorg.0.log); falling back to Xvfb."
        kill "$_xorg_pid" 2>/dev/null || true
    fi
fi

if [ "$_use_hw_xorg" = "0" ]; then
    echo "--- Starting Xvfb (headless virtual display, GLX disabled to avoid Mesa/LLVM RSS) ---"
    unset MESA_GL_VERSION_OVERRIDE
    unset MESA_LOADER_DRIVER_OVERRIDE
    Xvfb :0 -screen 0 "${XVFB_SCREEN:-1024x768x16}" -ac -noreset -nolisten tcp -extension GLX -dpi 96 &
    _xvfb_waited=0
    while [ $_xvfb_waited -lt 20 ] && ! [ -S /tmp/.X11-unix/X0 ]; do
        sleep 0.2
        _xvfb_waited=$((_xvfb_waited + 1))
    done
fi

if [ "${VNC_ONDEMAND:-true}" = "false" ]; then
    echo "--- Starting persistent x11vnc on :5900 (VNC_ONDEMAND=false) ---"
    x11vnc -display :0 -forever -shared -nopw -localhost -rfbport 5900 -cursor most -noxdamage -quiet &
else
    echo "--- VNC mode: on-demand x11vnc via /vnc/ws ---"
fi

echo "--- Resolving Quark runtime ---"
if [ "$QUARK_RUNTIME" = "spark" ] && [ -f "/opt/spark-bottle/drive_c/Program Files (x86)/quark-cloud-drive/QuarkCloudDrive.exe" ]; then
    export WINEPREFIX="/opt/spark-bottle"
    EXE="/opt/spark-bottle/drive_c/Program Files (x86)/quark-cloud-drive/QuarkCloudDrive.exe"
    START_LNK=""
    DATA_DIR="$WINEPREFIX/drive_c/users/wineuser/Application Data/quark-cloud-drive"
    DOWNLOADS_DIR="$WINEPREFIX/drive_c/users/wineuser/Downloads"
    echo "  Runtime       : spark bottle"
else
    EXE="$WINEPREFIX/drive_c/users/wineuser/AppData/Local/Programs/QuarkCloudDrive/quark_cloud_drive.exe"
    if [ ! -f "$EXE" ]; then
        EXE="$(find "$WINEPREFIX/drive_c" \( -iname 'quark_cloud_drive.exe' -o -iname 'QuarkCloudDrive.exe' \) 2>/dev/null | grep -v proxy | head -1)"
    fi
    START_LNK=""
    DATA_DIR="$WINEPREFIX/drive_c/users/wineuser/AppData/Local/QuarkCloudDrive"
    DOWNLOADS_DIR="$WINEPREFIX/drive_c/users/wineuser/Downloads"
    echo "  Runtime       : standard wineprefix"
fi
if [ -z "${EXE:-}" ] || [ ! -f "$EXE" ]; then
    echo "ERROR: Quark executable not found"
    tail -f /dev/null
fi
echo "  EXE           : $EXE"
echo "  DATA_DIR      : $DATA_DIR"
echo "  DOWNLOADS_DIR : $DOWNLOADS_DIR"

mkdir -p "$DATA_DIR"
mkdir -p "$DOWNLOADS_DIR"
export QUARK_DATA_DIR="$DATA_DIR"
if [ "$(id -u)" = "0" ]; then
    chown -R wineuser:wineuser "$DATA_DIR"
    chmod -R u+rwX "$DATA_DIR"
    if ! su -s /bin/bash wineuser -c "test -w '$DATA_DIR'"; then
        echo "ERROR: Quark data directory is not writable by wineuser: $DATA_DIR"
        ls -ld "$DATA_DIR"
        tail -f /dev/null
    fi

    # Never recursively chown DOWNLOADS_DIR (can be tens of GB on slow disks).
    chown wineuser:wineuser "$DOWNLOADS_DIR"
    chmod u+rwX "$DOWNLOADS_DIR"
    if ! su -s /bin/bash wineuser -c "test -w '$DOWNLOADS_DIR'"; then
        echo "ERROR: Quark downloads directory is not writable by wineuser: $DOWNLOADS_DIR"
        ls -ld "$DOWNLOADS_DIR"
        tail -f /dev/null
    fi
fi

echo "--- Configuring Chromium / Electron memory flags ---"
if [ "$_use_hw_xorg" = "1" ] && \
    { [ -e /dev/dri/renderD128 ] || [ -e /dev/dri/card0 ]; }; then
    echo "Hardware Xorg + DRI detected; enabling hardware acceleration for Chromium."
    _gpu_flags="--ignore-gpu-blocklist
    --use-angle=d3d11"
else
    if [ "$_use_hw_xorg" = "0" ]; then
        echo "Xvfb is active; disabling Chromium GPU acceleration."
    else
        echo "No usable hardware Xorg/DRI found; disabling Chromium GPU acceleration."
    fi
    _gpu_flags="--disable-gpu
    --disable-gpu-compositing
    --disable-webgl
    --disable-3d-apis"
fi

# Keep background timer/window throttling enabled (do NOT pass
# --disable-background-timer-throttling or --disable-renderer-backgrounding) so
# minimizing Quark genuinely suspends renderer timers. Cap active renderers at 2
# (allowing main UI + QR login popup while suppressing Chromium spare renderers)
# and shrink disk/media caches and out-of-process audio/translate utilities.
QUARK_EXTRA_ARGS="
    $_gpu_flags
    --disable-dev-shm-usage
    --disable-background-networking
    --disable-component-update
    --disable-default-apps
    --disable-extensions
    --disable-component-extensions-with-background-pages
    --disable-sync
    --metrics-recording-only
    --no-first-run
    --no-pings
    --mute-audio
    --renderer-process-limit=${QUARK_RENDERER_LIMIT:-2}
    --disk-cache-size=16777216
    --media-cache-size=1
    --disable-features=SpareRendererForSitePerProcess,Translate,MediaRouter,OptimizationHints,CalculateNativeWinOcclusion,AudioServiceOutOfProcess
"

echo "--- Launching server (API on :${SERVER_PORT:-3000}) ---"
if ! command -v bun >/dev/null 2>&1; then
    echo "ERROR: bun is required for the server"
    tail -f /dev/null
fi
export EXE
export START_LNK
export WINEPREFIX
export WINEDEBUG
export WINE_BIN
export WINESERVER_BIN
export QUARK_EXTRA_ARGS
export WINEFSYNC
export WINESYNC
export LIBVA_DRIVER_NAME

# ── First-boot prefix initialization (durability fix) ───────────────────────
_wow64="$WINEPREFIX/drive_c/windows/system32/wow64.dll"
if [ ! -e "$_wow64" ]; then
    echo "--- Initializing wineprefix (wineboot --init) ---"
    su -s /bin/bash wineuser -c "\
        WINEPREFIX='$WINEPREFIX' DISPLAY='$DISPLAY' \
        XDG_RUNTIME_DIR=/tmp/runtime-wineuser WINEDEBUG=-all \
        WINEDLLOVERRIDES='$WINEDLLOVERRIDES' \
        WINEFSYNC='${WINEFSYNC:-1}' WINESYNC='${WINESYNC:-1}' \
        '$WINE_BIN' wineboot --init" >/tmp/wineboot-init.log 2>&1 &
    _bpid=$!
    _w=0
    while [ $_w -lt 120 ] && kill -0 "$_bpid" 2>/dev/null; do
        sleep 1; _w=$((_w + 1))
    done
    if kill -0 "$_bpid" 2>/dev/null; then
        echo "  WARNING: wineboot --init still running after ${_w}s; continuing anyway."
    elif [ -e "$_wow64" ]; then
        echo "  wineprefix initialized (wineboot finished in ${_w}s, wow64 builtins present)."
    else
        echo "  WARNING: wineboot finished but wow64.dll missing; Quark may fail to launch."
        tail -5 /tmp/wineboot-init.log 2>/dev/null
    fi
    su -s /bin/bash wineuser -c "WINEPREFIX='$WINEPREFIX' '$WINESERVER_BIN' -k" 2>/dev/null || true
    sleep 1
fi

cd /opt/quark-app
if [ "${QUARK_DEV:-0}" = "1" ]; then
    echo "--- Development mode: Bun watch + stable Wine client ---"
    exec /usr/local/bin/dev-entrypoint.sh
fi

export BUN_JSC_forceRAMSize="${BUN_JSC_FORCE_RAM_SIZE:-268435456}"
exec bun --smol run /opt/quark-app/app/src/main.ts
