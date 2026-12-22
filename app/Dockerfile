# syntax=docker/dockerfile:1
# app — single multi-stage image for Quark Cloud Drive + Bun/Elysia API/MCP runtime.
#
# Built directly on 64-bit `debian:bookworm-slim` instead of `scottyhardy/docker-wine`:
#   - Drops Wine 11 (`winehq-stable`), 32-bit i386 multiarch libraries, Mono/Gecko,
#     Firefox, XFCE4, xrdp, PulseAudio server, and the unused 3.07 GB `/opt/wineprefix`.
#   - `deepin-wine8-stable` uses Wine 8 new-style 64-bit PE-WoW64 (`elf64-x86-64`),
#     requiring only minimal 64-bit X11/GStreamer/TLS shared libraries.
#   - Splits `wine-extractor` and `spark-extractor` into independent stages with
#     epoch-clamped mtimes and separates patched `resources/app.asar` from the
#     static Spark bottle so `COPY --link` layers never cascade-invalidate.
#   - Bundles the Elysia/Bun runtime into a single minified JS entrypoint (`dist/main.js`)
#     in an isolated `app-builder` stage so production omits `node_modules` and runtime
#     TypeScript transpilation, keeping only `@novnc/novnc` static assets in an earlier
#     independent layer.
#   - Pass `--build-arg ENABLE_HW_GPU=1` to include Xorg + Mesa/VAAPI drivers for
#     optional `QUARK_DISPLAY=xorg` hardware DRI3 rendering.

FROM docker.io/oven/bun:1.4.5 AS bun

# Isolated deepin-wine8 extractor: decoupled from Quark deb & app.asar patches so
# `/opt/deepin-wine8-stable` (~101 MiB) stays cached and bit-for-bit reproducible.
FROM docker.io/library/debian:bookworm-slim AS wine-extractor

RUN --mount=type=bind,source=app/.deb-cache/deepin-wine8.deb,target=/tmp/deepin-wine8.deb \
    mkdir -p /tmp/deepin-deb && \
    dpkg-deb -x /tmp/deepin-wine8.deb /tmp/deepin-deb && \
    mv /tmp/deepin-deb/opt/deepin-wine8-stable /opt/deepin-wine8-stable && \
    rm -rf /tmp/deepin-deb \
        /opt/deepin-wine8-stable/share/doc \
        /opt/deepin-wine8-stable/share/man \
        /opt/deepin-wine8-stable/include && \
    find /opt/deepin-wine8-stable -type f \( -name '*.a' -o -name '*.la' \) -delete && \
    find /opt/deepin-wine8-stable -exec touch -h -d @0 {} +

# Isolated Spark bottle extractor: deduplicates `/opt/spark-bottle`, repacks and
# patches `resources/app.asar`, and splits `app.asar` into `/opt/spark-asar` so
# patching Quark's JS never invalidates the static Electron/Wine bottle layer.
FROM docker.io/library/debian:bookworm-slim AS spark-extractor

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
        p7zip-full && \
    rm -rf /var/lib/apt/lists/*

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY ./app/scripts/optimize-spark-bottle.ts /tmp/optimize-spark-bottle.ts

RUN --mount=type=bind,source=app/.deb-cache/quark-spark.deb,target=/tmp/quark-spark.deb \
    mkdir -p /tmp/quark-spark /opt/spark-bottle /opt/spark-asar && \
    dpkg-deb -x /tmp/quark-spark.deb /tmp/quark-spark && \
    7z x -y -o/opt/spark-bottle /tmp/quark-spark/opt/apps/cn.quarkclouddrive.spark/files/files.7z; \
    rc=$?; ([ "$rc" -eq 0 ] || [ "$rc" -eq 2 ]) && \
    mkdir -p /opt/spark-bottle/dosdevices && \
    ln -sfn ../drive_c /opt/spark-bottle/dosdevices/c: && \
    ln -sfn / /opt/spark-bottle/dosdevices/z: && \
    /usr/local/bin/bun run /tmp/optimize-spark-bottle.ts /opt/spark-bottle && \
    ASAR_REL="drive_c/Program Files (x86)/quark-cloud-drive/resources/app.asar" && \
    if [ -f "/opt/spark-bottle/$ASAR_REL" ]; then \
        mkdir -p "/opt/spark-asar/$(dirname "$ASAR_REL")" && \
        mv "/opt/spark-bottle/$ASAR_REL" "/opt/spark-asar/$ASAR_REL"; \
    fi && \
    find /opt/spark-bottle /opt/spark-asar -exec touch -h -d @0 {} + && \
    rm -rf /tmp/quark-spark /tmp/optimize-spark-bottle.ts

# Isolated Bun bundler stage: installs production deps, extracts `@novnc/novnc`
# static assets BEFORE copying app source so they never churn on code commits,
# and compiles a single minified runtime bundle (`dist/main.js`).
FROM bun AS app-builder

WORKDIR /build

COPY ./package.json ./bun.lock /build/
COPY ./app/package.json /build/app/package.json
COPY ./packages/config/package.json /build/packages/config/package.json
COPY ./packages/contract/package.json /build/packages/contract/package.json
COPY ./packages/drive/package.json /build/packages/drive/package.json
COPY ./packages/manager/package.json /build/packages/manager/package.json
COPY ./packages/service/package.json /build/packages/service/package.json
RUN bun install --frozen-lockfile --production && \
    mkdir -p /out/novnc && \
    NOVNC_DIR=$(bun -e 'import { dirname } from "node:path"; console.log(dirname(dirname(Bun.resolveSync("@novnc/novnc", "/build/packages/service"))));') && \
    cp -r "$NOVNC_DIR/core" "$NOVNC_DIR/vendor" /out/novnc/ && \
    find /out/novnc -exec touch -h -d @0 {} +

COPY ./tsconfig.json /build/tsconfig.json
COPY ./app/src /build/app/src
COPY ./packages /build/packages

RUN bun build ./app/src/main.ts --target=bun --minify --outfile=/out/dist/main.js && \
    touch -d @0 /out/dist /out/dist/main.js

FROM docker.io/library/debian:bookworm-slim AS base

ARG ENABLE_HW_GPU=0

ENV TZ=Asia/Shanghai \
    USER_UID=1000 \
    USER_GID=1000 \
    LANG=zh_CN.UTF-8 \
    LANGUAGE=zh_CN:zh \
    LC_ALL=zh_CN.UTF-8 \
    WINEPREFIX=/opt/spark-bottle \
    QUARK_RUNTIME=spark \
    WINEARCH=win64 \
    WINEDEBUG=-all \
    DISPLAY=:0 \
    WINE_BIN=/opt/deepin-wine8-stable/bin/wine \
    WINESERVER_BIN=/opt/deepin-wine8-stable/bin/wineserver

RUN apt-get update && \
    _hw_gpu_pkgs=""; \
    if [ "$ENABLE_HW_GPU" = "1" ]; then \
        _hw_gpu_pkgs="xserver-xorg-core libdrm2 libgl1-mesa-dri libva2 libva-drm2 libva-x11-2 intel-media-va-driver i965-va-driver"; \
    fi && \
    apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        fonts-wqy-microhei \
        libasound2 \
        libcapi20-3 \
        libdbus-1-3 \
        libfontconfig1 \
        libfreetype6 \
        libgl1 \
        libglib2.0-0 \
        libgnutls30 \
        libgphoto2-6 \
        libgstreamer-plugins-base1.0-0 \
        libgstreamer1.0-0 \
        libpcsclite1 \
        libpulse0 \
        libsane1 \
        libudev1 \
        libusb-1.0-0 \
        libwayland-client0 \
        libx11-6 \
        libxcomposite1 \
        libxcursor1 \
        libxext6 \
        libxfixes3 \
        libxi6 \
        libxinerama1 \
        libxkbcommon0 \
        libxrandr2 \
        libxrender1 \
        libxxf86vm1 \
        locales \
        procps \
        x11vnc \
        xauth \
        xvfb \
        $_hw_gpu_pkgs && \
    sed -i 's/^# *\(zh_CN\.UTF-8 UTF-8\)/\1/' /etc/locale.gen && \
    locale-gen && \
    rm -rf /var/lib/apt/lists/* /usr/share/doc/* /usr/share/man/* && \
    (getent group 1000 >/dev/null || groupadd -g 1000 wineuser) && \
    (id -u wineuser >/dev/null 2>&1 || useradd -u 1000 -g 1000 -m -s /bin/bash wineuser) && \
    mkdir -p /tmp/.X11-unix && \
    chmod 1777 /tmp/.X11-unix && \
    ln -sfn /usr/local/bin/bun /usr/local/bin/bunx

COPY --link --from=wine-extractor /opt/deepin-wine8-stable /opt/deepin-wine8-stable
RUN printf '/opt/deepin-wine8-stable/lib\n/opt/deepin-wine8-stable/lib64\n' \
        > /etc/ld.so.conf.d/deepin-wine8.conf && \
    ldconfig

# Copy Bun binary once as an independent `--link` layer (`bunx` symlink lives in `base`).
COPY --link --from=bun /usr/local/bin/bun /usr/local/bin/bun

# Optional manual installer stage used only by `app/scripts/prepare-wineprefix.ts`.
FROM base AS install-debug

ENV WINEPREFIX=/opt/wineprefix
RUN apt-get update && \
    apt-get install -y --no-install-recommends xdotool zstd && \
    rm -rf /var/lib/apt/lists/* && \
    mkdir -p /opt/wineprefix && \
    chown wineuser:wineuser /opt/wineprefix

COPY --chown=wineuser:wineuser ./private/installer.exe /tmp/installer.exe
COPY --chown=wineuser:wineuser ./app/cjk-fonts.reg /tmp/cjk-fonts.reg

USER root

CMD rm -f /tmp/.X0-lock /tmp/.X11-unix/X0 && \
    Xvfb :0 -screen 0 1024x768x16 -ac -nolisten tcp -extension GLX & \
    sleep 2 && \
    x11vnc -display :0 -forever -nopw -rfbport 5900 -cursor most -noxdamage -quiet & \
    tail -f /dev/null

FROM base AS runtime

ENV NODE_ENV=production

WORKDIR /opt/quark-app

# Layers below are ordered from least-frequently changed to most-frequently changed
# and use `COPY --link` (with numeric UID:GID for containerd compatibility) so an
# update to any layer never forces downstream layers to change digest or re-pull.
COPY --link --from=spark-extractor --chown=1000:1000 /opt/spark-bottle /opt/spark-bottle
COPY --link --from=spark-extractor --chown=1000:1000 /opt/spark-asar /opt/spark-bottle
COPY --link --from=app-builder /out/novnc /opt/quark-app/novnc

COPY --link --chmod=755 ./app/scripts/run-quark.ts ./app/scripts/launch-quark.ts /opt/quark-app/app/scripts/
COPY --link ./app/scripts/configure-quark-settings.ts /opt/quark-app/app/scripts/configure-quark-settings.ts
COPY --link ./app/scripts/lib/process.ts /opt/quark-app/app/scripts/lib/process.ts

# Production ships only the pre-bundled minified entrypoint (`dist/main.js`) as the
# final layer so routine app updates pull a single ~250 KiB blob.
COPY --link --from=app-builder /out/dist /opt/quark-app/dist

USER root

EXPOSE 3000 9223

ENTRYPOINT ["/usr/local/bin/bun", "run", "/opt/quark-app/app/scripts/run-quark.ts"]

FROM runtime AS dev

ENV NODE_ENV=development \
    QUARK_DEV=1

COPY ./package.json ./bun.lock ./tsconfig.json /opt/quark-app/
COPY ./app/package.json /opt/quark-app/app/package.json
COPY ./packages/config/package.json /opt/quark-app/packages/config/package.json
COPY ./packages/contract/package.json /opt/quark-app/packages/contract/package.json
COPY ./packages/drive/package.json /opt/quark-app/packages/drive/package.json
COPY ./packages/manager/package.json /opt/quark-app/packages/manager/package.json
COPY ./packages/service/package.json /opt/quark-app/packages/service/package.json
COPY ./app/scripts/dev-entrypoint.ts /opt/quark-app/app/scripts/dev-entrypoint.ts
COPY ./app/src /opt/quark-app/app/src
COPY ./packages /opt/quark-app/packages
RUN chmod +x /opt/quark-app/app/scripts/dev-entrypoint.ts && \
    bun install --frozen-lockfile && \
    rm -rf /root/.bun/install/cache

FROM runtime AS production
